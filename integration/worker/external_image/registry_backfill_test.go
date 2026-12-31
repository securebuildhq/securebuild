package worker_test

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"encoding/base64"
	"path/filepath"
	"testing"

	"github.com/securebuildhq/securebuild/integration/testutil"
	"github.com/securebuildhq/securebuild/pkg/externalimage"
	"github.com/securebuildhq/securebuild/pkg/param"
	"github.com/stretchr/testify/require"
)

func TestRegistryConnectionBackfill(t *testing.T) {
	if testing.Short() {
		t.Skip("requires PostgreSQL")
	}
	ctx := t.Context()
	db := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, db)
	root, err := testutil.FindProjectRoot()
	require.NoError(t, err)
	require.NoError(t, testutil.ApplySchemaHero(ctx, db.ConnStr, filepath.Join(root, "db", "schema", "tables"), false))
	// The worker secret is already usable even when it happens to be valid base64.
	const secret = "abcd"
	t.Setenv("EXTERNAL_REGISTRY_ENCRYPTION_SECRET", secret)
	ctx, err = param.Init(param.InitSourceEnvironment, map[string]string{"DB_URI": db.ConnStr})
	require.NoError(t, err)
	conn, err := db.Pool.Acquire(ctx)
	require.NoError(t, err)
	defer conn.Release()
	fixtures := filepath.Join(root, "integration", "worker", "external_image", "testdata")
	require.NoError(t, testutil.ApplySchemaHero(ctx, db.ConnStr, filepath.Join(fixtures, "registry-backfill"), true))
	var out bytes.Buffer
	run := func(dry bool) error {
		out.Reset()
		return externalimage.BackfillRegistryConnections(ctx, conn.Conn(), "b", dry, &out)
	}
	require.NoError(t, run(true))
	require.Contains(t, out.String(), "eligible=2 migrated=0")
	require.NoError(t, run(false))
	require.Contains(t, out.String(), "migrated=2")
	// Changing the shared schedule must no longer move either registration's check.
	_, err = conn.Exec(ctx, "UPDATE external_image_tag SET next_check_digest_at='2030-01-03' WHERE image_name='backend'")
	require.NoError(t, err)
	var scheduled int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM external_image_team
		WHERE team_id='a' AND image_name='backend' AND (
			(image_tag='v1' AND next_check_digest_at='2030-01-01') OR
			(image_tag='v2' AND next_check_digest_at='2030-01-02'))`).Scan(&scheduled))
	require.Equal(t, 2, scheduled)
	require.NotContains(t, out.String(), "old-test-token")
	var untouched int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM external_image_team
		WHERE connection_id='00000000-0000-0000-0000-000000000000'
		AND (team_id='b' OR image_name='public')`).Scan(&untouched))
	require.Equal(t, 3, untouched)
	require.NoError(t, run(false))
	require.Contains(t, out.String(), "eligible=0 migrated=0")
	var connections, tags, legacy int
	var encrypted []string
	require.NoError(t, conn.QueryRow(ctx, `
		SELECT count(DISTINCT c.connection_id),count(*),array_agg(DISTINCT c.password),(SELECT count(*) FROM external_image_credential)
		FROM external_image_team t JOIN external_image_registry_connection c USING(team_id,registry,connection_id)
		WHERE t.team_id='a' AND t.image_name IN ('backend','frontend')`).Scan(&connections, &tags, &encrypted, &legacy))
	require.Equal(t, 2, connections)
	require.Equal(t, 4, tags)
	require.Equal(t, 3, legacy)
	// Like the API, only accept the decoded secret. The worker's legacy fallback
	// would also accept a password re-encrypted with the wrong key.
	key := sha256.Sum256([]byte(secret))
	block, err := aes.NewCipher(key[:])
	require.NoError(t, err)
	gcm, err := cipher.NewGCMWithRandomNonce(block)
	require.NoError(t, err)
	require.Len(t, encrypted, 2)
	for _, stored := range encrypted {
		data, err := base64.StdEncoding.DecodeString(stored)
		require.NoError(t, err)
		password, err := gcm.Open(nil, nil, data, nil)
		require.NoError(t, err)
		require.Equal(t, "old-test-token", string(password))
	}
	// The same repository spans two pages. Keep b excluded until the final pass.
	_, err = conn.Exec(ctx, `
		INSERT INTO external_image_credential (team_id,registry,image_name,username,password,created_at)
		SELECT 'extra-' || n,registry,image_name,username,password,now()
		FROM external_image_credential CROSS JOIN generate_series(1,101) AS n WHERE team_id='b';
		INSERT INTO external_image_team (team_id,registry,image_name,image_tag,created_at)
		SELECT team_id,registry,image_name,'latest',now() FROM external_image_credential WHERE team_id LIKE 'extra-%'`)
	require.NoError(t, err)
	require.NoError(t, run(false))
	require.Contains(t, out.String(), "eligible=101 migrated=101")
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(DISTINCT c.connection_id)
		FROM external_image_team t JOIN external_image_registry_connection c USING(team_id,registry,connection_id)
		WHERE t.team_id LIKE 'extra-%'`).Scan(&connections))
	require.Equal(t, 101, connections)
	out.Reset()
	require.NoError(t, externalimage.BackfillRegistryConnections(ctx, conn.Conn(), "", false, &out))
	require.Contains(t, out.String(), "eligible=1 migrated=1")
	require.NoError(t, testutil.ApplySchemaHero(ctx, db.ConnStr, filepath.Join(fixtures, "registry-backfill-late"), true))
	// A second connection on the same repo is ambiguous even with identical credentials.
	_, err = conn.Exec(ctx, `UPDATE external_image_team SET image_name='backend',image_tag='other'
		WHERE team_id='a' AND image_name='frontend' AND image_tag='v1'`)
	require.NoError(t, err)
	require.ErrorContains(t, run(false), "manual review")
	require.Contains(t, out.String(), "multiple connections")
	_, err = conn.Exec(ctx, `UPDATE external_image_team SET image_name='frontend',image_tag='v1'
		WHERE team_id='a' AND image_name='backend' AND image_tag='other'`)
	require.NoError(t, err)

	// A rotated password must not be overwritten or used for the old tag.
	setLegacyToken := func(token string) {
		t.Helper()
		encrypted := base64.StdEncoding.EncodeToString(gcm.Seal(nil, nil, []byte(token), nil))
		_, err := conn.Exec(ctx, `UPDATE external_image_credential SET password=$1
			WHERE team_id='a' AND image_name='backend'`, encrypted)
		require.NoError(t, err)
	}
	setLegacyToken("different-token")
	require.ErrorContains(t, run(true), "manual review")
	require.ErrorContains(t, run(false), "manual review")
	require.Contains(t, out.String(), "migrated=0 skipped=1")
	setLegacyToken("old-test-token")
	_, err = conn.Exec(ctx, `UPDATE external_image_team SET image_tag='late'
		WHERE team_id='a' AND image_name='backend' AND image_tag='v1'`)
	require.NoError(t, err)
	require.ErrorContains(t, run(false), "manual review")
	require.Contains(t, out.String(), "same tag")
	_, err = conn.Exec(ctx, `UPDATE external_image_team SET image_tag='v1'
		WHERE team_id='a' AND image_name='backend' AND image_tag='late'
		AND connection_id<>'00000000-0000-0000-0000-000000000000'`)
	require.NoError(t, err)
	require.NoError(t, run(true))
	require.Contains(t, out.String(), "eligible=1 migrated=0")
	require.NoError(t, run(false))
	require.Contains(t, out.String(), "migrated=1")
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(DISTINCT connection_id), count(*)
		FROM external_image_team WHERE team_id='a' AND image_name='backend'`).Scan(&connections, &tags))
	require.Equal(t, 1, connections)
	require.Equal(t, 3, tags)
}
