package listener

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/securebuildhq/securebuild/pkg/externalimage"
	extimgtypes "github.com/securebuildhq/securebuild/pkg/externalimage/types"
	image "github.com/securebuildhq/securebuild/pkg/image"
	"github.com/securebuildhq/securebuild/pkg/listener/types"
	"github.com/securebuildhq/securebuild/pkg/logger"
	"github.com/securebuildhq/securebuild/pkg/persistence"
	"github.com/securebuildhq/securebuild/pkg/sbom"
	"github.com/securebuildhq/securebuild/pkg/scan"
	"github.com/securebuildhq/securebuild/pkg/telemetry"
	"github.com/tuvistavie/securerandom"
	"go.uber.org/zap"
)

// contextKey is an unexported type for context keys in this package.
type contextKey string

const (
	fetchSBOMFuncKey                     contextKey = "fetchSBOMFunc"
	scanExternalImageFuncKey             contextKey = "scanExternalImageFunc"
	resolveExternalImageArchitecturesKey contextKey = "resolveExternalImageArchitectures"
)

// WithMockFetchSBOM returns a context that carries a mock SBOM fetch function.
// Each caller gets its own isolated mock, making parallel tests safe.
func WithMockFetchSBOM(ctx context.Context, mock func(context.Context, string, string, string) ([]sbom.SBOMResult, error)) context.Context {
	return context.WithValue(ctx, fetchSBOMFuncKey, mock)
}

// WithMockScanExternalImage returns a context that carries a mock scan function.
// Each caller gets its own isolated mock, making parallel tests safe.
func WithMockScanExternalImage(ctx context.Context, mock func(context.Context, string) (map[string]string, error)) context.Context {
	return context.WithValue(ctx, scanExternalImageFuncKey, mock)
}

// WithMockResolveExternalImageArchitectures replaces registry platform
// discovery for tests that exercise legacy architecture-less queue items.
func WithMockResolveExternalImageArchitectures(ctx context.Context, mock func(context.Context, types.ExternalImageSbomPayload, *extimgtypes.ExternalImage) ([]string, error)) context.Context {
	return context.WithValue(ctx, resolveExternalImageArchitecturesKey, mock)
}

// getFetchSBOMFunc returns the SBOM fetch function from the context if injected,
// otherwise falls back to the real implementation.
func getFetchSBOMFunc(ctx context.Context, teamID, credentialID, connectionID string) func(context.Context, string, string, string) ([]sbom.SBOMResult, error) {
	if f, ok := ctx.Value(fetchSBOMFuncKey).(func(context.Context, string, string, string) ([]sbom.SBOMResult, error)); ok {
		return f
	}
	return func(ctx context.Context, registry, imageName, digest string) ([]sbom.SBOMResult, error) {
		return sbom.FetchSBOMWithPullCredential(ctx, teamID, credentialID, connectionID, registry, imageName, digest)
	}
}

// getScanExternalImageFunc returns the scan function from the context if injected,
// otherwise falls back to the real implementation.
func getScanExternalImageFunc(ctx context.Context) func(context.Context, string) (map[string]string, error) {
	if f, ok := ctx.Value(scanExternalImageFuncKey).(func(context.Context, string) (map[string]string, error)); ok {
		return f
	}
	return scan.ScanExternalImage
}

func resolveExternalImageArchitectures(ctx context.Context, p types.ExternalImageSbomPayload, externalImage *extimgtypes.ExternalImage) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if f, ok := ctx.Value(resolveExternalImageArchitecturesKey).(func(context.Context, types.ExternalImageSbomPayload, *extimgtypes.ExternalImage) ([]string, error)); ok {
		return f(ctx, p, externalImage)
	}
	var username, password string
	var err error
	if p.CredentialID != "" {
		credential, credentialErr := externalimage.GetExternalImagePullCredential(ctx, p.CredentialID, p.TeamID, externalImage.Registry, externalImage.ImageName)
		if credentialErr != nil {
			return nil, fmt.Errorf("failed to get job-scoped pull credential: %w", credentialErr)
		}
		username, password = credential.Username, credential.Password
	} else {
		username, password, err = externalimage.GetConnectionCredentials(ctx, p.TeamID, externalImage.Registry, externalImage.ImageName, p.ConnectionID)
	}
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, err
		}
		return nil, fmt.Errorf("failed to get external image credentials: %w", err)
	}
	descriptor, err := externalimage.GetImageDescriptorForDigest(ctx, externalImage.Registry, externalImage.ImageName, p.Digest, username, password)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, err
		}
		return nil, fmt.Errorf("failed to resolve external image platforms: %w", err)
	}
	return descriptor.Architectures, nil
}

