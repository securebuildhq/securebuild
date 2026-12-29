package worker_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/securebuildhq/securebuild/integration/testutil"
	"github.com/securebuildhq/securebuild/pkg/externalimage"
	externalimagetypes "github.com/securebuildhq/securebuild/pkg/externalimage/types"
	"github.com/securebuildhq/securebuild/pkg/listener"
	listenertypes "github.com/securebuildhq/securebuild/pkg/listener/types"
	"github.com/securebuildhq/securebuild/pkg/param"
	"github.com/securebuildhq/securebuild/pkg/persistence"
	"github.com/securebuildhq/securebuild/pkg/sbom"
	"github.com/securebuildhq/securebuild/pkg/storage"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestExternalImageScanStatusTransitions verifies the complete state transition workflow
// for external image scanning with separate SBOM and scan status tracking:
// SBOM: pending → generating → succeeded
// Scan: queued → running → succeeded
// Uses the actual handler code with mocked SBOM/scan operations.
func TestExternalImageScanStatusTransitions(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}
	t.Parallel()

	ctx := context.Background()

	// Setup test database
	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	// Apply base schema (external_image tables)
	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)

	schemaDir := filepath.Join(projectRoot, "db", "schema", "tables")
	err = testutil.ApplySchemaHero(ctx, testDB.ConnStr, schemaDir, false)
	require.NoError(t, err)

	// Apply seed data
	seedDataDir := filepath.Join(projectRoot, "integration", "worker", "external_image", "testdata", "seed-data")
	err = testutil.ApplySchemaHero(ctx, testDB.ConnStr, seedDataDir, true)
	require.NoError(t, err)

	// Initialize context with database + MinIO object storage
	ctx, minioStorage := setupMinIOOverrides(ctx, t, testDB.ConnStr)
	defer testutil.TeardownMinIO(ctx, t, minioStorage)

	err = persistence.InitPostgres(ctx)
	require.NoError(t, err)
	defer persistence.ClosePool(ctx)

	testDigest := "sha256:test-transition-digest-12345678901234567890123456789012"

	// Mock SBOM fetch to return results for x86_64 only
	mockFetchSBOM := func(ctx context.Context, registry string, imageName string, digest string) ([]sbom.SBOMResult, error) {
		return []sbom.SBOMResult{
			{
				Architecture:   "linux/amd64",
				SBOM:           `{"artifacts":[],"source":{"type":"image","target":{"imageIndex":0}}}`,
				Source:         "syft",
				ImageSizeBytes: 1024000,
				ImageDigest:    "sha256:mockdigest-x86-64",
			},
		}, nil
	}

	// Mock scan to return success results
	mockScanExternalImage := func(ctx context.Context, digest string) (map[string]string, error) {
		return map[string]string{
			"x86_64": `{"matches":[],"descriptor":{"name":"grype","version":"0.95.0"}}`,
		}, nil
	}

	t.Run("Complete happy path workflow", func(t *testing.T) {
		// Step 1: Add external image tag (simulates monitor detecting new image)
		err := externalimage.AddExternalImage(ctx, "docker.io", "library/nginx", "latest", testDigest, "", "")
		require.NoError(t, err)

		// Step 2: Initialize SBOM pending status (simulates monitor before enqueuing)
		err = externalimage.InitializeSBOMStatusPending(ctx, testDigest, "x86_64")
		require.NoError(t, err)

		// Verify single SBOM status exists
		sbomStatuses := getSBOMStatuses(t, ctx, testDigest)
		require.Len(t, sbomStatuses, 1, "Should create single SBOM status")
		assert.Equal(t, "pending", sbomStatuses[0].Status, "SBOM status should be pending")

		// Step 3: Process SBOM handler (simulates worker processing the job)
		// Create payload
		payload := listenertypes.ExternalImageSbomPayload{
			Digest: testDigest,
			Arch:   "x86_64",
		}

		// Set up mocks
		ctx = setupMocks(ctx, mockFetchSBOM, mockScanExternalImage)

		// Call the actual handler - it will:
		// - Set SBOM status to generating
		// - Fetch SBOM (mocked)
		// - Set SBOM status to succeeded for found architectures
		// - Initialize scan status to queued for found architectures
		// - Cleanup SBOM status for missing architectures
		err = listener.HandleExternalImageSbom(ctx, payload)
		require.NoError(t, err)

		// Verify SBOM status is succeeded
		sbomStatuses = getSBOMStatuses(t, ctx, testDigest)
		require.Len(t, sbomStatuses, 1, "Should have single SBOM status")
		assert.Equal(t, "succeeded", sbomStatuses[0].Status)

		// Verify scan status is queued for x86_64
		scanStatuses := getScanStatuses(t, ctx, testDigest)
		require.Len(t, scanStatuses, 1, "Should only have x86_64 scan status")
		assert.Equal(t, "x86_64", scanStatuses[0].Arch)
		assert.Equal(t, "queued", scanStatuses[0].Status)

		// Step 4: Run scan (simulates scan worker)
		// This will:
		// - Set scan status to running
		// - Execute scan (mocked)
		// - Set scan status to succeeded
		err = listener.RunScanForDigest(ctx, testDigest)
		require.NoError(t, err)

		// Verify final scan state is succeeded
		scanStatuses = getScanStatuses(t, ctx, testDigest)
		require.Len(t, scanStatuses, 1)
		scanStatus := scanStatuses[0]
		assert.Equal(t, "succeeded", scanStatus.Status)
		require.NotNil(t, scanStatus.ScanCompletedAt, "Scan completed timestamp should be set")
		successfulScanCompletedAt := *scanStatus.ScanCompletedAt
		assert.NotEmpty(t, scanStatus.ParsedResults, "Parsed results should be set")
		storedParsedResults := *scanStatus.ParsedResults
		successfulFreshness := getSBOMLastSecurityScannedAt(t, ctx, testDigest)
		require.NotNil(t, successfulFreshness["x86_64"])
		assert.Equal(t, successfulScanCompletedAt, *successfulFreshness["x86_64"],
			"Result metadata and successful freshness should publish with the same timestamp")

		// A later status-only update must preserve the last successful counts.
		err = externalimage.SetExternalImageScanStatus(ctx, externalimage.SetExternalImageScanStatusParams{
			Digest:            testDigest,
			Arch:              "x86_64",
			Status:            externalimage.ScanStatusFailed,
			ScanStatusMessage: "test failure after successful scan",
		})
		require.NoError(t, err)

		scanStatuses = getScanStatuses(t, ctx, testDigest)
		require.Len(t, scanStatuses, 1)
		assert.Equal(t, "failed", scanStatuses[0].Status)
		require.NotNil(t, scanStatuses[0].ScanCompletedAt)
		assert.Equal(t, successfulScanCompletedAt, *scanStatuses[0].ScanCompletedAt,
			"A failed refresh must preserve the last successful completion time")
		require.NotNil(t, scanStatuses[0].ParsedResults)
		assert.Equal(t, storedParsedResults, *scanStatuses[0].ParsedResults)

		// A later success replaces the failed attempt state and advances freshness.
		err = listener.RunScanForDigest(ctx, testDigest)
		require.NoError(t, err)
		scanStatuses = getScanStatuses(t, ctx, testDigest)
		require.Len(t, scanStatuses, 1)
		assert.Equal(t, "succeeded", scanStatuses[0].Status)
		assert.Nil(t, scanStatuses[0].ScanStatusMessage)
		require.NotNil(t, scanStatuses[0].ScanCompletedAt)
		assert.True(t, scanStatuses[0].ScanCompletedAt.After(successfulScanCompletedAt),
			"A recovered scan should advance the successful completion time")

		// Verify SBOM status remains succeeded
		sbomStatuses = getSBOMStatuses(t, ctx, testDigest)
		require.Len(t, sbomStatuses, 1)
		assert.Equal(t, "succeeded", sbomStatuses[0].Status)
	})

	t.Run("Successful metadata rolls back when freshness cannot be published", func(t *testing.T) {
		missingSBOMDigest := "sha256:test-missing-sbom-1234567890123456789012345678901234"
		generationID := "missing-sbom-generation"
		require.NoError(t, externalimage.SetScanStatusRunning(ctx, missingSBOMDigest, "x86_64", generationID))
		err := externalimage.SetExternalImageScanStatus(ctx, externalimage.SetExternalImageScanStatusParams{
			Digest:               missingSBOMDigest,
			Arch:                 "x86_64",
			ScanGenerationID:     generationID,
			Status:               externalimage.ScanStatusSucceeded,
			ParsedResults:        `{"total":0}`,
			ParsedResultsDetails: `{"counts":{"total":0}}`,
			RawResult:            `{"matches":[]}`,
		})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "expected 1 SBOM row")

		conn := persistence.MustGetPooledPostgresSession(ctx)
		defer conn.Release()
		var status string
		var selectedGeneration, parsedResults *string
		require.NoError(t, conn.QueryRow(ctx,
			`SELECT status, selected_scan_generation_id, parsed_results
			 FROM external_image_scan WHERE digest = $1 AND arch = 'x86_64'`,
			missingSBOMDigest).Scan(&status, &selectedGeneration, &parsedResults))
		assert.Equal(t, "running", status, "successful status should roll back with the failed freshness update")
		assert.Nil(t, selectedGeneration, "candidate must not become selected")
		assert.Nil(t, parsedResults, "compact counts must not publish")
	})
}

func TestExternalImageSbomWaitsForBuilderCapacity(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}
	t.Parallel()

	ctx := context.Background()
	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)
	require.NoError(t, testutil.ApplySchemaHero(ctx, testDB.ConnStr,
		filepath.Join(projectRoot, "db", "schema", "tables"), false))

	ctx, err = param.Init(param.InitSourceEnvironment, map[string]string{"DB_URI": testDB.ConnStr})
	require.NoError(t, err)
	require.NoError(t, persistence.InitPostgres(ctx))
	defer persistence.ClosePool(ctx)

	digest := "sha256:test-sbom-capacity-1234567890123456789012345678901234"
	require.NoError(t, externalimage.AddExternalImage(ctx, "docker.io", "library/nginx", "capacity-test", digest, "", ""))
	require.NoError(t, externalimage.InitializeSBOMStatusPending(ctx, digest, "x86_64"))

	cache, err := sbom.InitSbomDownloadCapacityCache(ctx)
	require.NoError(t, err)
	ctx = listener.WithSbomDownloadCapacityCache(ctx, cache)

	err = listener.HandleExternalImageSbom(ctx, listenertypes.ExternalImageSbomPayload{
		Digest:               digest,
		Arch:                 "x86_64",
		ArchitectureVerified: true,
	})
	require.Error(t, err)
	var retryAfter *listener.RetryAfterError
	require.True(t, errors.As(err, &retryAfter))
	assert.Equal(t, 15*time.Second, retryAfter.Delay)
	assert.Zero(t, retryAfter.MaxAge)

	statuses := getSBOMStatuses(t, ctx, digest)
	require.Len(t, statuses, 1)
	assert.Equal(t, "pending", statuses[0].Status)
	require.NotNil(t, statuses[0].StatusMessage)
	assert.Equal(t, "waiting for builder capacity", *statuses[0].StatusMessage)
}

