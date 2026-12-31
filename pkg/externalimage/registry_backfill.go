package externalimage

import (
	"context"
	"fmt"
	"io"

	"github.com/jackc/pgx/v5"
	"github.com/securebuildhq/securebuild/pkg/image"
	"github.com/securebuildhq/securebuild/pkg/param"
)

// One legacy credential covers a repository and all its monitored tags.
// Never infer shared ownership from a common registry or password.
func BackfillRegistryConnections(ctx context.Context, db *pgx.Conn, excludeTeam string, dryRun bool, out io.Writer) error {
	if param.GetParam(ctx).ExternalRegistryEncryptionSecret == "" {
		return fmt.Errorf("external registry encryption secret is not set")
	}

	// Page in primary key order so identical repository names across teams
	// can straddle a batch boundary without losing any registrations.
	const candidates = `
		SELECT c.team_id, c.registry, c.image_name, c.username, c.password,
			ARRAY(SELECT DISTINCT t.connection_id::text FROM external_image_team t
				WHERE (t.team_id,t.registry,t.image_name) = (c.team_id,c.registry,c.image_name)
				AND t.connection_id <> '00000000-0000-0000-0000-000000000000' LIMIT 2)
		FROM external_image_credential c
		WHERE ($1 = '' OR c.team_id <> $1)
		AND (c.image_name,c.registry,c.team_id) > ($2,$3,$4)
		AND EXISTS (SELECT 1 FROM external_image_team t
			WHERE (t.team_id,t.registry,t.image_name) = (c.team_id,c.registry,c.image_name)
			AND t.connection_id = '00000000-0000-0000-0000-000000000000'
			AND t.digest_monitoring_enabled)
		ORDER BY c.image_name,c.registry,c.team_id LIMIT 100`
	type credential struct {
		team, registry, repo, username, password string
		ids                                      []string
	}
	var team, host, repo string
	var eligible, migrated, skipped int
	for {
		rows, err := db.Query(ctx, candidates, excludeTeam, repo, host, team)
		if err != nil {
			return err
		}
		batch, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (credential, error) {
			var c credential
			err := row.Scan(&c.team, &c.registry, &c.repo, &c.username, &c.password, &c.ids)
			return c, err
		})
		if err != nil {
			return err
		}
		if len(batch) == 0 {
			break
		}
		for _, c := range batch {
			team, host, repo = c.team, c.registry, c.repo
			if len(c.ids) > 1 {
				fmt.Fprintf(out, "manual review team=%s %s/%s has multiple connections\n", team, host, repo)
				skipped++
				continue
			}
			clear, err := image.DecryptExternalRegistryPassword(ctx, c.password)
			if err != nil || clear == "" || c.username == "" {
				fmt.Fprintf(out, "manual review team=%s %s/%s has unusable credentials\n", team, host, repo)
				skipped++
				continue
			}
			var id string
			var reviewReason string
			err = pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
				if len(c.ids) == 1 {
					id = c.ids[0]
					var encrypted string
					var duplicateTag bool
					err := tx.QueryRow(ctx, `
						SELECT password, EXISTS (
							SELECT 1 FROM external_image_team legacy
							JOIN external_image_team linked USING (team_id, registry, image_name, image_tag)
							WHERE legacy.team_id=$1 AND legacy.registry=$2 AND legacy.image_name=$5
							  AND legacy.connection_id='00000000-0000-0000-0000-000000000000'
							  AND legacy.digest_monitoring_enabled AND linked.connection_id=$3
						)
						FROM external_image_registry_connection
						WHERE team_id=$1 AND registry=$2 AND connection_id=$3 AND username=$4
						FOR SHARE`, team, host, id, c.username, repo).Scan(&encrypted, &duplicateTag)
					if err == pgx.ErrNoRows {
						reviewReason = "no matching connection for username"
						return nil
					}
					if err != nil {
						return err
					}
					if duplicateTag {
						reviewReason = "same tag registered with and without a connection"
						return nil
					}
					// Matching tokens can have different ciphertext, even with the same key.
					current, err := image.DecryptExternalRegistryPassword(ctx, encrypted)
					if err != nil || current != clear {
						reviewReason = "could not match connection credentials"
						return nil
					}
				}
				if dryRun {
					return nil
				}
				// Lock and recheck the credential before moving any registrations.
				err := tx.QueryRow(ctx, `
					SELECT COALESCE(NULLIF($6::text,''),gen_random_uuid()::text) FROM external_image_credential
					WHERE team_id=$1 AND registry=$2 AND image_name=$3 AND username=$4 AND password=$5
					FOR UPDATE`, team, host, repo, c.username, c.password, id).Scan(&id)
				if err != nil {
					return err
				}
				tag, err := tx.Exec(ctx, `
					UPDATE external_image_team t SET connection_id=$4,
						next_check_digest_at=COALESCE(t.next_check_digest_at, (
							SELECT tag.next_check_digest_at FROM external_image_tag tag
							WHERE tag.registry=t.registry AND tag.image_name=t.image_name AND tag.image_tag=t.image_tag
						))
					WHERE team_id=$1 AND registry=$2 AND image_name=$3 AND digest_monitoring_enabled
					AND connection_id='00000000-0000-0000-0000-000000000000'
					AND NOT EXISTS (SELECT 1 FROM external_image_team
						WHERE team_id=$1 AND registry=$2 AND image_name=$3
						AND connection_id<>'00000000-0000-0000-0000-000000000000'
						AND connection_id<>$4)`, team, host, repo, id)
				if err != nil {
					return err
				}
				if tag.RowsAffected() == 0 {
					return fmt.Errorf("registrations changed during migration, rerun after checking writers")
				}
				if len(c.ids) == 1 {
					return nil
				}
				// Migrate passwords encrypted with the base64-encoded secret to the API's decoded secret.
				password, err := image.EncryptExternalRegistryPassword(ctx, clear)
				if err != nil {
					return err
				}
				_, err = tx.Exec(ctx, `INSERT INTO external_image_registry_connection
					(connection_id, team_id, registry, username, password) VALUES ($1,$2,$3,$4,$5)`,
					id, team, host, c.username, password)
				return err
			})
			if err != nil {
				return fmt.Errorf("migrate team=%s %s/%s: %w", team, host, repo, err)
			}
			if reviewReason != "" {
				fmt.Fprintf(out, "manual review team=%s %s/%s %s\n", team, host, repo, reviewReason)
				skipped++
				continue
			}
			eligible++
			if dryRun {
				fmt.Fprintf(out, "would migrate team=%s %s/%s\n", team, host, repo)
				continue
			}
			migrated++
			fmt.Fprintf(out, "team=%s %s/%s connection_id=%s\n", team, host, repo, id)
		}
	}
	fmt.Fprintf(out, "eligible=%d migrated=%d skipped=%d dry_run=%t\n", eligible, migrated, skipped, dryRun)
	if skipped > 0 {
		return fmt.Errorf("%d repositories require manual review", skipped)
	}
	return nil
}
