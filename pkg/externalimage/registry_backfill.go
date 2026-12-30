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
			EXISTS (SELECT 1 FROM external_image_team t
				WHERE (t.team_id,t.registry,t.image_name) = (c.team_id,c.registry,c.image_name)
				AND t.connection_id <> '00000000-0000-0000-0000-000000000000')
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
		mixed                                    bool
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
			err := row.Scan(&c.team, &c.registry, &c.repo, &c.username, &c.password, &c.mixed)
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
			if c.mixed {
				fmt.Fprintf(out, "manual review team=%s %s/%s has both legacy and connected registrations\n", team, host, repo)
				skipped++
				continue
			}
			// Older passwords were encrypted using the base64-encoded secret.
			// Re-encrypt them with the decoded secret so the API can read them.
			password, err := image.ReencryptExternalRegistryPassword(ctx, c.password)
			if err != nil || c.username == "" {
				fmt.Fprintf(out, "manual review team=%s %s/%s has unusable credentials\n", team, host, repo)
				skipped++
				continue
			}
			eligible++
			if dryRun {
				fmt.Fprintf(out, "would migrate team=%s %s/%s\n", team, host, repo)
				continue
			}
			var id string
			err = pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
				// Lock and recheck the credential before moving any registrations.
				err := tx.QueryRow(ctx, `
					SELECT gen_random_uuid()::text FROM external_image_credential
					WHERE team_id=$1 AND registry=$2 AND image_name=$3 AND username=$4 AND password=$5
					FOR UPDATE`, team, host, repo, c.username, c.password).Scan(&id)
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
						AND connection_id<>'00000000-0000-0000-0000-000000000000')`, team, host, repo, id)
				if err != nil {
					return err
				}
				if tag.RowsAffected() == 0 {
					return fmt.Errorf("registrations changed during migration, rerun after checking writers")
				}
				_, err = tx.Exec(ctx, `INSERT INTO external_image_registry_connection
					(connection_id, team_id, registry, username, password) VALUES ($1,$2,$3,$4,$5)`,
					id, team, host, c.username, password)
				return err
			})
			if err != nil {
				return fmt.Errorf("migrate team=%s %s/%s: %w", team, host, repo, err)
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