func TestDigestMonitoringIsScopedToEachTeam(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}
	t.Parallel()

	ctx := context.Background()
	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)
	require.NoError(t, testutil.ApplySchemaHero(ctx, testDB.ConnStr,
		filepath.Join(projectRoot, "db", "schema", "tables"), false))

	ctx, err = param.Init(param.InitSourceEnvironment, map[string]string{"DB_URI": testDB.ConnStr})
	require.NoError(t, err)
	require.NoError(t, persistence.InitPostgres(ctx))
	defer persistence.ClosePool(ctx)

	const (
		imageName = "shared/private-image"
		imageTag  = "latest"
		digest    = "sha256:team-scoped-monitoring-1234567890123456789012345678"
	)
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v2/" {
			w.Header().Set("WWW-Authenticate", `Basic realm="registry"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		attempts.Add(1)
		user, _, _ := r.BasicAuth()
		if user != "second" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/vnd.oci.image.index.v1+json")
		_, _ = io.WriteString(w, `{"schemaVersion":2,"manifests":[{"platform":{"os":"linux","architecture":"amd64"}}]}`)
	}))
	defer server.Close()
	registry := strings.TrimPrefix(server.URL, "http://")
	_, err = testDB.Pool.Exec(ctx, `
		INSERT INTO external_image_tag
			(registry, image_name, image_tag, created_at, last_submitted_at, digest,
			 next_check_digest_at, next_scan_at)
		VALUES ($1, $2, $3, NOW(), NOW(), $4, NOW() - INTERVAL '1 hour', NOW())
	`, registry, imageName, imageTag, digest)
	require.NoError(t, err)

	_, err = testDB.Pool.Exec(ctx, `
		INSERT INTO external_image_team
			(team_id, registry, image_name, image_tag, created_at, digest_monitoring_enabled)
		VALUES
			('legacy-team', $1, $2, $3, NOW(), true),
			('typed-team', $1, $2, $3, NOW(), false)
	`, registry, imageName, imageTag)
	require.NoError(t, err)

	images, err := externalimage.ListExternalImagesNeedDigestCheck(ctx)
	require.NoError(t, err)
	require.Len(t, images, 1)
	assert.Equal(t, "legacy-team", images[0].TeamID)
	assert.Equal(t, registry, images[0].Registry)
	assert.Equal(t, imageName, images[0].ImageName)
	assert.Equal(t, digest, images[0].Digest)
	assert.Equal(t, []string{imageTag}, images[0].Tags)

	// Each connection gets its own check. The third connection isn't due yet.
	_, err = testDB.Pool.Exec(ctx, "DELETE FROM external_image_team WHERE team_id='legacy-team'")
	require.NoError(t, err)
	const first = "00000000-0000-4000-8000-000000000001"
	const second = "00000000-0000-4000-8000-000000000002"
	const third = "00000000-0000-4000-8000-000000000003"
	const encrypted = "2r8ZJs6DuKo1gtNwNl5HEOhAlrTfOZUsQ+pt2kmsJuk22Dy7MMAP5ZOk"
	param.GetParam(ctx).ExternalRegistryEncryptionSecret = "test-encryption-secret-32bytes!!"
	for username, id := range map[string]string{"first": first, "second": second, "third": third} {
		_, err = testDB.Pool.Exec(ctx, `INSERT INTO external_image_registry_connection
			(connection_id,team_id,registry,username,password) VALUES ($1,'legacy-team',$2,$3,$4)`,
			id, registry, username, encrypted)
		require.NoError(t, err)
		_, err = testDB.Pool.Exec(ctx, `INSERT INTO external_image_team
			(connection_id,team_id,registry,image_name,image_tag,created_at,next_check_digest_at)
			VALUES ($1,'legacy-team',$2,$3,$4,NOW(),CASE WHEN $5 THEN NOW()+INTERVAL '2 days' ELSE NOW()-INTERVAL '1 hour' END)`,
			id, registry, imageName, imageTag, id == third)
		require.NoError(t, err)
	}
	images, err = externalimage.ListExternalImagesNeedDigestCheck(ctx)
	require.NoError(t, err)
	require.Len(t, images, 2)
	require.ElementsMatch(t, []string{first, second}, []string{images[0].ConnectionID, images[1].ConnectionID})
	for id, want := range map[string]string{first: "first", second: "second"} {
		username, password, err := externalimage.GetConnectionCredentials(ctx, "legacy-team", registry, imageName, id)
		require.NoError(t, err)
		assert.Equal(t, "old-test-token", password)
		assert.Equal(t, want, username)
	}
	_, _, err = externalimage.GetConnectionCredentials(ctx, "typed-team", registry, imageName, first)
	require.Error(t, err)
	username, password, err := externalimage.GetConnectionCredentials(ctx, "legacy-team", registry, imageName, "")
	require.NoError(t, err)
	assert.Empty(t, username)
	assert.Empty(t, password)

	// An older client can still submit credentials for its own unpinned job.
	_, err = testDB.Pool.Exec(ctx, `INSERT INTO external_image_credential
		(team_id, registry, image_name, username, password, created_at)
		VALUES ('legacy-team',$1,$2,'legacy',$3,NOW())`, registry, imageName, encrypted)
	require.NoError(t, err)
	username, _, err = externalimage.GetConnectionCredentials(ctx, "legacy-team", registry, imageName, "")
	require.NoError(t, err)
	assert.Equal(t, "legacy", username)

	monitorCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	go externalimage.StartMonitor(monitorCtx)
	require.Eventually(t, func() bool {
		var id string
		err := testDB.Pool.QueryRow(ctx, `SELECT payload->>'connection_id' FROM work_queue
			WHERE channel='external_image_sbom' AND payload->>'image_name'=$1`, imageName).Scan(&id)
		return err == nil && id == second
	}, 5*time.Second, 50*time.Millisecond)
	require.Eventually(t, func() bool {
		var scheduled bool
		err := testDB.Pool.QueryRow(ctx, `SELECT count(*)=3 AND bool_and(
			CASE connection_id WHEN $1 THEN next_check_digest_at BETWEEN NOW()+INTERVAL '23 hours' AND NOW()+INTERVAL '25 hours'
			                   WHEN $2 THEN next_check_digest_at BETWEEN NOW()+INTERVAL '3 hours' AND NOW()+INTERVAL '5 hours'
			                   ELSE next_check_digest_at > NOW()+INTERVAL '47 hours' END)
			FROM external_image_team WHERE team_id='legacy-team' AND registry=$3 AND image_name=$4 AND image_tag=$5`,
			first, second, registry, imageName, imageTag).Scan(&scheduled)
		return err == nil && scheduled
	}, 5*time.Second, 50*time.Millisecond)
	assert.Equal(t, int32(2), attempts.Load())
}

func TestExternalImageSBOMUsesSubmittedRegistrySource(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}
	t.Parallel()

	ctx := context.Background()
	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)
	require.NoError(t, testutil.ApplySchemaHero(ctx, testDB.ConnStr,
		filepath.Join(projectRoot, "db", "schema", "tables"), false))

	ctx, minioStorage := setupMinIOOverrides(ctx, t, testDB.ConnStr)
	defer testutil.TeardownMinIO(ctx, t, minioStorage)
	require.NoError(t, persistence.InitPostgres(ctx))
	defer persistence.ClosePool(ctx)

	const (
		teamID             = "source-selection-team"
		digest             = "sha256:shared-source-selection-123456789012345678901234567"
		submittedRegistry  = "a.example.com"
		submittedImageName = "private/image"
		otherRegistry      = "z.example.com"
		otherImageName     = "mirror/image"
	)
	_, err = testDB.Pool.Exec(ctx, `
		INSERT INTO external_image (registry, image_name, created_at)
		VALUES ($1, $2, NOW()), ($3, $4, NOW())
	`, submittedRegistry, submittedImageName, otherRegistry, otherImageName)
	require.NoError(t, err)
	_, err = testDB.Pool.Exec(ctx, `
		INSERT INTO external_image_tag
			(registry, image_name, image_tag, created_at, last_submitted_at, digest,
			 next_check_digest_at, next_scan_at)
		VALUES
			($1, $2, 'latest', NOW(), NOW(), $5, NOW() + INTERVAL '4 hours', NOW()),
			($3, $4, 'latest', NOW(), NOW(), $5, NOW() + INTERVAL '4 hours', NOW())
	`, submittedRegistry, submittedImageName, otherRegistry, otherImageName, digest)
	require.NoError(t, err)
	_, err = testDB.Pool.Exec(ctx, `
		INSERT INTO external_image_team
			(team_id, registry, image_name, image_tag, created_at, digest_monitoring_enabled)
		VALUES
			($5, $1, $2, 'latest', NOW(), false),
			($5, $3, $4, 'latest', NOW(), false)
	`, submittedRegistry, submittedImageName, otherRegistry, otherImageName, teamID)
	require.NoError(t, err)

	var fetchedRegistry, fetchedImageName string
	mockFetchSBOM := func(ctx context.Context, registry, imageName, digest string) ([]sbom.SBOMResult, error) {
		fetchedRegistry = registry
		fetchedImageName = imageName
		return []sbom.SBOMResult{{
			Architecture: "linux/amd64",
			SBOM:         `{"artifacts":[]}`,
			Source:       "syft",
			ImageDigest:  digest,
		}}, nil
	}
	mockScanExternalImage := func(ctx context.Context, digest string) (map[string]string, error) {
		return map[string]string{"x86_64": `{"matches":[]}`}, nil
	}
	ctx = setupMocks(ctx, mockFetchSBOM, mockScanExternalImage)

	require.NoError(t, listener.HandleExternalImageSbom(ctx, listenertypes.ExternalImageSbomPayload{
		Digest:               digest,
		Arch:                 "x86_64",
		TeamID:               teamID,
		Registry:             submittedRegistry,
		ImageName:            submittedImageName,
		ArchitectureVerified: true,
	}))
	assert.Equal(t, submittedRegistry, fetchedRegistry)
	assert.Equal(t, submittedImageName, fetchedImageName)
}

func TestEnqueueExternalImageSBOMWorkDeduplicatesActiveAndRecoversStaleGeneration(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}
	t.Parallel()

	ctx := context.Background()
	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)
	require.NoError(t, testutil.ApplySchemaHero(ctx, testDB.ConnStr,
		filepath.Join(projectRoot, "db", "schema", "tables"), false))
	require.NoError(t, testutil.ApplySchemaHero(ctx, testDB.ConnStr,
		filepath.Join(projectRoot, "integration", "worker", "external_image", "testdata", "sbom-enqueue"), true))

	ctx, err = param.Init(param.InitSourceEnvironment, map[string]string{"DB_URI": testDB.ConnStr})
	require.NoError(t, err)
	require.NoError(t, persistence.InitPostgres(ctx))
	defer persistence.ClosePool(ctx)

	t.Run("builder recovery owns a separate pull credential", func(t *testing.T) {
		const sourceCredentialID = "source-recovery-credential"
		const recoveryDigest = "sha256:test-builder-recovery-123456789012345678901234567890"
		_, err := testDB.Pool.Exec(ctx, `
			INSERT INTO external_image_pull_credential
				(id, team_id, registry, image_name, credential_type, username, password,
				 provider_expires_at, delete_after, created_at)
			VALUES ($1, 'team-1', 'registry.example.com', 'private/image', 'basic',
			        'test-user', 'encrypted-password', NULL, NOW() + INTERVAL '1 hour', NOW())
		`, sourceCredentialID)
		require.NoError(t, err)

		payload := `{"digest":"` + recoveryDigest + `","arch":"x86_64","team_id":"team-1","credential_id":"` + sourceCredentialID + `"}`
		replacementCredentialID, err := externalimage.EnqueueRecoveredSBOMWork(ctx, payload, sourceCredentialID, "team-1")
		require.NoError(t, err)
		require.NotEmpty(t, replacementCredentialID)
		require.NotEqual(t, sourceCredentialID, replacementCredentialID)

		var queuedCredentialID string
		require.NoError(t, testDB.Pool.QueryRow(ctx, `
			SELECT payload->>'credential_id'
			FROM work_queue
			WHERE channel = 'external_image_sbom' AND payload->>'digest' = $1
		`, recoveryDigest).Scan(&queuedCredentialID))
		require.Equal(t, replacementCredentialID, queuedCredentialID)

		var sourceCount int
		require.NoError(t, testDB.Pool.QueryRow(ctx, `
			SELECT COUNT(*) FROM external_image_pull_credential WHERE id = $1
		`, sourceCredentialID).Scan(&sourceCount))
		require.Zero(t, sourceCount, "credential ownership should transfer to the replacement")

		// A late cleanup from the abandoned download must not delete the
		// replacement's separately owned credential.
		require.NoError(t, externalimage.DeleteExternalImagePullCredential(ctx, sourceCredentialID))
		var clonedPassword string
		var clonedDeleteAfter, clonedCreatedAt time.Time
		require.NoError(t, testDB.Pool.QueryRow(ctx, `
			SELECT password, delete_after, created_at
			FROM external_image_pull_credential
			WHERE id = $1 AND team_id = 'team-1'
		`, replacementCredentialID).Scan(&clonedPassword, &clonedDeleteAfter, &clonedCreatedAt))
		require.Equal(t, "encrypted-password", clonedPassword)
		require.WithinDuration(t, clonedCreatedAt.Add(24*time.Hour), clonedDeleteAfter, time.Second)
	})

	t.Run("builder recovery remains capped by provider expiration", func(t *testing.T) {
		const sourceCredentialID = "source-provider-capped-credential"
		const recoveryDigest = "sha256:test-provider-capped-recovery-123456789012345678901234"
		providerExpiresAt := time.Now().UTC().Add(time.Hour)
		_, err := testDB.Pool.Exec(ctx, `
			INSERT INTO external_image_pull_credential
				(id, team_id, registry, image_name, credential_type, username, password,
				 provider_expires_at, delete_after, created_at)
			VALUES ($1, 'team-1', 'registry.example.com', 'private/image',
			        'ecr_authorization_token', 'AWS', 'encrypted-token', $2,
			        NOW() + INTERVAL '5 minutes', NOW())
		`, sourceCredentialID, providerExpiresAt)
		require.NoError(t, err)

		payload := `{"digest":"` + recoveryDigest + `","arch":"x86_64","team_id":"team-1","credential_id":"` + sourceCredentialID + `"}`
		replacementCredentialID, err := externalimage.EnqueueRecoveredSBOMWork(ctx, payload, sourceCredentialID, "team-1")
		require.NoError(t, err)

		var clonedProviderExpiresAt, clonedDeleteAfter time.Time
		require.NoError(t, testDB.Pool.QueryRow(ctx, `
			SELECT provider_expires_at, delete_after
			FROM external_image_pull_credential
			WHERE id = $1
		`, replacementCredentialID).Scan(&clonedProviderExpiresAt, &clonedDeleteAfter))
		require.WithinDuration(t, providerExpiresAt, clonedProviderExpiresAt, time.Millisecond)
		require.WithinDuration(t, providerExpiresAt, clonedDeleteAfter, time.Millisecond)
	})

	digest := "sha256:test-sbom-enqueue-1234567890123456789012345678901234"
	payload := `{"digest":"` + digest + `","team_id":"team-1"}`

	enqueued, err := externalimage.EnqueueSBOMWork(ctx, payload, digest, "x86_64")
	require.NoError(t, err)
	require.True(t, enqueued)
	enqueued, err = externalimage.EnqueueSBOMWork(ctx, payload, digest, "x86_64")
	require.NoError(t, err)
	require.False(t, enqueued, "pending work must be deduplicated")
	enqueued, err = externalimage.EnqueueSBOMWork(ctx, payload, digest, "aarch64")
	require.NoError(t, err)
	require.True(t, enqueued, "x86 work must not suppress missing arm work")

	_, err = testDB.Pool.Exec(ctx, `
		UPDATE work_queue
		SET completed_at = NOW()
		WHERE channel = 'external_image_sbom' AND payload->>'digest' = $1
	`, digest)
	require.NoError(t, err)
	require.NoError(t, externalimage.SetSBOMStatusGenerating(ctx, digest, "x86_64"))

	enqueued, err = externalimage.EnqueueSBOMWork(ctx, payload, digest, "x86_64")
	require.NoError(t, err)
	require.False(t, enqueued, "generating work must be deduplicated after dispatch completes")
	enqueued, err = externalimage.EnqueueSBOMWork(ctx, payload, digest, "aarch64")
	require.NoError(t, err)
	require.True(t, enqueued, "mirrored legacy x86 generation must not suppress arm work")

	_, err = testDB.Pool.Exec(ctx, `
		UPDATE external_image_sbom_platform_status
		SET status_updated_at = NOW() - INTERVAL '32 minutes'
		WHERE digest = $1
	`, digest)
	require.NoError(t, err)
	_, err = testDB.Pool.Exec(ctx, `
		UPDATE external_image_sbom_status
		SET status_updated_at = NOW() - INTERVAL '32 minutes'
		WHERE digest = $1
	`, digest)
	require.NoError(t, err)

	enqueued, err = externalimage.EnqueueSBOMWork(ctx, payload, digest, "x86_64")
	require.NoError(t, err)
	require.True(t, enqueued, "a stale generating digest must allow recovery")

	var status string
	require.NoError(t, testDB.Pool.QueryRow(ctx, `
		SELECT status FROM external_image_sbom_platform_status WHERE digest = $1
	`, digest).Scan(&status))
	require.Equal(t, string(externalimage.SBOMStatusPending), status)

	_, err = testDB.Pool.Exec(ctx, `
		UPDATE work_queue
		SET completed_at = NOW()
		WHERE channel = 'external_image_sbom'
		  AND completed_at IS NULL
		  AND payload->>'digest' = $1
	`, digest)
	require.NoError(t, err)

	require.NoError(t, externalimage.SetSBOMStatusFailed(ctx, digest, "x86_64", "terminal test failure"))
	enqueued, err = externalimage.EnqueueSBOMWork(ctx, payload, digest, "x86_64")
	require.NoError(t, err)
	require.True(t, enqueued, "a terminally failed digest must allow a later retry")

	var completedRowsWithKey int
	require.NoError(t, testDB.Pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM work_queue
		WHERE channel = 'external_image_sbom'
		  AND completed_at IS NOT NULL
		  AND dedupe_key = $1
	`, digest+":x86_64").Scan(&completedRowsWithKey))
	assert.Zero(t, completedRowsWithKey, "enqueue must release keys retained by older workers")

	legacyDigest := "sha256:test-sbom-legacy-generating-1234567890123456789012345678"
	_, err = testDB.Pool.Exec(ctx, `
		INSERT INTO external_image_sbom_status
			(digest, status, created_at, updated_at, status_updated_at)
		VALUES ($1, 'generating', NOW(), NOW(), NOW())
	`, legacyDigest)
	require.NoError(t, err)
	legacyPayload := `{"digest":"` + legacyDigest + `","team_id":"team-1"}`
	enqueued, err = externalimage.EnqueueSBOMWork(ctx, legacyPayload, legacyDigest, "aarch64")
	require.NoError(t, err)
	require.False(t, enqueued, "genuine legacy digest-wide generation must remain deduplicated")

	legacyQueuedDigest := "sha256:test-sbom-legacy-queued-12345678901234567890123456789012"
	legacyQueuedPayload := `{"digest":"` + legacyQueuedDigest + `","team_id":"team-1"}`
	_, err = testDB.Pool.Exec(ctx, `
		INSERT INTO work_queue (id, channel, payload, dedupe_key, created_at, priority)
		VALUES ('legacy-sbom-work', 'external_image_sbom', $1, $2, NOW(), 0)
	`, legacyQueuedPayload, legacyQueuedDigest)
	require.NoError(t, err)
	_, err = testDB.Pool.Exec(ctx, `
		INSERT INTO external_image_sbom_status
			(digest, status, created_at, updated_at, status_updated_at)
		VALUES ($1, 'pending', NOW(), NOW(), NOW())
	`, legacyQueuedDigest)
	require.NoError(t, err)

	for _, arch := range []string{"x86_64", "aarch64"} {
		enqueued, err = externalimage.EnqueueSBOMWork(ctx, legacyQueuedPayload, legacyQueuedDigest, arch)
		require.NoError(t, err)
		require.False(t, enqueued, "legacy queued work must suppress normal platform enqueue")
	}
	legacyExpansionCtx := listener.WithMockResolveExternalImageArchitectures(ctx,
		func(context.Context, listenertypes.ExternalImageSbomPayload, *externalimagetypes.ExternalImage) ([]string, error) {
			return []string{"x86_64"}, nil
		})
	require.NoError(t, listener.HandleExternalImageSbom(legacyExpansionCtx, listenertypes.ExternalImageSbomPayload{
		Digest: legacyQueuedDigest,
		TeamID: "team-1",
	}))
	var expandedKeys []string
	require.NoError(t, testDB.Pool.QueryRow(ctx, `
		SELECT ARRAY_AGG(dedupe_key ORDER BY dedupe_key)
		FROM work_queue
		WHERE channel = 'external_image_sbom'
		  AND completed_at IS NULL
		  AND dedupe_key LIKE $1
	`, legacyQueuedDigest+":%").Scan(&expandedKeys))
	assert.Equal(t, []string{
		legacyQueuedDigest + ":x86_64",
	}, expandedKeys, "a new worker must expand the legacy parent into only the discovered platform jobs")

	staleDigest := "sha256:test-stale-platform-work-123456789012345678901234567890"
	require.NoError(t, externalimage.AddExternalImage(ctx, "docker.io", "library/amd64-only", "latest", staleDigest, "", ""))
	require.NoError(t, externalimage.InitializeSBOMStatusPending(ctx, staleDigest, "aarch64"))
	staleWorkCtx := listener.WithMockResolveExternalImageArchitectures(ctx,
		func(context.Context, listenertypes.ExternalImageSbomPayload, *externalimagetypes.ExternalImage) ([]string, error) {
			return []string{"x86_64"}, nil
		})
	require.NoError(t, listener.HandleExternalImageSbom(staleWorkCtx, listenertypes.ExternalImageSbomPayload{
		Digest: staleDigest,
		Arch:   "aarch64",
	}))

	var staleStatus string
	require.NoError(t, testDB.Pool.QueryRow(ctx, `
		SELECT status
		FROM external_image_sbom_platform_status
		WHERE digest = $1 AND arch = 'aarch64'
	`, staleDigest).Scan(&staleStatus))
	assert.Equal(t, "pending", staleStatus, "discarding stale work must not report a false SBOM success")

	var staleSBOMExists bool
	require.NoError(t, testDB.Pool.QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM external_image_sbom
			WHERE digest = $1 AND arch = 'aarch64'
		)
	`, staleDigest).Scan(&staleSBOMExists))
	assert.False(t, staleSBOMExists, "discarding stale work must not create an SBOM")
}

func TestMissingBuilderRecoveryEnqueuesWhileDispatchRowIsActive(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}
	t.Parallel()

	ctx := context.Background()

	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)
	require.NoError(t, testutil.ApplySchemaHero(ctx, testDB.ConnStr,
		filepath.Join(projectRoot, "db", "schema", "tables"), false))

	ctx, err = param.Init(param.InitSourceEnvironment, map[string]string{"DB_URI": testDB.ConnStr})
	require.NoError(t, err)
	require.NoError(t, persistence.InitPostgres(ctx))
	defer persistence.ClosePool(ctx)

	digest := "sha256:test-missing-builder-race-123456789012345678901234567890"
	teamID := "team-missing-builder"
	payload := `{"digest":"` + digest + `","team_id":"` + teamID + `"}`
	require.NoError(t, externalimage.InitializeSBOMStatusPending(ctx, digest, "x86_64"))
	require.NoError(t, externalimage.SetSBOMStatusGenerating(ctx, digest, "x86_64"))

	// Model the window after dispatch registered the asynchronous download but
	// before the listener persisted completion of the original queue row.
	_, err = testDB.Pool.Exec(ctx, `
		INSERT INTO work_queue
			(id, channel, payload, dedupe_key, created_at, processing_started_at, priority)
		VALUES
			('active-sbom-dispatch', 'external_image_sbom', $1, $2, NOW(), NOW(), 0)
	`, payload, digest)
	require.NoError(t, err)

	const missingBuilderID = "missing-builder"
	cache := sbom.NewSbomDownloadCapacityCache()
	cache.AddDownload(missingBuilderID, sbom.SbomDownloadDirInfo{
		TeamID:    teamID,
		Digest:    digest,
		Registry:  "registry.example.com",
		ImageName: "private/image",
		WorkDir:   "/tmp/missing-builder-sbom",
		CreatedAt: time.Now().UTC(),
	})

	checkerDone := make(chan error, 1)
	checkerCtx, cancelChecker := context.WithCancel(ctx)
	defer cancelChecker()
	go func() {
		checkerDone <- listener.StartExternalImageSbomDownloadStatusChecker(checkerCtx, cache)
	}()

	require.Eventually(t, func() bool {
		var replacements int
		err := testDB.Pool.QueryRow(ctx, `
			SELECT COUNT(*)
			FROM work_queue
			WHERE channel = 'external_image_sbom'
			  AND payload->>'digest' = $1
			  AND id != 'active-sbom-dispatch'
			  AND completed_at IS NULL
			  AND processing_started_at IS NULL
		`, digest).Scan(&replacements)
		return err == nil && replacements == 1
	}, 5*time.Second, 25*time.Millisecond, "builder-loss recovery must persist a replacement while the dispatch row is still active")

	var recoveredRegistry, recoveredImageName string
	require.NoError(t, testDB.Pool.QueryRow(ctx, `
		SELECT payload->>'registry', payload->>'image_name'
		FROM work_queue
		WHERE channel = 'external_image_sbom'
		  AND payload->>'digest' = $1
		  AND id != 'active-sbom-dispatch'
	`, digest).Scan(&recoveredRegistry, &recoveredImageName))
	assert.Equal(t, "registry.example.com", recoveredRegistry)
	assert.Equal(t, "private/image", recoveredImageName)

	_, err = testDB.Pool.Exec(ctx, `
		UPDATE work_queue
		SET completed_at = NOW(), dedupe_key = NULL
		WHERE id = 'active-sbom-dispatch'
	`)
	require.NoError(t, err)

	var pendingReplacements int
	require.NoError(t, testDB.Pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM work_queue
		WHERE channel = 'external_image_sbom'
		  AND payload->>'digest' = $1
		  AND completed_at IS NULL
	`, digest).Scan(&pendingReplacements))
	assert.Equal(t, 1, pendingReplacements)
	assert.Empty(t, cache.GetDownloadsForBuilder(missingBuilderID),
		"recovery record should be released after replacement work is queued")

	cancelChecker()
	select {
	case err := <-checkerDone:
		require.NoError(t, err)
	case <-time.After(sbom.SbomDownloadPollerInterval + time.Second):
		t.Fatal("SBOM status checker did not stop after cancellation")
	}
}