// HandleExternalImageSbom processes an external image SBOM generation request.
// In production, it dispatches SBOM generation to a builder VM (syft runs
// async via nohup, results collected by the poller). When a mock SBOM fetch
// function is injected via WithMockFetchSBOM (integration tests), it falls
// back to the in-process path that fetches and stores SBOMs synchronously.
//
// SBOMs do not go stale — once downloaded for a digest, they never change.
// If an SBOM already exists, the handler skips immediately (unless a mock is
// injected, in which case the rescan logic is preserved for test coverage).
//
// Exported for integration testing.
func HandleExternalImageSbom(ctx context.Context, p types.ExternalImageSbomPayload) error {
	attempt, maxAttempts := GetAttemptInfo(ctx)
	logger.Info("HandleExternalImageSbom", zap.String("digest", p.Digest), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts))

	var externalImage *extimgtypes.ExternalImage
	var err error
	if p.Registry != "" || p.ImageName != "" {
		if p.Registry == "" || p.ImageName == "" || p.TeamID == "" {
			return NewNonRetryableError(fmt.Errorf("submitted external image source requires team, registry, and image name"))
		}
		externalImage, err = externalimage.GetExternalImageForTeamSource(ctx, p.TeamID, p.Digest, p.Registry, p.ImageName)
	} else {
		// Compatibility for work queued before registry and image_name were
		// included in the payload during a rolling deployment.
		externalImage, err = externalimage.GetExternalImageForDigest(ctx, p.Digest)
	}
	if err != nil {
		if errors.Is(err, externalimage.ErrExternalImageNotFound) {
			telemetry.Increment(telemetry.MetricExternalImageSBOMFailed, []string{telemetry.TagChannelExternalImageSBOM, externalimage.ReasonForDatadogMetric(err)})
			return NewNonRetryableError(err)
		}
		return fmt.Errorf("failed to get external image: %w", err)
	}

	if p.Arch == "" {
		if p.CredentialID != "" {
			return NewNonRetryableError(fmt.Errorf("job-scoped credential requires architecture-scoped work"))
		}
		architectures, err := resolveExternalImageArchitectures(ctx, p, externalImage)
		if err != nil {
			return err
		}
		if len(architectures) == 0 {
			logger.Info("discarding legacy SBOM work: image has no supported architectures",
				zap.String("digest", p.Digest),
				zap.String("registry", externalImage.Registry),
				zap.String("image_name", externalImage.ImageName))
			return nil
		}
		for _, arch := range architectures {
			platformPayload := p
			platformPayload.Arch = arch
			platformPayload.ArchitectureVerified = true
			payloadJSON, err := json.Marshal(platformPayload)
			if err != nil {
				return fmt.Errorf("failed to marshal platform SBOM work: %w", err)
			}
			if _, err := externalimage.EnqueueExpandedLegacySBOMWork(ctx, string(payloadJSON), p.Digest, arch); err != nil {
				return fmt.Errorf("failed to expand legacy SBOM work for arch %s: %w", arch, err)
			}
		}
		return nil
	}

	currentExists, err := externalimage.HasExternalImageSBOMForArch(ctx, p.Digest, p.Arch)
	if err != nil {
		return fmt.Errorf("failed to get external image sbom: %w", err)
	}
	var currentSBOM *string
	if currentExists {
		marker := "stored"
		currentSBOM = &marker
	}

	_, hasMock := ctx.Value(fetchSBOMFuncKey).(func(context.Context, string, string, string) ([]sbom.SBOMResult, error))

	// Production: SBOMs don't go stale. If we already have one, skip without
	// requiring registry access to revalidate old work.
	if currentSBOM != nil && !hasMock {
		logger.Debug("SBOM already exists for digest and architecture, skipping",
			zap.String("digest", p.Digest), zap.String("arch", p.Arch))
		deleteJobScopedPullCredential(ctx, p.CredentialID)
		return nil
	}

	// Platform-specific work created before architecture discovery was added is
	// untrusted. Revalidate it at pickup so stale queue rows cannot consume a
	// builder by asking Syft for a platform the immutable digest does not have.
	architectures, validArchitecture, err := validateSBOMWorkArchitecture(ctx, p, externalImage)
	if err != nil {
		return err
	}
	if !validArchitecture {
		logger.Info("discarding stale SBOM work: requested architecture is not present",
			zap.String("digest", p.Digest),
			zap.String("arch", p.Arch),
			zap.Strings("discovered_architectures", architectures))
		deleteJobScopedPullCredential(ctx, p.CredentialID)
		return nil
	}

	// If a mock SBOM fetch function is injected, use the in-process path.
	// This is used by integration tests that don't have builder VMs. The
	// in-process path preserves the rescan logic for test coverage.
	if hasMock {
		return handleExternalImageSbomInProcess(ctx, p, externalImage, currentSBOM, attempt, maxAttempts)
	}

	if err := externalimage.InitializeSBOMStatusPending(ctx, p.Digest, p.Arch); err != nil {
		logger.Warnf("failed to initialize SBOM status for digest %s: %s", p.Digest, err.Error())
	}

	// Dispatch SBOM generation to a builder VM.
	return handleExternalImageSbomOnBuilder(ctx, p, externalImage)
}

func validateSBOMWorkArchitecture(ctx context.Context, p types.ExternalImageSbomPayload, externalImage *extimgtypes.ExternalImage) ([]string, bool, error) {
	if p.ArchitectureVerified {
		return nil, true, nil
	}
	architectures, err := resolveExternalImageArchitectures(ctx, p, externalImage)
	if err != nil {
		return nil, false, err
	}
	return architectures, containsArchitecture(architectures, p.Arch), nil
}

func containsArchitecture(architectures []string, target string) bool {
	for _, architecture := range architectures {
		if architecture == target {
			return true
		}
	}
	return false
}

func deleteJobScopedPullCredential(ctx context.Context, credentialID string) {
	if credentialID == "" {
		return
	}
	if err := externalimage.DeleteExternalImagePullCredential(ctx, credentialID); err != nil {
		logger.Warn("failed to delete job-scoped pull credential", zap.Error(err))
	}
}

// handleExternalImageSbomInProcess is the in-process SBOM generation path used
// by integration tests that inject mock SBOM fetch functions. It preserves the
// rescan logic (EnqueueRescanAfter) for test coverage.
func handleExternalImageSbomInProcess(ctx context.Context, p types.ExternalImageSbomPayload, externalImage *extimgtypes.ExternalImage, currentSBOM *string, attempt, maxAttempts int) (returnErr error) {
	defer func() {
		if p.CredentialID != "" && (returnErr == nil || IsNonRetryableError(returnErr) || attempt >= maxAttempts) {
			deleteJobScopedPullCredential(ctx, p.CredentialID)
		}
	}()
	// For rescan requests, check if we need to regenerate SBOMs to populate
	// missing image_digest metadata. If not, just run the scan.
	if currentSBOM != nil && p.EnqueueRescanAfter {
		storedSBOMs, sbomErr := externalimage.GetExternalImageSBOMs(ctx, p.Digest)
		if sbomErr != nil {
			return fmt.Errorf("failed to get SBOMs for rescan check: %w", sbomErr)
		}
		needsRegeneration := false
		for _, s := range storedSBOMs {
			if s.ImageDigest == "" {
				needsRegeneration = true
				break
			}
		}
		if !needsRegeneration {
			logger.Info("SBOM already exists with image_digest, running scan only",
				zap.String("digest", p.Digest), zap.Bool("rescan_request", p.EnqueueRescanAfter), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts))
			if err := externalimage.SetSBOMStatusSucceeded(ctx, p.Digest, p.Arch); err != nil {
				logger.Warn("failed to set SBOM status to succeeded for digest", zap.String("digest", p.Digest), zap.Error(err), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts), zap.Bool("retryable", true))
			} else {
				logger.Info("SBOM succeeded", zap.String("digest", p.Digest), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts))
				telemetry.Increment(telemetry.MetricExternalImageSBOMSucceeded, []string{telemetry.TagChannelExternalImageSBOM})
			}
			return RunScanForDigest(ctx, p.Digest)
		}
		logger.Info("SBOM exists but missing image_digest, regenerating",
			zap.String("digest", p.Digest), zap.Bool("rescan_request", p.EnqueueRescanAfter), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts))
	}

	if currentSBOM != nil && !p.EnqueueRescanAfter {
		logger.Debug("SBOM already exists for digest and not a rescan request, skipping", zap.String("digest", p.Digest))
		return nil
	}

	if err := externalimage.InitializeSBOMStatusPending(ctx, p.Digest, p.Arch); err != nil {
		logger.Warnf("failed to initialize SBOM status for digest %s: %s", p.Digest, err.Error())
	}

	if err := externalimage.SetSBOMStatusGenerating(ctx, p.Digest, p.Arch); err != nil {
		logger.Warnf("failed to set SBOM status to generating for digest %s: %s", p.Digest, err.Error())
	}

	sbomResults, err := getFetchSBOMFunc(ctx, p.TeamID, p.CredentialID, p.ConnectionID)(ctx, externalImage.Registry, externalImage.ImageName, p.Digest)
	if err != nil {
		recordSBOMFailure(ctx, p.Digest, p.Arch, externalimage.NewScanFailureError(externalimage.ErrFetchSBOM, fmt.Sprintf("failed to fetch SBOM: %s", err.Error())), true, attempt, maxAttempts)
		return fmt.Errorf("failed to fetch sbom: %w", err)
	}

	if len(sbomResults) == 0 {
		recordSBOMFailure(ctx, p.Digest, p.Arch, externalimage.NewScanFailureError(externalimage.ErrNoSBOMDataAvailable, "empty SBOM results"), false, attempt, maxAttempts)

		if p.EnqueueRescanAfter {
			logger.Warn("no SBOM data available for rescan request", zap.String("digest", p.Digest), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts), zap.Bool("retryable", false))
			storedSBOMs, sbomErr := externalimage.GetExternalImageSBOMs(ctx, p.Digest)
			if sbomErr != nil {
				logger.Warn("failed to get SBOMs for recording failure", zap.String("digest", p.Digest), zap.Error(sbomErr), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts), zap.Bool("retryable", false))
			} else if len(storedSBOMs) > 0 {
				for _, s := range storedSBOMs {
					if recordErr := externalimage.SetExternalImageScanStatus(ctx, externalimage.SetExternalImageScanStatusParams{
						Digest:            p.Digest,
						Arch:              s.Arch,
						Status:            externalimage.ScanStatusFailed,
						ScanStatusMessage: "no SBOM data available from registry",
					}); recordErr != nil {
						logger.Warn("failed to record scan failure for empty SBOM", zap.String("digest", p.Digest), zap.String("arch", s.Arch), zap.Error(recordErr), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts), zap.Bool("retryable", false))
					}
				}
			}
		}

		return NewNonRetryableError(externalimage.ErrNoSBOMDataAvailable)
	}

	var foundArchs []string
	for _, result := range sbomResults {
		arch := extractArchFromPlatform(result.Architecture)
		if arch != p.Arch {
			continue
		}
		foundArchs = append(foundArchs, arch)
		if err := externalimage.SetExternalImageSBOM(ctx, p.Digest, result.SBOM, result.Source, arch, result.ImageSizeBytes, result.ImageDigest); err != nil {
			return fmt.Errorf("failed to set external image sbom for arch %s: %w", arch, err)
		}
	}
	if len(foundArchs) == 0 {
		reason := externalimage.NewScanFailureError(externalimage.ErrNoSBOMDataAvailable, fmt.Sprintf("no SBOM returned for architecture %s", p.Arch))
		recordSBOMFailure(ctx, p.Digest, p.Arch, reason, false, attempt, maxAttempts)
		return NewNonRetryableError(reason)
	}

	if err := externalimage.SetSBOMStatusSucceeded(ctx, p.Digest, p.Arch); err != nil {
		logger.Warn("failed to set SBOM status to succeeded for digest", zap.String("digest", p.Digest), zap.Error(err), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts), zap.Bool("retryable", true))
	} else {
		logger.Info("SBOM succeeded", zap.String("digest", p.Digest), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts))
		telemetry.Increment(telemetry.MetricExternalImageSBOMSucceeded, []string{telemetry.TagChannelExternalImageSBOM})
	}

	for _, arch := range foundArchs {
		if err := externalimage.InitializeScanStatusQueued(ctx, p.Digest, arch); err != nil {
			logger.Warn("failed to initialize scan status to queued for digest", zap.String("digest", p.Digest), zap.String("arch", arch), zap.Error(err), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts), zap.Bool("retryable", true))
		}
	}

	if p.EnqueueRescanAfter {
		logger.Info("running scan after SBOM fetch",
			zap.String("digest", p.Digest), zap.Bool("rescan_request", p.EnqueueRescanAfter), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts))
		return RunScanForDigest(ctx, p.Digest)
	}

	return nil
}