func TestMissingBuilderRecoveryDropsUnavailableCredential(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}

	ctx := context.Background()
	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)
	require.NoError(t, testutil.ApplySchemaHero(ctx, testDB.ConnStr,
		filepath.Join(projectRoot, "db", "schema", "tables"), false))

	ctx, err = param.Init(param.InitSourceEnvironment, map[string]string{"DB_URI": testDB.ConnStr})
	require.NoError(t, err)
	require.NoError(t, persistence.InitPostgres(ctx))
	defer persistence.ClosePool(ctx)

	digest := "sha256:test-missing-recovery-credential-123456789012345678901234"
	require.NoError(t, externalimage.InitializeSBOMStatusPending(ctx, digest, "x86_64"))
	require.NoError(t, externalimage.SetSBOMStatusGenerating(ctx, digest, "x86_64"))

	const missingBuilderID = "missing-builder-with-expired-credential"
	cache := sbom.NewSbomDownloadCapacityCache()
	cache.AddDownload(missingBuilderID, sbom.SbomDownloadDirInfo{
		TeamID:       "team-missing-credential",
		CredentialID: "expired-or-deleted-credential",
		Digest:       digest,
		Arch:         "x86_64",
		WorkDir:      "/tmp/missing-builder-sbom",
		CreatedAt:    time.Now().UTC(),
	})

	checkerDone := make(chan error, 1)
	checkerCtx, cancelChecker := context.WithCancel(ctx)
	defer cancelChecker()
	go func() {
		checkerDone <- listener.StartExternalImageSbomDownloadStatusChecker(checkerCtx, cache)
	}()

	require.Eventually(t, func() bool {
		return len(cache.GetDownloadsForBuilder(missingBuilderID)) == 0
	}, 5*time.Second, 25*time.Millisecond, "unrecoverable credential must release the stale recovery record")

	var replacements int
	require.NoError(t, testDB.Pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM work_queue
		WHERE channel = 'external_image_sbom'
		  AND payload->>'digest' = $1
	`, digest).Scan(&replacements))
	assert.Zero(t, replacements, "expired credentials must not enqueue unauthenticated replacement work")

	statuses := getSBOMStatuses(t, ctx, digest)
	require.Len(t, statuses, 1)
	assert.Equal(t, "failed", statuses[0].Status)

	cancelChecker()
	select {
	case err := <-checkerDone:
		require.NoError(t, err)
	case <-time.After(sbom.SbomDownloadPollerInterval + time.Second):
		t.Fatal("SBOM status checker did not stop after cancellation")
	}
}

func TestMigrateScanStatusColumn(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}

	ctx := context.Background()
	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)
	err = testutil.ApplySchemaHero(ctx, testDB.ConnStr, filepath.Join(projectRoot, "db", "schema", "tables"), false)
	require.NoError(t, err)

	ctx, err = param.Init(param.InitSourceEnvironment, map[string]string{"DB_URI": testDB.ConnStr})
	require.NoError(t, err)
	require.NoError(t, persistence.InitPostgres(ctx))
	defer persistence.ClosePool(ctx)

	conn := persistence.MustGetPooledPostgresSession(ctx)
	defer conn.Release()

	_, err = conn.Exec(ctx, `
		INSERT INTO external_image_scan
		  (digest, arch, parsed_results, created_at, status, scan_status_message, scan_status_updated_at)
		VALUES
		  ('legacy-success', 'x86_64', '{"total":1}', NOW(), 'queued', NULL, NULL),
		  ('legacy-failure', 'x86_64', '', NOW(), 'queued', 'scan failed', NULL),
		  ('modern-rescan', 'x86_64', '{"total":1}', NOW(), 'queued', NULL, NOW()),
		  ('false-success', 'x86_64', '', NOW(), 'succeeded', 'scan failed', NOW())
	`)
	require.NoError(t, err)

	require.NoError(t, externalimage.MigrateScanStatusColumn(ctx))

	rows, err := conn.Query(ctx, `
		SELECT digest, status
		FROM external_image_scan
		WHERE digest = ANY($1::text[])
	`, []string{"legacy-success", "legacy-failure", "modern-rescan", "false-success"})
	require.NoError(t, err)
	defer rows.Close()

	statuses := map[string]string{}
	for rows.Next() {
		var digest, status string
		require.NoError(t, rows.Scan(&digest, &status))
		statuses[digest] = status
	}
	require.NoError(t, rows.Err())

	assert.Equal(t, "succeeded", statuses["legacy-success"])
	assert.Equal(t, "failed", statuses["legacy-failure"])
	assert.Equal(t, "queued", statuses["modern-rescan"])
	assert.Equal(t, "failed", statuses["false-success"])
}

// TestExternalImageScanFailure tests the failure state transition
func TestExternalImageScanFailure(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}
	t.Parallel()

	ctx := context.Background()

	// Setup test database
	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	// Apply schema
	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)

	schemaDir := filepath.Join(projectRoot, "db", "schema", "tables")
	err = testutil.ApplySchemaHero(ctx, testDB.ConnStr, schemaDir, false)
	require.NoError(t, err)

	// Initialize context with database + MinIO object storage
	ctx, minioStorage := setupMinIOOverrides(ctx, t, testDB.ConnStr)
	defer testutil.TeardownMinIO(ctx, t, minioStorage)

	err = persistence.InitPostgres(ctx)
	require.NoError(t, err)
	defer persistence.ClosePool(ctx)

	testDigest := "sha256:test-failure-digest-12345678901234567890123456789012"

	// Mock SBOM fetch
	mockFetchSBOM := func(ctx context.Context, registry string, imageName string, digest string) ([]sbom.SBOMResult, error) {
		return []sbom.SBOMResult{
			{
				Architecture:   "linux/amd64",
				SBOM:           `{"artifacts":[]}`,
				Source:         "syft",
				ImageSizeBytes: 1024000,
				ImageDigest:    "sha256:mockdigest",
			},
		}, nil
	}

	// Mock scan to return error
	mockScanExternalImage := func(ctx context.Context, digest string) (map[string]string, error) {
		return nil, assert.AnError
	}

	t.Run("Scan fails during execution", func(t *testing.T) {
		// Add image and initialize SBOM status
		err := externalimage.AddExternalImage(ctx, "docker.io", "library/nginx", "latest", testDigest, "", "")
		require.NoError(t, err)

		err = externalimage.InitializeSBOMStatusPending(ctx, testDigest, "x86_64")
		require.NoError(t, err)

		// Process SBOM handler
		payload := listenertypes.ExternalImageSbomPayload{
			Digest: testDigest,
			Arch:   "x86_64",
		}

		ctx = setupMocks(ctx, mockFetchSBOM, mockScanExternalImage)

		err = listener.HandleExternalImageSbom(ctx, payload)
		require.NoError(t, err)

		// Verify SBOM succeeded and scan is queued
		sbomStatuses := getSBOMStatuses(t, ctx, testDigest)
		require.Len(t, sbomStatuses, 1)
		assert.Equal(t, "succeeded", sbomStatuses[0].Status)

		scanStatuses := getScanStatuses(t, ctx, testDigest)
		require.Len(t, scanStatuses, 1)
		assert.Equal(t, "queued", scanStatuses[0].Status)

		// Run scan (will fail)
		err = listener.RunScanForDigest(ctx, testDigest)
		require.NoError(t, err) // Handler swallows scan errors

		// Verify scan failure state
		scanStatuses = getScanStatuses(t, ctx, testDigest)
		require.Len(t, scanStatuses, 1)

		scanStatus := scanStatuses[0]
		assert.Equal(t, "failed", scanStatus.Status)
		assert.NotNil(t, scanStatus.ScanStatusMessage)
		assert.Nil(t, scanStatus.ParsedResults, "A failed scan without prior results should store NULL counts")
		assert.Nil(t, scanStatus.ScanCompletedAt, "A first-attempt failure has no successful completion time")

		// Verify SBOM status remains succeeded
		sbomStatuses = getSBOMStatuses(t, ctx, testDigest)
		require.Len(t, sbomStatuses, 1)
		assert.Equal(t, "succeeded", sbomStatuses[0].Status)
	})
}

// TestExternalImagePartialArchitectureFailure verifies that a refresh can
// publish one architecture while retaining the previous usable result and
// freshness for an architecture that failed.
func TestExternalImagePartialArchitectureFailure(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}
	t.Parallel()

	ctx := context.Background()
	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)
	require.NoError(t, testutil.ApplySchemaHero(ctx, testDB.ConnStr,
		filepath.Join(projectRoot, "db", "schema", "tables"), false))

	ctx, minioStorage := setupMinIOOverrides(ctx, t, testDB.ConnStr)
	defer testutil.TeardownMinIO(ctx, t, minioStorage)
	require.NoError(t, persistence.InitPostgres(ctx))
	defer persistence.ClosePool(ctx)

	digest := "sha256:test-partial-refresh-12345678901234567890123456789012"
	require.NoError(t, externalimage.AddExternalImage(ctx, "docker.io", "library/multiarch", "latest", digest, "", ""))
	for _, arch := range []string{"x86_64", "aarch64"} {
		require.NoError(t, externalimage.InitializeSBOMStatusPending(ctx, digest, arch))
	}

	mockFetchSBOM := func(context.Context, string, string, string) ([]sbom.SBOMResult, error) {
		return []sbom.SBOMResult{
			{Architecture: "linux/amd64", SBOM: `{"artifacts":[]}`, Source: "syft", ImageDigest: digest},
			{Architecture: "linux/arm64", SBOM: `{"artifacts":[]}`, Source: "syft", ImageDigest: digest},
		}, nil
	}
	allSuccessful := func(context.Context, string) (map[string]string, error) {
		return map[string]string{
			"x86_64":  `{"matches":[],"descriptor":{"name":"grype","version":"0.95.0"}}`,
			"aarch64": `{"matches":[],"descriptor":{"name":"grype","version":"0.95.0"}}`,
		}, nil
	}

	ctx = setupMocks(ctx, mockFetchSBOM, allSuccessful)
	for _, arch := range []string{"x86_64", "aarch64"} {
		require.NoError(t, listener.HandleExternalImageSbom(ctx, listenertypes.ExternalImageSbomPayload{Digest: digest, Arch: arch}))
	}
	require.NoError(t, listener.RunScanForDigest(ctx, digest))

	initialRows := getScanStatuses(t, ctx, digest)
	require.Len(t, initialRows, 2)
	initialByArch := map[string]scanStatusRow{}
	for _, row := range initialRows {
		initialByArch[row.Arch] = row
		require.Equal(t, "succeeded", row.Status)
		require.NotNil(t, row.ScanCompletedAt)
		require.NotNil(t, row.ParsedResults)
	}
	initialFreshness := getSBOMLastSecurityScannedAt(t, ctx, digest)
	require.NotNil(t, initialFreshness["x86_64"])
	require.NotNil(t, initialFreshness["aarch64"])

	partialSuccess := func(context.Context, string) (map[string]string, error) {
		return map[string]string{
			"x86_64": `{"matches":[],"descriptor":{"name":"grype","version":"0.96.0"}}`,
		}, nil
	}
	ctx = listener.WithMockScanExternalImage(ctx, partialSuccess)
	require.NoError(t, listener.RunScanForDigest(ctx, digest))

	refreshedRows := getScanStatuses(t, ctx, digest)
	require.Len(t, refreshedRows, 2)
	refreshedByArch := map[string]scanStatusRow{}
	for _, row := range refreshedRows {
		refreshedByArch[row.Arch] = row
	}

	failedArch := refreshedByArch["aarch64"]
	assert.Equal(t, "failed", failedArch.Status)
	require.NotNil(t, failedArch.ScanStatusMessage)
	require.NotNil(t, failedArch.ScanCompletedAt)
	assert.Equal(t, *initialByArch["aarch64"].ScanCompletedAt, *failedArch.ScanCompletedAt)
	require.NotNil(t, failedArch.ParsedResults)
	assert.Equal(t, *initialByArch["aarch64"].ParsedResults, *failedArch.ParsedResults)

	successfulArch := refreshedByArch["x86_64"]
	assert.Equal(t, "succeeded", successfulArch.Status)
	require.NotNil(t, successfulArch.ScanCompletedAt)
	assert.True(t, successfulArch.ScanCompletedAt.After(*initialByArch["x86_64"].ScanCompletedAt))

	refreshedFreshness := getSBOMLastSecurityScannedAt(t, ctx, digest)
	require.NotNil(t, refreshedFreshness["aarch64"])
	assert.Equal(t, *initialFreshness["aarch64"], *refreshedFreshness["aarch64"])
	require.NotNil(t, refreshedFreshness["x86_64"])
	assert.True(t, refreshedFreshness["x86_64"].After(*initialFreshness["x86_64"]))
}

// TestExternalImageSBOMStatusTransitions tests SBOM status transitions independently
func TestExternalImageSBOMStatusTransitions(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}
	t.Parallel()

	ctx := context.Background()

	// Setup test database
	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	// Apply schema
	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)

	schemaDir := filepath.Join(projectRoot, "db", "schema", "tables")
	err = testutil.ApplySchemaHero(ctx, testDB.ConnStr, schemaDir, false)
	require.NoError(t, err)

	// Apply seed data
	seedDataDir := filepath.Join(projectRoot, "integration", "worker", "external_image", "testdata", "seed-data")
	err = testutil.ApplySchemaHero(ctx, testDB.ConnStr, seedDataDir, true)
	require.NoError(t, err)

	// Initialize context with database + MinIO object storage
	ctx, minioStorage := setupMinIOOverrides(ctx, t, testDB.ConnStr)
	defer testutil.TeardownMinIO(ctx, t, minioStorage)

	err = persistence.InitPostgres(ctx)
	require.NoError(t, err)
	defer persistence.ClosePool(ctx)

	testDigest := "sha256:test-sbom-status-digest-12345678901234567890123456789012"

	t.Run("SBOM status progression from pending to succeeded", func(t *testing.T) {
		// Add image
		err := externalimage.AddExternalImage(ctx, "docker.io", "library/nginx", "sbom-test", testDigest, "", "")
		require.NoError(t, err)

		// Step 1: Initialize to pending
		err = externalimage.InitializeSBOMStatusPending(ctx, testDigest, "x86_64")
		require.NoError(t, err)

		// Verify pending status
		sbomStatuses := getSBOMStatuses(t, ctx, testDigest)
		require.Len(t, sbomStatuses, 1, "Should create single SBOM status")
		assert.Equal(t, "pending", sbomStatuses[0].Status)
		assert.Nil(t, sbomStatuses[0].StatusMessage)

		// Step 2: Set to generating
		err = externalimage.SetSBOMStatusGenerating(ctx, testDigest, "x86_64")
		require.NoError(t, err)

		// Verify generating status
		sbomStatuses = getSBOMStatuses(t, ctx, testDigest)
		require.Len(t, sbomStatuses, 1)
		assert.Equal(t, "generating", sbomStatuses[0].Status)
		assert.Nil(t, sbomStatuses[0].StatusMessage)
		assert.NotNil(t, sbomStatuses[0].StatusUpdatedAt)

		// Step 3: Set to succeeded
		err = externalimage.SetSBOMStatusSucceeded(ctx, testDigest, "x86_64")
		require.NoError(t, err)

		// Verify succeeded status
		sbomStatuses = getSBOMStatuses(t, ctx, testDigest)
		require.Len(t, sbomStatuses, 1)
		assert.Equal(t, "succeeded", sbomStatuses[0].Status)
		assert.Nil(t, sbomStatuses[0].StatusMessage)
	})

	t.Run("SBOM status failure path", func(t *testing.T) {
		failureDigest := "sha256:test-sbom-failure-digest-12345678901234567890123456789012"

		// Add image and initialize
		err := externalimage.AddExternalImage(ctx, "docker.io", "library/nginx", "sbom-fail-test", failureDigest, "", "")
		require.NoError(t, err)

		err = externalimage.InitializeSBOMStatusPending(ctx, failureDigest, "x86_64")
		require.NoError(t, err)

		err = externalimage.SetSBOMStatusGenerating(ctx, failureDigest, "x86_64")
		require.NoError(t, err)

		// Set to failed with error message
		errorMsg := "failed to download SBOM from registry: 404 not found"
		err = externalimage.SetSBOMStatusFailed(ctx, failureDigest, "x86_64", errorMsg)
		require.NoError(t, err)

		// Verify failure status
		sbomStatuses := getSBOMStatuses(t, ctx, failureDigest)
		require.Len(t, sbomStatuses, 1, "Should have single SBOM status row")

		status := sbomStatuses[0]
		assert.Equal(t, "failed", status.Status)
		assert.NotNil(t, status.StatusMessage)
		assert.Equal(t, errorMsg, *status.StatusMessage)
	})

	t.Run("platform failure and retry preserve successful sibling", func(t *testing.T) {
		digest := "sha256:test-sbom-platform-independent-1234567890123456789012345678"
		require.NoError(t, externalimage.InitializeSBOMStatusPending(ctx, digest, "x86_64"))
		require.NoError(t, externalimage.InitializeSBOMStatusPending(ctx, digest, "aarch64"))
		require.NoError(t, externalimage.SetSBOMStatusGenerating(ctx, digest, "x86_64"))
		require.NoError(t, externalimage.SetSBOMStatusGenerating(ctx, digest, "aarch64"))
		require.NoError(t, externalimage.SetSBOMStatusSucceeded(ctx, digest, "x86_64"))
		require.NoError(t, externalimage.SetSBOMStatusFailed(ctx, digest, "aarch64", "arm download failed"))

		statuses := getSBOMStatuses(t, ctx, digest)
		require.Len(t, statuses, 2)
		assert.Equal(t, "failed", statuses[0].Status)
		assert.Equal(t, "succeeded", statuses[1].Status)
		x86UpdatedAt := statuses[1].StatusUpdatedAt

		require.NoError(t, externalimage.SetSBOMStatusPending(ctx, digest, "aarch64", "retrying"))
		statuses = getSBOMStatuses(t, ctx, digest)
		require.Len(t, statuses, 2)
		assert.Equal(t, "pending", statuses[0].Status)
		assert.Equal(t, "succeeded", statuses[1].Status)
		assert.Equal(t, x86UpdatedAt, statuses[1].StatusUpdatedAt)
	})

	t.Run("legacy stored SBOM is adopted without inventing sibling success", func(t *testing.T) {
		digest := "sha256:test-sbom-platform-adoption-12345678901234567890123456789"
		conn := persistence.MustGetPooledPostgresSession(ctx)
		_, err := conn.Exec(ctx, `
			INSERT INTO external_image_sbom_status
				(digest, status, created_at, updated_at, status_updated_at)
			VALUES ($1, 'succeeded', now(), now(), now())
		`, digest)
		require.NoError(t, err)
		_, err = conn.Exec(ctx, `
			INSERT INTO external_image_sbom
				(digest, arch, source, created_at, is_in_object_store)
			VALUES ($1, 'x86_64', 'syft', now(), true)
		`, digest)
		conn.Release()
		require.NoError(t, err)

		payload := `{"digest":"` + digest + `","team_id":"team-1"}`
		enqueued, err := externalimage.EnqueueSBOMWork(ctx, payload, digest, "x86_64")
		require.NoError(t, err)
		require.False(t, enqueued, "a stored legacy SBOM must be adopted instead of regenerated")

		statuses := getSBOMStatuses(t, ctx, digest)
		require.Len(t, statuses, 1)
		assert.Equal(t, "x86_64", statuses[0].Arch)
		assert.Equal(t, "succeeded", statuses[0].Status)

		require.NoError(t, externalimage.SetSBOMStatusFailed(ctx, digest, "x86_64", "late failure from stale attempt"))
		statuses = getSBOMStatuses(t, ctx, digest)
		require.Len(t, statuses, 1)
		assert.Equal(t, "succeeded", statuses[0].Status)
	})
}

// TestExternalImageMultiArchWorkflow tests handling multiple architectures
func TestExternalImageMultiArchWorkflow(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}
	t.Parallel()

	ctx := context.Background()

	// Setup test database
	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	// Apply schema
	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)

	schemaDir := filepath.Join(projectRoot, "db", "schema", "tables")
	err = testutil.ApplySchemaHero(ctx, testDB.ConnStr, schemaDir, false)
	require.NoError(t, err)

	// Apply seed data
	seedDataDir := filepath.Join(projectRoot, "integration", "worker", "external_image", "testdata", "seed-data")
	err = testutil.ApplySchemaHero(ctx, testDB.ConnStr, seedDataDir, true)
	require.NoError(t, err)

	// Initialize context with database + MinIO object storage
	ctx, minioStorage := setupMinIOOverrides(ctx, t, testDB.ConnStr)
	defer testutil.TeardownMinIO(ctx, t, minioStorage)

	err = persistence.InitPostgres(ctx)
	require.NoError(t, err)
	defer persistence.ClosePool(ctx)

	testDigest := "sha256:test-multiarch-digest-12345678901234567890123456789012"

	// Mock SBOM fetch to return both architectures
	mockFetchSBOM := func(ctx context.Context, registry string, imageName string, digest string) ([]sbom.SBOMResult, error) {
		return []sbom.SBOMResult{
			{
				Architecture:   "linux/amd64",
				SBOM:           `{"artifacts":[]}`,
				Source:         "syft",
				ImageSizeBytes: 1024000,
				ImageDigest:    "sha256:mockdigest-amd64",
			},
			{
				Architecture:   "linux/arm64",
				SBOM:           `{"artifacts":[]}`,
				Source:         "syft",
				ImageSizeBytes: 2048000,
				ImageDigest:    "sha256:mockdigest-arm64",
			},
		}, nil
	}

	// Mock scan to return success for both architectures
	mockScanExternalImage := func(ctx context.Context, digest string) (map[string]string, error) {
		return map[string]string{
			"x86_64":  `{"matches":[],"descriptor":{"name":"grype","version":"0.95.0"}}`,
			"aarch64": `{"matches":[],"descriptor":{"name":"grype","version":"0.95.0"}}`,
		}, nil
	}

	t.Run("Multi-architecture image workflow", func(t *testing.T) {
		// Add image and initialize SBOM status
		err := externalimage.AddExternalImage(ctx, "docker.io", "library/nginx", "latest", testDigest, "", "")
		require.NoError(t, err)

		for _, arch := range []string{"x86_64", "aarch64"} {
			err = externalimage.InitializeSBOMStatusPending(ctx, testDigest, arch)
			require.NoError(t, err)
		}

		// Verify initial pending SBOM status
		sbomStatuses := getSBOMStatuses(t, ctx, testDigest)
		require.Len(t, sbomStatuses, 2)
		for _, status := range sbomStatuses {
			assert.Equal(t, "pending", status.Status)
		}

		// Process SBOM handler
		ctx = setupMocks(ctx, mockFetchSBOM, mockScanExternalImage)

		for _, arch := range []string{"x86_64", "aarch64"} {
			err = listener.HandleExternalImageSbom(ctx, listenertypes.ExternalImageSbomPayload{
				Digest: testDigest,
				Arch:   arch,
			})
			require.NoError(t, err)
		}

		// Verify SBOM status is succeeded
		sbomStatuses = getSBOMStatuses(t, ctx, testDigest)
		require.Len(t, sbomStatuses, 2, "Should have one SBOM status per architecture")
		for _, status := range sbomStatuses {
			assert.Equal(t, "succeeded", status.Status)
		}

		// Verify both architectures have queued scan status
		scanStatuses := getScanStatuses(t, ctx, testDigest)
		require.Len(t, scanStatuses, 2, "Should have scan status for both architectures")
		for _, status := range scanStatuses {
			assert.Equal(t, "queued", status.Status)
		}

		// Run scan
		err = listener.RunScanForDigest(ctx, testDigest)
		require.NoError(t, err)

		// Verify both scans succeeded
		scanStatuses = getScanStatuses(t, ctx, testDigest)
		require.Len(t, scanStatuses, 2)
		for _, status := range scanStatuses {
			assert.Equal(t, "succeeded", status.Status)
			assert.NotNil(t, status.ScanCompletedAt)
		}

		// Verify SBOM status remains succeeded
		sbomStatuses = getSBOMStatuses(t, ctx, testDigest)
		require.Len(t, sbomStatuses, 2)
		for _, status := range sbomStatuses {
			assert.Equal(t, "succeeded", status.Status)
		}
	})
}

// TestExternalImageScanBlobUpload verifies that scan results are uploaded
// to object storage (MinIO) as gzip-compressed blobs when
// R2_IMAGE_SCANS_BUCKET_NAME is configured.
func TestExternalImageScanBlobUpload(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}
	t.Parallel()

	ctx := context.Background()

	// Setup test database
	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)

	schemaDir := filepath.Join(projectRoot, "db", "schema", "tables")
	err = testutil.ApplySchemaHero(ctx, testDB.ConnStr, schemaDir, false)
	require.NoError(t, err)

	seedDataDir := filepath.Join(projectRoot, "integration", "worker", "external_image", "testdata", "seed-data")
	err = testutil.ApplySchemaHero(ctx, testDB.ConnStr, seedDataDir, true)
	require.NoError(t, err)

	// Initialize context with database + MinIO object storage
	ctx, minioStorage := setupMinIOOverrides(ctx, t, testDB.ConnStr)
	defer testutil.TeardownMinIO(ctx, t, minioStorage)

	err = persistence.InitPostgres(ctx)
	require.NoError(t, err)
	defer persistence.ClosePool(ctx)

	testDigest := "sha256:test-blob-upload-digest-12345678901234567890123456"

	mockFetchSBOM := func(ctx context.Context, registry string, imageName string, digest string) ([]sbom.SBOMResult, error) {
		return []sbom.SBOMResult{
			{
				Architecture:   "linux/amd64",
				SBOM:           `{"artifacts":[],"source":{"type":"image","target":{"imageIndex":0}}}`,
				Source:         "syft",
				ImageSizeBytes: 1024000,
				ImageDigest:    "sha256:mockdigest-x86-64",
			},
		}, nil
	}

	rawScanResult := `{"matches":[],"descriptor":{"name":"grype","version":"0.95.0"}}`
	mockScanExternalImage := func(ctx context.Context, digest string) (map[string]string, error) {
		return map[string]string{
			"x86_64": rawScanResult,
		}, nil
	}

	t.Run("Scan results uploaded to object storage as gzip blobs", func(t *testing.T) {
		// Add image and process SBOM
		err := externalimage.AddExternalImage(ctx, "docker.io", "library/nginx", "latest", testDigest, "", "")
		require.NoError(t, err)

		err = externalimage.InitializeSBOMStatusPending(ctx, testDigest, "x86_64")
		require.NoError(t, err)

		payload := listenertypes.ExternalImageSbomPayload{Digest: testDigest, Arch: "x86_64"}
		ctx = setupMocks(ctx, mockFetchSBOM, mockScanExternalImage)

		err = listener.HandleExternalImageSbom(ctx, payload)
		require.NoError(t, err)

		// Run scan (uses mock scan function)
		err = listener.RunScanForDigest(ctx, testDigest)
		require.NoError(t, err)

		// Verify scan succeeded in DB
		scanStatuses := getScanStatuses(t, ctx, testDigest)
		require.Len(t, scanStatuses, 1)
		assert.Equal(t, "succeeded", scanStatuses[0].Status)

		conn := persistence.MustGetPooledPostgresSession(ctx)
		defer conn.Release()
		var selectedGeneration, rawResultKey, parsedDetailsKey string
		require.NoError(t, conn.QueryRow(ctx, `
			SELECT scan.selected_scan_generation_id,
			       generation.raw_object_key,
			       generation.details_object_key
			FROM external_image_scan scan
			JOIN external_image_scan_generation generation
			  ON generation.generation_id = scan.selected_scan_generation_id
			 AND generation.digest = scan.digest
			 AND generation.arch = scan.arch
			WHERE scan.digest = $1 AND scan.arch = 'x86_64'
		`, testDigest).Scan(&selectedGeneration, &rawResultKey, &parsedDetailsKey))
		assert.NotEmpty(t, selectedGeneration)

		// Verify generation-specific raw_result.json.gz exists in object storage
		getOutput, err := minioStorage.S3Client.GetObject(ctx, &s3.GetObjectInput{
			Bucket: aws.String("image-scans"),
			Key:    aws.String(rawResultKey),
		})
		require.NoError(t, err, "raw_result.json.gz should exist in object storage")
		defer getOutput.Body.Close()

		bodyBytes, err := io.ReadAll(getOutput.Body)
		require.NoError(t, err)

		// Verify the object is gzip-compressed and contains the original scan result
		gzReader, err := gzip.NewReader(bytes.NewReader(bodyBytes))
		require.NoError(t, err, "object should be valid gzip data")
		defer gzReader.Close()

		decompressed, err := io.ReadAll(gzReader)
		require.NoError(t, err)

		assert.Equal(t, rawScanResult, string(decompressed),
			"decompressed raw_result should match the original scan result")

		// Verify generation-specific parsed_results_details.json.gz exists in object storage
		getOutput2, err := minioStorage.S3Client.GetObject(ctx, &s3.GetObjectInput{
			Bucket: aws.String("image-scans"),
			Key:    aws.String(parsedDetailsKey),
		})
		require.NoError(t, err, "parsed_results_details.json.gz should exist in object storage")
		defer getOutput2.Body.Close()

		bodyBytes2, err := io.ReadAll(getOutput2.Body)
		require.NoError(t, err)

		gzReader2, err := gzip.NewReader(bytes.NewReader(bodyBytes2))
		require.NoError(t, err, "parsed_results_details should be valid gzip data")
		defer gzReader2.Close()

		decompressed2, err := io.ReadAll(gzReader2)
		require.NoError(t, err)
		assert.NotEmpty(t, string(decompressed2), "parsed_results_details should not be empty")
	})
}

func TestExternalImageScanGenerationPublication(t *testing.T) {
	if testing.Short() {
		t.Skip("Skipping integration test in short mode")
	}
	t.Parallel()

	ctx := context.Background()
	testDB := testutil.SetupTestDatabase(ctx, t)
	defer testutil.TeardownTestDatabase(ctx, t, testDB)

	projectRoot, err := testutil.FindProjectRoot()
	require.NoError(t, err)
	require.NoError(t, testutil.ApplySchemaHero(ctx, testDB.ConnStr, filepath.Join(projectRoot, "db", "schema", "tables"), false))

	ctx, minioStorage := setupMinIOOverrides(ctx, t, testDB.ConnStr)
	defer testutil.TeardownMinIO(ctx, t, minioStorage)
	require.NoError(t, persistence.InitPostgres(ctx))
	defer persistence.ClosePool(ctx)

	const arch = "x86_64"
	digest := "sha256:generation-publication-123456789012345678901234567890"
	conn := persistence.MustGetPooledPostgresSession(ctx)
	_, err = conn.Exec(ctx, `
		INSERT INTO external_image_sbom (digest, arch, source, created_at, is_in_object_store)
		VALUES ($1, $2, 'syft', NOW(), false)
	`, digest, arch)
	conn.Release()
	require.NoError(t, err)

	type selectedResult struct {
		generationID string
		counts       string
		raw          string
		details      string
		available    bool
	}
	fetchObject := func(key string) string {
		output, err := minioStorage.S3Client.GetObject(ctx, &s3.GetObjectInput{
			Bucket: aws.String("image-scans"),
			Key:    aws.String(key),
		})
		require.NoError(t, err)
		defer output.Body.Close()
		compressed, err := io.ReadAll(output.Body)
		require.NoError(t, err)
		reader, err := gzip.NewReader(bytes.NewReader(compressed))
		require.NoError(t, err)
		defer reader.Close()
		payload, err := io.ReadAll(reader)
		require.NoError(t, err)
		return string(payload)
	}
	readSelected := func(targetDigest string) selectedResult {
		conn := persistence.MustGetPooledPostgresSession(ctx)
		defer conn.Release()
		var result selectedResult
		var generationID, counts, rawKey, detailsKey *string
		require.NoError(t, conn.QueryRow(ctx, `
			SELECT scan.selected_scan_generation_id, scan.parsed_results,
			       scan.is_in_object_store,
			       generation.raw_object_key, generation.details_object_key
			FROM external_image_scan scan
			LEFT JOIN external_image_scan_generation generation
			  ON generation.generation_id = scan.selected_scan_generation_id
			 AND generation.digest = scan.digest
			 AND generation.arch = scan.arch
			WHERE scan.digest = $1 AND scan.arch = $2
		`, targetDigest, arch).Scan(&generationID, &counts, &result.available, &rawKey, &detailsKey))
		if generationID != nil {
			result.generationID = *generationID
		}
		if counts != nil {
			result.counts = *counts
		}
		if rawKey != nil {
			result.raw = fetchObject(*rawKey)
		}
		if detailsKey != nil {
			result.details = fetchObject(*detailsKey)
		}
		return result
	}
	publish := func(callCtx context.Context, targetDigest, generationID, marker string, count int) error {
		matches := make([]map[string]any, count)
		for i := range matches {
			matches[i] = map[string]any{"id": fmt.Sprintf("%s-%d", marker, i)}
		}
		rawJSON, err := json.Marshal(map[string]any{"marker": marker, "matches": matches})
		if err != nil {
			return err
		}
		return externalimage.SetExternalImageScanStatus(callCtx, externalimage.SetExternalImageScanStatusParams{
			Digest:               targetDigest,
			Arch:                 arch,
			ScanGenerationID:     generationID,
			Status:               externalimage.ScanStatusSucceeded,
			ParsedResults:        fmt.Sprintf(`{"total":%d}`, count),
			ParsedResultsDetails: fmt.Sprintf(`{"marker":%q,"counts":{"total":%d}}`, marker, count),
			RawResult:            string(rawJSON),
		})
	}
	assertGenerationConsistent := func(result selectedResult, marker string, count int) {
		var compact struct {
			Total int `json:"total"`
		}
		var raw struct {
			Marker  string           `json:"marker"`
			Matches []map[string]any `json:"matches"`
		}
		var details struct {
			Marker string `json:"marker"`
			Counts struct {
				Total int `json:"total"`
			} `json:"counts"`
		}
		require.NoError(t, json.Unmarshal([]byte(result.counts), &compact))
		require.NoError(t, json.Unmarshal([]byte(result.raw), &raw))
		require.NoError(t, json.Unmarshal([]byte(result.details), &details))
		assert.Equal(t, marker, raw.Marker)
		assert.Equal(t, marker, details.Marker)
		assert.Equal(t, count, len(raw.Matches), "raw-derived count must match the selected generation")
		assert.Equal(t, count, details.Counts.Total, "detailed count must match the selected generation")
		assert.Equal(t, count, compact.Total, "PostgreSQL count must match the selected generation")
	}

	require.NoError(t, externalimage.SetScanStatusRunning(ctx, digest, arch, "generation-a"))
	require.NoError(t, publish(ctx, digest, "generation-a", "A", 1))
	resultA := readSelected(digest)
	require.Equal(t, "generation-a", resultA.generationID)
	assertGenerationConsistent(resultA, "A", 1)
	require.True(t, resultA.available)

	failureStages := []externalimage.ScanPublicationFailureStage{
		externalimage.ScanPublicationFailureBeforeRawUpload,
		externalimage.ScanPublicationFailureBetweenUploads,
		externalimage.ScanPublicationFailureValidation,
		externalimage.ScanPublicationFailureSelection,
	}
	for _, stage := range failureStages {
		t.Run(string(stage), func(t *testing.T) {
			generationID := "generation-b-" + string(stage)
			require.NoError(t, externalimage.SetScanStatusRunning(ctx, digest, arch, generationID))
			failedCtx := externalimage.WithScanPublicationFailure(ctx, stage)
			require.Error(t, publish(failedCtx, digest, generationID, "B", 2))

			current := readSelected(digest)
			assert.Equal(t, resultA.generationID, current.generationID)
			assert.JSONEq(t, resultA.counts, current.counts)
			assert.JSONEq(t, resultA.raw, current.raw)
			assert.JSONEq(t, resultA.details, current.details)
			assert.True(t, current.available)
		})
	}

	t.Run("cleanup drains more than one bulk batch", func(t *testing.T) {
		generations := []string{
			"generation-b-before_raw_upload",
			"generation-b-between_uploads",
			"generation-b-validation",
		}
		conn := persistence.MustGetPooledPostgresSession(ctx)
		result, err := conn.Exec(ctx, `
			UPDATE external_image_scan_generation
			SET cleanup_after = NOW() - INTERVAL '1 minute'
			WHERE digest = $1 AND arch = $2
			  AND generation_id = ANY($3::text[])
		`, digest, arch, generations)
		conn.Release()
		require.NoError(t, err)
		require.EqualValues(t, len(generations), result.RowsAffected())

		require.NoError(t, externalimage.CleanupExternalImageScanCandidates(ctx, 2))

		conn = persistence.MustGetPooledPostgresSession(ctx)
		var remaining int
		require.NoError(t, conn.QueryRow(ctx, `
			SELECT COUNT(*)
			FROM external_image_scan_generation
			WHERE digest = $1 AND arch = $2
			  AND generation_id = ANY($3::text[])
		`, digest, arch, generations).Scan(&remaining))
		conn.Release()
		assert.Zero(t, remaining)
	})

	t.Run("cleanup skips locked generations and deletes the rest of the batch", func(t *testing.T) {
		timeoutDigest := "sha256:cleanup-timeout-12345678901234567890123456789012345"
		generations := []string{"cleanup-timeout-first", "cleanup-timeout-locked", "cleanup-timeout-last"}
		conn := persistence.MustGetPooledPostgresSession(ctx)
		_, err := conn.Exec(ctx, `
			INSERT INTO external_image_scan_generation (
				generation_id, digest, arch, state,
				raw_object_key, raw_size_bytes, raw_sha256,
				details_object_key, details_size_bytes, details_sha256,
				created_at, cleanup_after
			)
			VALUES
				($1, $4, $5, 'failed', 'timeout/first/raw', 1, 'raw', 'timeout/first/details', 1, 'details', NOW(), NOW() - INTERVAL '3 minutes'),
				($2, $4, $5, 'failed', 'timeout/locked/raw', 1, 'raw', 'timeout/locked/details', 1, 'details', NOW(), NOW() - INTERVAL '2 minutes'),
				($3, $4, $5, 'failed', 'timeout/last/raw', 1, 'raw', 'timeout/last/details', 1, 'details', NOW(), NOW() - INTERVAL '1 minute')
		`, generations[0], generations[1], generations[2], timeoutDigest, arch)
		conn.Release()
		require.NoError(t, err)

		lockConn := persistence.MustGetPooledPostgresSession(ctx)
		lockTx, err := lockConn.Begin(ctx)
		require.NoError(t, err)
		_, err = lockTx.Exec(ctx, `
			SELECT generation_id
			FROM external_image_scan_generation
			WHERE generation_id = $1 AND digest = $2 AND arch = $3
			FOR UPDATE
		`, generations[1], timeoutDigest, arch)
		require.NoError(t, err)

		cleanupCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		require.NoError(t, externalimage.CleanupExternalImageScanCandidates(cleanupCtx, 100))
		// The lock is still held: unlocked work must have reached deletion already.
		conn = persistence.MustGetPooledPostgresSession(ctx)
		var remaining []string
		rows, err := conn.Query(ctx, `SELECT generation_id FROM external_image_scan_generation WHERE digest=$1 AND arch=$2`, timeoutDigest, arch)
		require.NoError(t, err)
		for rows.Next() {
			var id string
			require.NoError(t, rows.Scan(&id))
			remaining = append(remaining, id)
		}
		rows.Close()
		require.NoError(t, rows.Err())
		require.Equal(t, []string{generations[1]}, remaining)
		require.NoError(t, lockTx.Rollback(ctx))
		lockConn.Release()

		conn.Release()

		// A locked scan is not an absent scan. Cleanup must leave its generation
		// and ownership intact, then revoke ownership once the scan lock is free.
		require.NoError(t, externalimage.SetScanStatusRunning(ctx, timeoutDigest, arch, generations[1]))
		lockConn = persistence.MustGetPooledPostgresSession(ctx)
		defer lockConn.Release()
		lockTx, err = lockConn.Begin(ctx)
		require.NoError(t, err)
		defer lockTx.Rollback(ctx)
		_, err = lockTx.Exec(ctx, `SELECT digest FROM external_image_scan WHERE digest=$1 AND arch=$2 FOR UPDATE`, timeoutDigest, arch)
		require.NoError(t, err)
		require.NoError(t, externalimage.CleanupExternalImageScanCandidates(cleanupCtx, 100))
		var state string
		require.NoError(t, lockTx.QueryRow(ctx, `SELECT state FROM external_image_scan_generation WHERE generation_id=$1 AND digest=$2 AND arch=$3`, generations[1], timeoutDigest, arch).Scan(&state))
		require.Equal(t, "failed", state)
		require.NoError(t, lockTx.Rollback(ctx))
		require.NoError(t, externalimage.CleanupExternalImageScanCandidates(ctx, 100))
		var count int
		require.NoError(t, lockConn.QueryRow(ctx, `SELECT COUNT(*) FROM external_image_scan_generation WHERE digest=$1`, timeoutDigest).Scan(&count))
		require.Zero(t, count)
		var current *string
		require.NoError(t, lockConn.QueryRow(ctx, `SELECT current_scan_generation_id FROM external_image_scan WHERE digest=$1 AND arch=$2`, timeoutDigest, arch).Scan(&current))
		require.Nil(t, current)

	})

	t.Run("dynamic R2 initialization returns cleanup deadline", func(t *testing.T) {
		dynamicParams := *param.GetParam(ctx)
		dynamicParams.R2UseDynamicFolder = true
		dynamicCtx := context.WithValue(ctx, param.ParamContextKey, &dynamicParams)

		connections := make([]*pgxpool.Conn, 0, 40)
		for range 40 {
			connections = append(connections, persistence.MustGetPooledPostgresSession(ctx))
		}
		defer func() {
			for _, conn := range connections {
				conn.Release()
			}
		}()

		deadlineCtx, cancel := context.WithTimeout(dynamicCtx, 300*time.Millisecond)
		defer cancel()
		_, err := storage.NewR2Client(deadlineCtx, dynamicParams.R2ImageScansBucketName)
		require.ErrorIs(t, err, context.DeadlineExceeded)
	})

	firstDigest := "sha256:first-generation-publication-123456789012345678901234567"
	conn = persistence.MustGetPooledPostgresSession(ctx)
	_, err = conn.Exec(ctx, `
		INSERT INTO external_image_sbom (digest, arch, source, created_at, is_in_object_store)
		VALUES ($1, $2, 'syft', NOW(), false)
	`, firstDigest, arch)
	conn.Release()
	require.NoError(t, err)
	require.NoError(t, externalimage.SetScanStatusRunning(ctx, firstDigest, arch, "first-generation"))
	failedCtx := externalimage.WithScanPublicationFailure(ctx, externalimage.ScanPublicationFailureBetweenUploads)
	require.Error(t, publish(failedCtx, firstDigest, "first-generation", "FIRST", 3))
	firstResult := readSelected(firstDigest)
	assert.Empty(t, firstResult.generationID)
	assert.Empty(t, firstResult.counts)
	assert.Empty(t, firstResult.raw)
	assert.Empty(t, firstResult.details)
	assert.False(t, firstResult.available)

	t.Run("terminal failure releases expired candidate for cleanup", func(t *testing.T) {
		terminalDigest := "sha256:terminal-failure-12345678901234567890123456789012345"
		const terminalGeneration = "terminal-failure-generation"
		conn := persistence.MustGetPooledPostgresSession(ctx)
		_, err := conn.Exec(ctx, `
			INSERT INTO external_image_sbom (digest, arch, source, created_at, is_in_object_store)
			VALUES ($1, $2, 'syft', NOW(), false)
		`, terminalDigest, arch)
		conn.Release()
		require.NoError(t, err)
		require.NoError(t, externalimage.SetScanStatusRunning(ctx, terminalDigest, arch, terminalGeneration))

		failedCtx := externalimage.WithScanPublicationFailure(ctx, externalimage.ScanPublicationFailureBetweenUploads)
		require.Error(t, publish(failedCtx, terminalDigest, terminalGeneration, "TERMINAL", 3))
		require.NoError(t, externalimage.SetExternalImageScanStatus(ctx, externalimage.SetExternalImageScanStatusParams{
			Digest:            terminalDigest,
			Arch:              arch,
			ScanGenerationID:  terminalGeneration,
			Status:            externalimage.ScanStatusFailed,
			ScanStatusMessage: "terminal publication failure",
		}))

		rawKey := fmt.Sprintf(
			"%s/%s/scan-generations/%s/raw_result.json.gz",
			terminalDigest[len("sha256:"):],
			arch,
			terminalGeneration,
		)
		_, err = minioStorage.S3Client.HeadObject(ctx, &s3.HeadObjectInput{
			Bucket: aws.String("image-scans"),
			Key:    aws.String(rawKey),
		})
		require.NoError(t, err, "the partial candidate should contain its raw object before cleanup")

		conn = persistence.MustGetPooledPostgresSession(ctx)
		_, err = conn.Exec(ctx, `
			UPDATE external_image_scan_generation
			SET cleanup_after = NOW() - INTERVAL '1 minute'
			WHERE generation_id = $1 AND digest = $2 AND arch = $3
		`, terminalGeneration, terminalDigest, arch)
		conn.Release()
		require.NoError(t, err)
		require.NoError(t, externalimage.CleanupExternalImageScanCandidates(ctx, 100))

		conn = persistence.MustGetPooledPostgresSession(ctx)
		var currentGeneration *string
		var status string
		require.NoError(t, conn.QueryRow(ctx, `
			SELECT current_scan_generation_id, status
			FROM external_image_scan
			WHERE digest = $1 AND arch = $2
		`, terminalDigest, arch).Scan(&currentGeneration, &status))
		var remaining int
		require.NoError(t, conn.QueryRow(ctx, `
			SELECT COUNT(*)
			FROM external_image_scan_generation
			WHERE generation_id = $1 AND digest = $2 AND arch = $3
		`, terminalGeneration, terminalDigest, arch).Scan(&remaining))
		conn.Release()
		assert.Nil(t, currentGeneration)
		assert.Equal(t, string(externalimage.ScanStatusFailed), status)
		assert.Zero(t, remaining)
		_, err = minioStorage.S3Client.HeadObject(ctx, &s3.HeadObjectInput{
			Bucket: aws.String("image-scans"),
			Key:    aws.String(rawKey),
		})
		assert.Error(t, err, "cleanup must delete the partial candidate object")
	})

	require.NoError(t, externalimage.SetScanStatusRunning(ctx, digest, arch, "generation-old"))
	selectionFailureCtx := externalimage.WithScanPublicationFailure(ctx, externalimage.ScanPublicationFailureSelection)
	require.Error(t, publish(selectionFailureCtx, digest, "generation-old", "OLD", 4))
	require.NoError(t, externalimage.SetScanStatusRunning(ctx, digest, arch, "generation-new"))
	require.NoError(t, publish(ctx, digest, "generation-new", "NEW", 5))
	require.ErrorIs(t, publish(ctx, digest, "generation-old", "OLD", 4), externalimage.ErrStaleScanGeneration)
	current := readSelected(digest)
	assert.Equal(t, "generation-new", current.generationID)
	assertGenerationConsistent(current, "NEW", 5)

	conn = persistence.MustGetPooledPostgresSession(ctx)
	var completedBefore, scannedBefore time.Time
	require.NoError(t, conn.QueryRow(ctx, `
		SELECT scan.scan_completed_at, sbom.last_security_scanned_at
		FROM external_image_scan scan
		JOIN external_image_sbom sbom USING (digest, arch)
		WHERE scan.digest = $1 AND scan.arch = $2
	`, digest, arch).Scan(&completedBefore, &scannedBefore))
	conn.Release()
	require.NoError(t, publish(ctx, digest, "generation-new", "NEW", 5))
	conn = persistence.MustGetPooledPostgresSession(ctx)
	var completedAfter, scannedAfter time.Time
	require.NoError(t, conn.QueryRow(ctx, `
		SELECT scan.scan_completed_at, sbom.last_security_scanned_at
		FROM external_image_scan scan
		JOIN external_image_sbom sbom USING (digest, arch)
		WHERE scan.digest = $1 AND scan.arch = $2
	`, digest, arch).Scan(&completedAfter, &scannedAfter))
	conn.Release()
	assert.Equal(t, completedBefore, completedAfter, "re-publishing the selected generation must be a no-op")
	assert.Equal(t, scannedBefore, scannedAfter, "re-publishing the selected generation must preserve SBOM freshness")

	t.Run("concurrent failure cannot downgrade a selected generation", func(t *testing.T) {
		concurrentDigest := "sha256:concurrent-generation-123456789012345678901234567890"
		const concurrentGeneration = "concurrent-generation"

		conn := persistence.MustGetPooledPostgresSession(ctx)
		_, err := conn.Exec(ctx, `
			INSERT INTO external_image_sbom (digest, arch, source, created_at, is_in_object_store)
			VALUES ($1, $2, 'syft', NOW(), false)
		`, concurrentDigest, arch)
		conn.Release()
		require.NoError(t, err)
		require.NoError(t, externalimage.SetScanStatusRunning(ctx, concurrentDigest, arch, concurrentGeneration))

		reached := make(chan struct{})
		resume := make(chan struct{})
		defer close(resume)
		pausedCtx := externalimage.WithScanPublicationPause(
			externalimage.WithScanPublicationFailure(ctx, externalimage.ScanPublicationFailureBeforeRawUpload),
			externalimage.ScanPublicationFailureBeforeRawUpload,
			reached,
			resume,
		)
		publisherResult := make(chan error, 1)
		go func() {
			publisherResult <- publish(pausedCtx, concurrentDigest, concurrentGeneration, "CONCURRENT", 7)
		}()

		select {
		case <-reached:
		case <-time.After(10 * time.Second):
			require.FailNow(t, "timed out waiting for the first publisher to pause")
		}

		require.NoError(t, publish(ctx, concurrentDigest, concurrentGeneration, "CONCURRENT", 7))
		conn = persistence.MustGetPooledPostgresSession(ctx)
		var completedBeforeFailure time.Time
		require.NoError(t, conn.QueryRow(ctx, `
			SELECT scan_completed_at
			FROM external_image_scan
			WHERE digest = $1 AND arch = $2
		`, concurrentDigest, arch).Scan(&completedBeforeFailure))
		conn.Release()

		resume <- struct{}{}
		select {
		case err := <-publisherResult:
			require.NoError(t, err, "a concurrent publisher must accept that its generation was already selected")
		case <-time.After(10 * time.Second):
			require.FailNow(t, "timed out waiting for the paused publisher to finish")
		}

		// A caller that observes a late error must also be unable to downgrade the
		// already-selected successful scan row.
		require.NoError(t, externalimage.SetExternalImageScanStatus(ctx, externalimage.SetExternalImageScanStatusParams{
			Digest:            concurrentDigest,
			Arch:              arch,
			ScanGenerationID:  concurrentGeneration,
			Status:            externalimage.ScanStatusFailed,
			ScanStatusMessage: "late concurrent failure",
		}))

		conn = persistence.MustGetPooledPostgresSession(ctx)
		var status, selectedGeneration, candidateState string
		var completedAfterFailure time.Time
		var cleanupDisabled bool
		var statusMessage *string
		require.NoError(t, conn.QueryRow(ctx, `
			SELECT scan.status, scan.selected_scan_generation_id, scan.scan_completed_at,
			       scan.scan_status_message, generation.state,
			       generation.cleanup_after IS NULL
			FROM external_image_scan scan
			JOIN external_image_scan_generation generation
			  ON generation.generation_id = scan.selected_scan_generation_id
			 AND generation.digest = scan.digest
			 AND generation.arch = scan.arch
			WHERE scan.digest = $1 AND scan.arch = $2
		`, concurrentDigest, arch).Scan(
			&status,
			&selectedGeneration,
			&completedAfterFailure,
			&statusMessage,
			&candidateState,
			&cleanupDisabled,
		))
		conn.Release()
		assert.Equal(t, string(externalimage.ScanStatusSucceeded), status)
		assert.Equal(t, concurrentGeneration, selectedGeneration)
		assert.Equal(t, completedBeforeFailure, completedAfterFailure)
		assert.Nil(t, statusMessage)
		assert.Equal(t, "selected", candidateState)
		assert.True(t, cleanupDisabled, "a selected generation must not regain a cleanup deadline")
		assertGenerationConsistent(readSelected(concurrentDigest), "CONCURRENT", 7)
	})

	t.Run("retried current candidate survives expired cleanup", func(t *testing.T) {
		retryDigest := "sha256:cleanup-retry-generation-123456789012345678901234567890"
		const retryGeneration = "cleanup-retry-generation"

		conn := persistence.MustGetPooledPostgresSession(ctx)
		_, err := conn.Exec(ctx, `
			INSERT INTO external_image_sbom (digest, arch, source, created_at, is_in_object_store)
			VALUES ($1, $2, 'syft', NOW(), false)
		`, retryDigest, arch)
		conn.Release()
		require.NoError(t, err)
		require.NoError(t, externalimage.SetScanStatusRunning(ctx, retryDigest, arch, retryGeneration))

		validationFailureCtx := externalimage.WithScanPublicationFailure(ctx, externalimage.ScanPublicationFailureValidation)
		require.Error(t, publish(validationFailureCtx, retryDigest, retryGeneration, "RETRY", 6))

		conn = persistence.MustGetPooledPostgresSession(ctx)
		_, err = conn.Exec(ctx, `
			UPDATE external_image_scan_generation
			SET cleanup_after = NOW() - INTERVAL '1 minute'
			WHERE generation_id = $1 AND digest = $2 AND arch = $3
		`, retryGeneration, retryDigest, arch)
		conn.Release()
		require.NoError(t, err)

		reached := make(chan struct{})
		resume := make(chan struct{}, 1)
		defer func() {
			select {
			case resume <- struct{}{}:
			default:
			}
		}()
		pausedCtx := externalimage.WithScanPublicationPause(
			ctx,
			externalimage.ScanPublicationFailureBeforeRawUpload,
			reached,
			resume,
		)
		publisherResult := make(chan error, 1)
		go func() {
			publisherResult <- publish(pausedCtx, retryDigest, retryGeneration, "RETRY", 6)
		}()
		select {
		case <-reached:
		case <-time.After(10 * time.Second):
			require.FailNow(t, "timed out waiting for retry publication lease")
		}

		conn = persistence.MustGetPooledPostgresSession(ctx)
		var state string
		var cleanupExtended bool
		require.NoError(t, conn.QueryRow(ctx, `
			SELECT state, cleanup_after > NOW()
			FROM external_image_scan_generation
			WHERE generation_id = $1 AND digest = $2 AND arch = $3
		`, retryGeneration, retryDigest, arch).Scan(&state, &cleanupExtended))
		conn.Release()
		assert.Equal(t, "failed", state)
		assert.True(t, cleanupExtended, "a retry must renew the candidate cleanup deadline before uploading")

		require.NoError(t, externalimage.CleanupExternalImageScanCandidates(ctx, 100))

		conn = persistence.MustGetPooledPostgresSession(ctx)
		require.NoError(t, conn.QueryRow(ctx, `
			SELECT state, cleanup_after > NOW()
			FROM external_image_scan_generation
			WHERE generation_id = $1 AND digest = $2 AND arch = $3
		`, retryGeneration, retryDigest, arch).Scan(&state, &cleanupExtended))
		conn.Release()
		assert.Equal(t, "failed", state)
		assert.True(t, cleanupExtended, "cleanup must preserve a candidate with an active publication lease")

		resume <- struct{}{}
		select {
		case err := <-publisherResult:
			require.NoError(t, err)
		case <-time.After(10 * time.Second):
			require.FailNow(t, "timed out waiting for retry publication")
		}
		retried := readSelected(retryDigest)
		assert.Equal(t, retryGeneration, retried.generationID)
		assertGenerationConsistent(retried, "RETRY", 6)
	})

	// Even corrupted cleanup metadata cannot make the selected generation eligible.
	conn = persistence.MustGetPooledPostgresSession(ctx)
	_, err = conn.Exec(ctx, `
		UPDATE external_image_scan_generation
		SET state = 'failed', cleanup_after = NOW() - INTERVAL '1 minute'
		WHERE generation_id = 'generation-new' AND digest = $1 AND arch = $2
	`, digest, arch)
	conn.Release()
	require.NoError(t, err)
	require.NoError(t, externalimage.CleanupExternalImageScanCandidates(ctx, 100))
	current = readSelected(digest)
	assert.Equal(t, "generation-new", current.generationID)
	assertGenerationConsistent(current, "NEW", 5)

	t.Run("pre-generation builder result is adopted and published", func(t *testing.T) {
		legacyDigest := "sha256:legacy-builder-generation-123456789012345678901234567890"
		const pendingArch = "aarch64"
		conn := persistence.MustGetPooledPostgresSession(ctx)
		_, err := conn.Exec(ctx, `
			INSERT INTO external_image_sbom (digest, arch, source, created_at, is_in_object_store)
			VALUES ($1, $2, 'syft', NOW(), false),
			       ($1, $3, 'syft', NOW(), false)
		`, legacyDigest, arch, pendingArch)
		require.NoError(t, err)
		_, err = conn.Exec(ctx, `
			INSERT INTO external_image_scan (
				digest, arch, created_at, status, updated_at,
				scan_attempted_at, scan_status_updated_at, is_in_object_store
			)
			VALUES ($1, $2, NOW(), 'running', NOW(), NOW(), NOW(), false),
			       ($1, $3, NOW(), 'running', NOW(), NOW(), NOW(), false)
		`, legacyDigest, arch, pendingArch)
		conn.Release()
		require.NoError(t, err)

		const legacyGeneration = "legacy-derived-generation"
		legacyArchs := []string{arch, pendingArch}
		require.NoError(t, externalimage.AdoptLegacyScanGeneration(ctx, legacyDigest, legacyArchs, legacyGeneration))
		require.NoError(t, publish(ctx, legacyDigest, legacyGeneration, "LEGACY", 6))
		require.NoError(t, externalimage.AdoptLegacyScanGeneration(ctx, legacyDigest, legacyArchs, legacyGeneration))
		require.ErrorIs(t,
			externalimage.AdoptLegacyScanGeneration(ctx, legacyDigest, legacyArchs, "different-generation"),
			externalimage.ErrStaleScanGeneration,
		)

		conn = persistence.MustGetPooledPostgresSession(ctx)
		rows, err := conn.Query(ctx, `
			SELECT arch, status, current_scan_generation_id
			FROM external_image_scan
			WHERE digest = $1
		`, legacyDigest)
		require.NoError(t, err)
		legacyStates := make(map[string][2]string)
		for rows.Next() {
			var rowArch, status, generation string
			require.NoError(t, rows.Scan(&rowArch, &status, &generation))
			legacyStates[rowArch] = [2]string{status, generation}
		}
		require.NoError(t, rows.Err())
		rows.Close()
		conn.Release()
		assert.Equal(t, [2]string{"succeeded", legacyGeneration}, legacyStates[arch])
		assert.Equal(t, [2]string{"running", legacyGeneration}, legacyStates[pendingArch])

		selected := readSelected(legacyDigest)
		assert.Equal(t, legacyGeneration, selected.generationID)
		assertGenerationConsistent(selected, "LEGACY", 6)
	})

	t.Run("claim creates missing rows and remains all or nothing", func(t *testing.T) {
		missingRowsDigest := "sha256:claim-missing-rows-123456789012345678901234567890123"
		claimed, err := externalimage.ClaimScanGeneration(
			ctx,
			missingRowsDigest,
			[]string{"x86_64", "aarch64"},
			"all-architectures",
			time.Hour,
		)
		require.NoError(t, err)
		require.True(t, claimed)

		conn := persistence.MustGetPooledPostgresSession(ctx)
		var claimedRows int
		require.NoError(t, conn.QueryRow(ctx, `
			SELECT COUNT(*)
			FROM external_image_scan
			WHERE digest = $1
			  AND status = 'running'
			  AND current_scan_generation_id = 'all-architectures'
		`, missingRowsDigest).Scan(&claimedRows))
		conn.Release()
		assert.Equal(t, 2, claimedRows)

		partialDigest := "sha256:claim-partial-rollback-123456789012345678901234567890"
		require.NoError(t, externalimage.InitializeScanStatusQueued(ctx, partialDigest, "x86_64"))
		claimed, err = externalimage.ClaimScanGeneration(ctx, partialDigest, []string{"aarch64"}, "active-generation", time.Hour)
		require.NoError(t, err)
		require.True(t, claimed)

		claimed, err = externalimage.ClaimScanGeneration(
			ctx,
			partialDigest,
			[]string{"x86_64", "aarch64"},
			"must-rollback",
			time.Hour,
		)
		require.NoError(t, err)
		assert.False(t, claimed)

		conn = persistence.MustGetPooledPostgresSession(ctx)
		rows, err := conn.Query(ctx, `
			SELECT arch, status, COALESCE(current_scan_generation_id, '')
			FROM external_image_scan
			WHERE digest = $1
			ORDER BY arch
		`, partialDigest)
		require.NoError(t, err)
		states := make(map[string][2]string)
		for rows.Next() {
			var rowArch, status, generation string
			require.NoError(t, rows.Scan(&rowArch, &status, &generation))
			states[rowArch] = [2]string{status, generation}
		}
		require.NoError(t, rows.Err())
		rows.Close()
		conn.Release()
		assert.Equal(t, [2]string{"running", "active-generation"}, states["aarch64"])
		assert.Equal(t, [2]string{"queued", ""}, states["x86_64"])
	})

	t.Run("missing-builder recovery cannot requeue a newer generation", func(t *testing.T) {
		recoveryDigest := "sha256:recovery-generation-fence-123456789012345678901234567890"
		claimed, err := externalimage.ClaimScanGeneration(ctx, recoveryDigest, []string{arch}, "new-generation", time.Hour)
		require.NoError(t, err)
		require.True(t, claimed)

		affected, err := externalimage.RequeueScanGeneration(
			ctx,
			recoveryDigest,
			[]string{arch},
			"old-generation",
			"old builder disappeared",
		)
		require.NoError(t, err)
		assert.Zero(t, affected)
		err = externalimage.SetExternalImageScanStatus(ctx, externalimage.SetExternalImageScanStatusParams{
			Digest:            recoveryDigest,
			Arch:              arch,
			Status:            externalimage.ScanStatusQueued,
			ScanStatusMessage: "generationless recovery",
		})
		require.ErrorIs(t, err, externalimage.ErrStaleScanGeneration)

		conn := persistence.MustGetPooledPostgresSession(ctx)
		var status, generation string
		require.NoError(t, conn.QueryRow(ctx, `
			SELECT status, current_scan_generation_id
			FROM external_image_scan
			WHERE digest = $1 AND arch = $2
		`, recoveryDigest, arch).Scan(&status, &generation))
		conn.Release()
		assert.Equal(t, "running", status)
		assert.Equal(t, "new-generation", generation)

		err = externalimage.AdoptLegacyScanGeneration(ctx, recoveryDigest, []string{arch}, "legacy-generation")
		require.ErrorIs(t, err, externalimage.ErrStaleScanGeneration)

		affected, err = externalimage.RequeueScanGeneration(
			ctx,
			recoveryDigest,
			[]string{arch},
			"new-generation",
			"matching builder disappeared",
		)
		require.NoError(t, err)
		assert.EqualValues(t, 1, affected)

		conn = persistence.MustGetPooledPostgresSession(ctx)
		require.NoError(t, conn.QueryRow(ctx, `
			SELECT status, COALESCE(current_scan_generation_id, '')
			FROM external_image_scan
			WHERE digest = $1 AND arch = $2
		`, recoveryDigest, arch).Scan(&status, &generation))
		conn.Release()
		assert.Equal(t, "queued", status)
		assert.Empty(t, generation)
	})
}

// Helper functions

type scanStatusRow struct {
	Digest              string
	Arch                string
	Status              string
	ScanStatusMessage   *string
	CreatedAt           time.Time
	UpdatedAt           *time.Time
	ScanAttemptedAt     *time.Time
	ScanCompletedAt     *time.Time
	ScanStatusUpdatedAt *time.Time
	ParsedResults       *string
}

type sbomStatusRow struct {
	Digest          string
	Arch            string
	Status          string
	StatusMessage   *string
	CreatedAt       time.Time
	UpdatedAt       *time.Time
	StatusUpdatedAt *time.Time
}

func getScanStatuses(t *testing.T, ctx context.Context, digest string) []scanStatusRow {
	t.Helper()

	conn := persistence.MustGetPooledPostgresSession(ctx)
	defer conn.Release()

	query := `
		SELECT digest, arch, status, scan_status_message, created_at, updated_at,
		       scan_attempted_at, scan_completed_at, scan_status_updated_at, parsed_results
		FROM external_image_scan
		WHERE digest = $1
		ORDER BY arch
	`

	rows, err := conn.Query(ctx, query, digest)
	require.NoError(t, err)
	defer rows.Close()

	var statuses []scanStatusRow
	for rows.Next() {
		var status scanStatusRow
		err := rows.Scan(
			&status.Digest,
			&status.Arch,
			&status.Status,
			&status.ScanStatusMessage,
			&status.CreatedAt,
			&status.UpdatedAt,
			&status.ScanAttemptedAt,
			&status.ScanCompletedAt,
			&status.ScanStatusUpdatedAt,
			&status.ParsedResults,
		)
		require.NoError(t, err)
		statuses = append(statuses, status)
	}

	return statuses
}

func getSBOMLastSecurityScannedAt(t *testing.T, ctx context.Context, digest string) map[string]*time.Time {
	t.Helper()

	conn := persistence.MustGetPooledPostgresSession(ctx)
	defer conn.Release()

	rows, err := conn.Query(ctx, `
		SELECT arch, last_security_scanned_at
		FROM external_image_sbom
		WHERE digest = $1
	`, digest)
	require.NoError(t, err)
	defer rows.Close()

	result := map[string]*time.Time{}
	for rows.Next() {
		var arch string
		var lastScannedAt *time.Time
		require.NoError(t, rows.Scan(&arch, &lastScannedAt))
		result[arch] = lastScannedAt
	}
	require.NoError(t, rows.Err())
	return result
}

func getSBOMStatuses(t *testing.T, ctx context.Context, digest string) []sbomStatusRow {
	t.Helper()

	conn := persistence.MustGetPooledPostgresSession(ctx)
	defer conn.Release()

	query := `
		SELECT digest, arch, status, status_message, created_at, updated_at, status_updated_at
		FROM external_image_sbom_platform_status
		WHERE digest = $1
		ORDER BY arch
	`

	rows, err := conn.Query(ctx, query, digest)
	require.NoError(t, err)
	defer rows.Close()

	var statuses []sbomStatusRow
	for rows.Next() {
		var status sbomStatusRow
		err := rows.Scan(
			&status.Digest,
			&status.Arch,
			&status.Status,
			&status.StatusMessage,
			&status.CreatedAt,
			&status.UpdatedAt,
			&status.StatusUpdatedAt,
		)
		require.NoError(t, err)
		statuses = append(statuses, status)
	}

	return statuses
}

// setupMinIOOverrides returns param overrides for MinIO-based R2 config,
// including a dedicated image-scans bucket. The caller is responsible for
// deferring testutil.TeardownMinIO.
func setupMinIOOverrides(ctx context.Context, t *testing.T, dbConnStr string) (context.Context, *testutil.MinIOStorage) {
	t.Helper()

	minioStorage := testutil.SetupMinIO(ctx, t)

	imageScansBucket := "image-scans"
	_, err := minioStorage.S3Client.CreateBucket(ctx, &s3.CreateBucketInput{
		Bucket: aws.String(imageScansBucket),
	})
	require.NoError(t, err)

	overrides := map[string]string{
		"DB_URI":                     dbConnStr,
		"R2_IMAGE_SCANS_BUCKET_NAME": imageScansBucket,
		"R2_ACCESS_KEY":              minioStorage.AccessKey,
		"R2_SECRET_KEY":              minioStorage.SecretKey,
		"R2_ENDPOINT":                minioStorage.Endpoint,
		"R2_USE_DYNAMIC_FOLDER":      "false",
		"R2_USE_PATH_STYLE":          "true",
	}
	ctx, err = param.Init(param.InitSourceEnvironment, overrides)
	require.NoError(t, err)

	return ctx, minioStorage
}

// Mock helpers

// setupMocks returns a new context with the mock functions injected.
// Each test gets its own context so parallel tests never share mock state.
func setupMocks(ctx context.Context,
	mockFetch func(context.Context, string, string, string) ([]sbom.SBOMResult, error),
	mockScan func(context.Context, string) (map[string]string, error),
) context.Context {
	ctx = listener.WithMockFetchSBOM(ctx, mockFetch)
	ctx = listener.WithMockScanExternalImage(ctx, mockScan)
	ctx = listener.WithMockResolveExternalImageArchitectures(ctx,
		func(context.Context, listenertypes.ExternalImageSbomPayload, *externalimagetypes.ExternalImage) ([]string, error) {
			return []string{"x86_64", "aarch64"}, nil
		})
	return ctx
}