// extractArchFromPlatform converts platform format (linux/amd64) to arch format (x86_64)
func extractArchFromPlatform(platform string) string {
	// Remove "linux/" prefix if present
	arch := platform
	if strings.HasPrefix(platform, "linux/") {
		arch = strings.TrimPrefix(platform, "linux/")
	}

	// Convert common architecture names to database format
	switch arch {
	case "amd64":
		return "x86_64"
	case "arm64":
		return "aarch64"
	default:
		return arch
	}
}

// storeScanResults parses and stores scan results per architecture.
// The span is started inside this function so the traced operation is the function itself.
// Returns the list of architectures that were successfully stored.
func storeScanResults(ctx context.Context, digest, scanGenerationID string, scanResults map[string]string, attempt, maxAttempts int) (successArchs []string, err error) {
	span, ctx := telemetry.StartSpan(ctx, "listener.external_image_scan.store_results")
	defer func() {
		if err != nil {
			span.SetTag("error", err)
		}
		span.Finish()
	}()

	for arch, scanResult := range scanResults {
		parsedResults, parseErr := image.ParseScanResultDetails(scanResult)
		if parseErr != nil {
			recordScanFailure(ctx, digest, arch, scanGenerationID, externalimage.NewScanFailureError(externalimage.ErrParseScanResult, fmt.Sprintf("failed to parse scan result: %s", parseErr.Error())), false, attempt, maxAttempts)
			continue
		}

		countsJSON, marshalErr := image.MarshalScanResultSummary(parsedResults)
		if marshalErr != nil {
			recordScanFailure(ctx, digest, arch, scanGenerationID, externalimage.NewScanFailureError(externalimage.ErrMarshalScanCounts, fmt.Sprintf("failed to marshal scan counts: %s", marshalErr.Error())), false, attempt, maxAttempts)
			continue
		}

		summaryJSON, marshalErr := json.Marshal(parsedResults)
		if marshalErr != nil {
			recordScanFailure(ctx, digest, arch, scanGenerationID, externalimage.NewScanFailureError(externalimage.ErrMarshalScanSummary, fmt.Sprintf("failed to marshal scan summary: %s", marshalErr.Error())), false, attempt, maxAttempts)
			continue
		}

		if setErr := externalimage.SetExternalImageScanStatus(ctx, externalimage.SetExternalImageScanStatusParams{
			Digest:               digest,
			Arch:                 arch,
			ScanGenerationID:     scanGenerationID,
			Status:               externalimage.ScanStatusSucceeded,
			ParsedResults:        string(countsJSON),
			ParsedResultsDetails: string(summaryJSON),
			RawResult:            scanResult,
		}); setErr != nil {
			recordScanFailure(ctx, digest, arch, scanGenerationID, externalimage.NewScanFailureError(externalimage.ErrSaveScanStatus, fmt.Sprintf("scan completed but failed to save results: %s", setErr.Error())), false, attempt, maxAttempts)
			continue
		}

		successArchs = append(successArchs, arch)
		logger.Info("stored scan result for architecture",
			zap.String("digest", digest),
			zap.String("arch", arch),
			zap.Int("attempt", attempt),
			zap.Int("max_attempts", maxAttempts))
	}
	if len(scanResults) > 0 && len(successArchs) == 0 {
		err = fmt.Errorf("failed to store scan results for any of %d architecture(s)", len(scanResults))
		return nil, err
	}
	return successArchs, nil
}

// HandleExternalImageScan processes an on-demand external image scan request
// from the external_image_scan work queue channel. It performs an idempotency
// check (discard if scanned within 4 hours) and then delegates to RunScanForDigest.
// Exported for integration testing.
func HandleExternalImageScan(ctx context.Context, payloadJSON string) error {
	p := types.ExternalImageScanPayload{}
	if err := json.Unmarshal([]byte(payloadJSON), &p); err != nil {
		return fmt.Errorf("failed to unmarshal external image scan payload: %w", err)
	}

	if p.Digest == "" {
		return fmt.Errorf("external image scan payload missing digest")
	}

	recent, err := externalimage.WasScannedRecently(ctx, p.Digest, 4*time.Hour)
	if err != nil {
		logger.Warn("failed to check scan recency, proceeding with scan",
			zap.String("digest", p.Digest),
			zap.Error(err))
	} else if recent {
		logger.Info("discarding external_image_scan message: scan completed within 4 hours",
			zap.String("digest", p.Digest))
		return nil
	}

	return RunScanForDigest(ctx, p.Digest)
}

// RunScanForDigest runs a security scan for a digest that already has SBOM data.
//
// In production, it enqueues an external_image_scan work item for builder-based
// dispatch. The work item is processed by HandleExternalImageScanOnBuilder which
// dispatches the scan to a builder VM, and the poller collects results.
//
// When a mock scan function is injected via WithMockScanExternalImage (used by
// integration tests), it falls back to the in-process scan path: sets status to
// running, calls the scan function, and stores results or failures synchronously.
// This allows integration tests to verify scan state transitions without builders.
//
// Exported for integration testing.
func RunScanForDigest(ctx context.Context, digest string) error {
	attempt, maxAttempts := GetAttemptInfo(ctx)

	// If a mock scan function is injected, use the in-process scan path.
	// This is used by integration tests that don't have builder VMs.
	if _, hasMock := ctx.Value(scanExternalImageFuncKey).(func(context.Context, string) (map[string]string, error)); hasMock {
		return runScanForDigestInProcess(ctx, digest, attempt, maxAttempts)
	}

	// Production: enqueue work item for builder-based dispatch.
	payload, err := json.Marshal(types.ExternalImageScanPayload{Digest: digest})
	if err != nil {
		return fmt.Errorf("failed to marshal scan payload: %w", err)
	}

	if err := persistence.EnqueueWork(ctx, "external_image_scan", string(payload)); err != nil {
		return fmt.Errorf("failed to enqueue external image scan: %w", err)
	}

	logger.Info("enqueued external image scan for digest",
		zap.String("digest", digest))

	return nil
}

// runScanForDigestInProcess runs the scan synchronously in-process using the
// scan function from context (real or mocked). This is the legacy path used
// by integration tests that inject mock scan functions.
func runScanForDigestInProcess(ctx context.Context, digest string, attempt, maxAttempts int) error {
	var storedSBOMs []extimgtypes.ExternalImageSBOM
	storedSBOMs, err := externalimage.GetExternalImageSBOMs(ctx, digest)
	if err != nil {
		return fmt.Errorf("failed to get SBOMs: %w", err)
	}
	if len(storedSBOMs) == 0 {
		return NewNonRetryableError(fmt.Errorf("RunScanForDigest called but no SBOMs found for digest %s", digest))
	}

	scanGenerationID, err := securerandom.Hex(24)
	if err != nil {
		return fmt.Errorf("failed to generate scan generation ID: %w", err)
	}

	for _, s := range storedSBOMs {
		if err := externalimage.SetScanStatusRunning(ctx, digest, s.Arch, scanGenerationID); err != nil {
			logger.Warn("failed to set scan status to running", zap.String("digest", digest), zap.String("arch", s.Arch), zap.Error(err), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts), zap.Bool("retryable", true))
		}
	}

	scanResults, err := getScanExternalImageFunc(ctx)(ctx, digest)
	if err != nil {
		storedSBOMsForFail, sbomErr := externalimage.GetExternalImageSBOMs(ctx, digest)
		if sbomErr != nil {
			return fmt.Errorf("failed to get SBOMs for recording scan failure: %w", sbomErr)
		}
		scanErr := externalimage.NewScanFailureError(externalimage.ErrScanExecutionFailed, err.Error())
		for _, s := range storedSBOMsForFail {
			recordScanFailure(ctx, digest, s.Arch, scanGenerationID, scanErr, false, attempt, maxAttempts)
		}
		return nil
	}

	successArchs, err := storeScanResults(ctx, digest, scanGenerationID, scanResults, attempt, maxAttempts)
	if err != nil {
		logger.Warn("all architectures failed to store scan results; failures recorded, not retrying",
			zap.String("digest", digest),
			zap.Int("architectures", len(scanResults)),
			zap.Error(err),
			zap.Int("attempt", attempt),
			zap.Int("max_attempts", maxAttempts))
		return nil
	}

	allExpectedArchsGotScanResults := true
	for _, sbom := range storedSBOMs {
		if _, hasResult := scanResults[sbom.Arch]; !hasResult {
			recordScanFailure(ctx, digest, sbom.Arch, scanGenerationID, externalimage.NewScanFailureError(externalimage.ErrNoScanResultForArch, fmt.Sprintf("scan did not return results for this architecture: %s", sbom.Arch)), false, attempt, maxAttempts)
			allExpectedArchsGotScanResults = false
		}
	}

	logger.Info("successfully completed scan",
		zap.String("digest", digest),
		zap.Int("architectures_scanned", len(scanResults)),
		zap.Int("attempt", attempt),
		zap.Int("max_attempts", maxAttempts))
	if len(storedSBOMs) > 0 && allExpectedArchsGotScanResults && len(successArchs) == len(scanResults) {
		telemetry.Increment(telemetry.MetricExternalImageScanSucceeded, []string{telemetry.TagChannelExternalImageScan})
	}

	return nil
}

// recordSBOMFailure records SBOM failure in the DB and increments the failed metric only for non-retryable failures.
func recordSBOMFailure(ctx context.Context, digest, arch string, reason error, retryable bool, attempt, maxAttempts int) {
	if recordErr := externalimage.SetSBOMStatusFailed(ctx, digest, arch, reason.Error()); recordErr != nil {
		logger.Warn("failed to record SBOM failure for digest", zap.String("digest", digest), zap.Error(recordErr), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts), zap.Bool("retryable", retryable))
	}
	if !retryable {
		telemetry.Increment(telemetry.MetricExternalImageSBOMFailed, []string{telemetry.TagChannelExternalImageSBOM, externalimage.ReasonForDatadogMetric(reason)})
	}
}

// recordScanFailure records scan failure in the DB and increments the failed metric only for non-retryable failures.
func recordScanFailure(ctx context.Context, digest, arch, scanGenerationID string, reason error, retryable bool, attempt, maxAttempts int) {
	logger.Warn("scan failed", zap.String("digest", digest), zap.String("arch", arch), zap.Error(reason), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts), zap.Bool("retryable", retryable))
	if recordErr := externalimage.SetExternalImageScanStatus(ctx, externalimage.SetExternalImageScanStatusParams{
		Digest:            digest,
		Arch:              arch,
		ScanGenerationID:  scanGenerationID,
		Status:            externalimage.ScanStatusFailed,
		ScanStatusMessage: reason.Error(),
	}); recordErr != nil {
		logger.Warn("failed to record scan failure", zap.String("digest", digest), zap.String("arch", arch), zap.Error(recordErr), zap.Int("attempt", attempt), zap.Int("max_attempts", maxAttempts), zap.Bool("retryable", retryable))
	}
	if !retryable {
		telemetry.Increment(telemetry.MetricExternalImageScanFailed, []string{telemetry.TagChannelExternalImageScan, externalimage.ReasonForDatadogMetric(reason)})
	}
}
