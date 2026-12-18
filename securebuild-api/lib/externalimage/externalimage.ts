import type { PoolClient } from 'pg';
import { TrackedExternalImage } from '../types/externalimage';
import { getDB, withTransaction } from '../data/db';
import { getParam } from '../data/param';
import { traceFunction } from '../observability/tracing';
import { parseUTCTimestamp } from '../utils/timestamp';
import { enqueueWork } from '../utils/queue';
import { getRawResult, getParsedResultsDetails, getScanResultObject, getSBOM } from './blobstore';
import type { ExternalImageArchitecture } from './registry';
import {
  adoptStoredSBOMPlatformStatuses,
  adoptTrackedSBOMPlatformStatuses,
} from './sbom-status';
import { decryptPassword, encryptPassword } from './credential-crypto';

export { decryptPassword, encryptPassword } from './credential-crypto';


export async function upsertExternalImage(
  registry: string,
  imageName: string,
  imageTag: string,
  digest: string,
  username: string | null,
  password: string | null,
  teamId: string,
  architectures: ExternalImageArchitecture[],
  platformsResolved: boolean,
  digestMonitoringEnabled = true,
): Promise<TrackedExternalImage> {
  try {
    const db = getDB(await getParam("DB_URI"))

    await withTransaction(db, async (client) => {
      const inFourHours = new Date(Date.now() + 1000 * 60 * 60 * 4)
      const query = `insert into external_image (registry, image_name, created_at) values ($1, $2, $3) on conflict (registry, image_name) do nothing`

      await client.query(query, [registry, imageName, new Date()])

      const queryTag = `insert into external_image_tag (registry, image_name, image_tag, created_at, last_submitted_at, digest, next_check_digest_at, next_scan_at) values ($1, $2, $3, $4, $4, $5, $6, $7) on conflict (registry, image_name, image_tag) do update set digest = $5, next_check_digest_at = $6, next_scan_at = $7, last_submitted_at = $4`
      await client.query(queryTag, [registry, imageName, imageTag, new Date(), digest, inFourHours, inFourHours])

      if (username && password) {
        let encryptedPassword: string | null = null;
        if (password) {
          encryptedPassword = await encryptPassword(password);
        }

        const query = `insert into external_image_credential (registry, image_name, username, password, created_at, team_id) values ($1, $2, $3, $4, $5, $6) on conflict (registry, image_name, team_id) do update set username = $3, password = $4`
        await client.query(query, [registry, imageName, username, encryptedPassword, new Date(), teamId])
      }

      const teamQuery = `insert into external_image_team (team_id, registry, image_name, image_tag, created_at, digest_monitoring_enabled) values ($1, $2, $3, $4, $5, $6) on conflict (team_id, registry, image_name, image_tag) do update set digest_monitoring_enabled = $6`
      await client.query(teamQuery, [teamId, registry, imageName, imageTag, new Date(), digestMonitoringEnabled])

      if (platformsResolved) {
        // Platform inventory records what registry descriptor discovery proved,
        // independently of whether SBOM or scan work is successfully enqueued.
        // An empty array is authoritative only when discovery completed but the
        // image did not expose a supported Linux architecture.
        const platformQuery = `
          insert into external_image_platform_inventory (digest, architectures, discovered_at)
          values ($1, $2::text[], $3)
          on conflict (digest) do update
          set architectures = excluded.architectures,
              discovered_at = excluded.discovered_at`
        await client.query(platformQuery, [digest, architectures, new Date()])
      }
    })

    // Initialize SBOM status as 'pending' to ensure it's immediately available via the API
    // Uses ON CONFLICT DO NOTHING so it's safe to call unconditionally
    // Non-critical: if this fails we still want to enqueue SBOM work and proceed.
    try {
      await initializeSBOMStatusPending(digest)
    } catch (err) {
      console.warn(`initializeSBOMStatusPending failed for digest ${digest}:`, err)
    }

    return getExternalImageForTeam(teamId, registry, imageName);

  } catch (err) {
    console.error(`upsertExternalImage error:`, err)
    throw new Error(`Failed to upsert external image: ${err instanceof Error ? err.message : 'Unknown error'}`)
  }
}

export async function listExternalImageTags(teamId: string, registry: string, imageName: string): Promise<string[]> {
  try {
    const db = getDB(await getParam("DB_URI"))

    const query = `select image_tag from external_image_team where team_id = $1 and image_name = $2 and registry = $3`
    const result = await db.query(query, [teamId, imageName, registry])

    return result.rows.map((row) => row.image_tag)
  } catch (err) {
    console.error(`listExternalImageTags error:`, err)
    throw new Error(`Failed to list external image tags: ${err instanceof Error ? err.message : 'Unknown error'}`)
  }
}

export async function listExternalImages(teamId: string): Promise<TrackedExternalImage[]> {
  try {
    const db = getDB(await getParam("DB_URI"));

    await adoptTrackedSBOMPlatformStatuses(db, teamId)

    // Listing query that gets all external images, their tags, and completion status
    // Uses EXISTS subqueries to check for completion status across all architectures
    // Also gets the SBOM status (priority: failed > generating > pending > succeeded) and scan status (priority: failed > running > queued > succeeded)
    // Note: is_scan_complete requires status='succeeded' to prevent showing stale data during rescans
    const query = `
      SELECT DISTINCT
        eteam.registry,
        eteam.image_name,
        eimg.created_at,
        etag.image_tag,
        etag.digest,
        etag.created_at,
        EXISTS(SELECT 1 FROM external_image_sbom esbom WHERE esbom.digest = etag.digest) as is_sbom_complete,
        EXISTS(SELECT 1 FROM external_image_scan escan WHERE escan.digest = etag.digest AND escan.status = 'succeeded') as is_scan_complete,
        COALESCE(
          (SELECT status FROM external_image_sbom_platform_status s
           WHERE s.digest = etag.digest AND s.arch = 'x86_64'),
          (SELECT status FROM external_image_sbom_status legacy
           WHERE legacy.digest = etag.digest),
          CASE WHEN EXISTS(
            SELECT 1 FROM external_image_sbom esbom
            WHERE esbom.digest = etag.digest AND esbom.arch = 'x86_64'
              AND esbom.is_in_object_store = true
          ) THEN 'succeeded' END
        ) as sbom_status,
        (
          SELECT CASE
            WHEN EXISTS(SELECT 1 FROM external_image_scan escan WHERE escan.digest = etag.digest AND escan.status = 'failed') THEN 'failed'
            WHEN EXISTS(SELECT 1 FROM external_image_scan escan WHERE escan.digest = etag.digest AND escan.status = 'running') THEN 'running'
            WHEN EXISTS(SELECT 1 FROM external_image_scan escan WHERE escan.digest = etag.digest AND escan.status = 'queued') THEN 'queued'
            WHEN EXISTS(SELECT 1 FROM external_image_scan escan WHERE escan.digest = etag.digest AND escan.status = 'succeeded') THEN 'succeeded'
            ELSE NULL
          END
        ) as scan_status
      FROM external_image_team eteam
        INNER JOIN external_image eimg ON eteam.registry = eimg.registry AND eteam.image_name = eimg.image_name
        LEFT JOIN external_image_tag etag ON eteam.registry = etag.registry AND eteam.image_name = etag.image_name AND eteam.image_tag = etag.image_tag
      WHERE eteam.team_id = $1
      ORDER BY eimg.created_at DESC, etag.created_at DESC
    `
    const result = await db.query(query, [teamId])

    // Group results by image (registry + image_name)
    const imageMap = new Map<string, TrackedExternalImage>()

    for (const row of result.rows) {
      const imageKey = `${row.registry}/${row.image_name}`

      if (!imageMap.has(imageKey)) {
        imageMap.set(imageKey, {
          registry: row.registry,
          imageName: row.image_name,
          imageTags: [],
          createdAt: row.created_at,
          hasX8664: false,
          hasArm64: false,
          tagCompletionStatus: {}
        })
      }

      // image_tag can be null because of the LEFT JOIN
      if (row.image_tag) {
        const image = imageMap.get(imageKey)!

        // Add tag if not already present
        if (!image.imageTags.includes(row.image_tag)) {
          image.imageTags.push(row.image_tag)
        }

        // Set completion status for this tag
        image.tagCompletionStatus[row.image_tag] = {
          digest: row.digest,
          isSbomComplete: row.is_sbom_complete,
          isScanComplete: row.is_scan_complete,
          isSignatureComplete: false,
          sbomStatus: row.sbom_status,
          scanStatus: row.scan_status
        }
      }
    }

    return Array.from(imageMap.values())
  } catch (err) {
    console.error(`listExternalImages error:`, err)
    throw new Error(`Failed to list external images: ${err instanceof Error ? err.message : 'Unknown error'}`)
  }
}


type PublishedScanResultRow = {
  is_in_object_store: boolean;
  selected_scan_generation_id?: string | null;
  raw_object_key?: string | null;
  details_object_key?: string | null;
};

function hasPublishedScanResult(row: PublishedScanResultRow): boolean {
  return Boolean(row.selected_scan_generation_id || row.is_in_object_store);
}

async function getPublishedScanResult(
  row: PublishedScanResultRow,
  digest: string,
  arch: string,
  format: 'raw' | 'parsed',
  signal?: AbortSignal,
): Promise<string | null> {
  if (!hasPublishedScanResult(row)) {
    return null;
  }

  if (row.selected_scan_generation_id) {
    const selectedKey = format === 'raw' ? row.raw_object_key : row.details_object_key;
    if (!selectedKey) {
      throw new Error(`Selected scan generation ${row.selected_scan_generation_id} has no ${format} object key for digest=${digest} arch=${arch}`);
    }
    return getScanResultObject(selectedKey, signal);
  }

  return format === 'raw'
    ? getRawResult(digest, arch, signal)
    : getParsedResultsDetails(digest, arch, signal);
}

const batchScanReadWorkers = 8;
const maxActiveBatchScanReads = 12;
const maxWaitingBatchScanReads = 96;
const batchScanReadTimeoutMs = 10_000;

export class BatchScanReadQueueFullError extends Error {
  constructor() {
    super('Scan read queue is full');
    this.name = 'BatchScanReadQueueFullError';
  }
}

let activeBatchScanReads = 0;
const waitingBatchScanReads = new Set<() => void>();

async function acquireBatchScanReadSlot(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (activeBatchScanReads < maxActiveBatchScanReads) {
    activeBatchScanReads++;
    return;
  }
  if (waitingBatchScanReads.size >= maxWaitingBatchScanReads) {
    throw new BatchScanReadQueueFullError();
  }
  await new Promise<void>((resolve, reject) => {
    const grantSlot = () => {
      signal.removeEventListener('abort', cancelWait);
      resolve();
    };
    const cancelWait = () => {
      waitingBatchScanReads.delete(grantSlot);
      reject(signal.reason);
    };
    waitingBatchScanReads.add(grantSlot);
    signal.addEventListener('abort', cancelWait, { once: true });
  });
}

function releaseBatchScanReadSlot(): void {
  const next = waitingBatchScanReads.values().next().value;
  if (next) {
    // Transfer the slot directly so another batch cannot take it first.
    waitingBatchScanReads.delete(next);
    next();
  } else {
    activeBatchScanReads--;
  }
}

async function getPublishedScanResultWithDeadline(
  row: PublishedScanResultRow & { digest: string },
  arch: string,
  format: 'raw' | 'parsed',
  requestSignal?: AbortSignal,
): Promise<string | null> {
  const controller = new AbortController();
  const signal = requestSignal ? AbortSignal.any([requestSignal, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Timed out reading scan object for digest=${row.digest} arch=${arch}`);
      controller.abort(error);
      reject(error);
    }, batchScanReadTimeoutMs);
  });

  try {
    // Bound the slot lifetime even if the underlying read stalls during cancellation.
    return await Promise.race([
      getPublishedScanResult(row, row.digest, arch, format, signal),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function getPublishedScanResults(
  rows: Array<PublishedScanResultRow & { digest: string }>,
  arch: string,
  format: 'raw' | 'parsed',
  requestSignal?: AbortSignal,
): Promise<Array<string | null>> {
  const results = new Array<string | null>(rows.length);
  const stopWaiting = new AbortController();
  const queueSignal = requestSignal ? AbortSignal.any([requestSignal, stopWaiting.signal]) : stopWaiting.signal;
  let nextIndex = 0;

  async function readNext(): Promise<void> {
    while (nextIndex < rows.length) {
      queueSignal.throwIfAborted();
      const index = nextIndex++;
      const row = rows[index];
      if (!hasPublishedScanResult(row)) {
        results[index] = null;
        continue;
      }
      let acquired = false;
      try {
        await acquireBatchScanReadSlot(queueSignal);
        acquired = true;
        queueSignal.throwIfAborted();
        results[index] = await getPublishedScanResultWithDeadline(row, arch, format, requestSignal);
      } catch (error) {
        stopWaiting.abort(error);
        throw error;
      } finally {
        if (acquired) releaseBatchScanReadSlot();
      }
    }
  }

  // Reject on the first error and remove this batch's queued workers. Reads
  // already in progress release their slots when they settle.
  await Promise.all(Array.from({ length: Math.min(rows.length, batchScanReadWorkers) }, readNext));
  requestSignal?.throwIfAborted();
  return results;
}

/**
 * Get stored credentials for an external image from the database.
 * Returns decrypted credentials if found, or null if no credentials exist.
 *
 * @param teamId - The team ID to filter credentials by (prevents cross-team access)
 * @param registry - The registry (e.g., "docker.io", "ghcr.io")
 * @param imageName - The image name (e.g., "library/nginx")
 */
export async function getExternalImageCredentials(teamId: string, registry: string, imageName: string): Promise<{ username: string, password: string } | null> {
  const db = getDB(await getParam("DB_URI"))

  const query = `
    SELECT username, password
    FROM external_image_credential
    WHERE team_id = $1 AND registry = $2 AND image_name = $3
    LIMIT 1
  `
  const result = await db.query(query, [teamId, registry, imageName])

  if (result.rows.length === 0 || !result.rows[0].username || !result.rows[0].password) {
    return null
  }

  const decryptedPassword = await decryptPassword(result.rows[0].password)

  return {
    username: result.rows[0].username,
    password: decryptedPassword,
  }
}

export const getExternalImageSBOM = traceFunction('lib.externalimage.getExternalImageSBOM', async (digest: string, arch?: ExternalImageArchitecture): Promise<{ sbom: string, source: string } | null> => {
  try {
    const db = getDB(await getParam("DB_URI"))

    await adoptStoredSBOMPlatformStatuses(db, digest)

    // Preserve the legacy x86_64-first fallback when no architecture is
    // requested. An explicit architecture must never fall back to a sibling
    // platform because callers use it to keep scans and SBOMs in the same scope.
    const architectureFilter = arch ? 'and esbom.arch = $2' : ''
    const architectureOrder = arch ? '' : "order by case when esbom.arch = 'x86_64' then 0 else 1 end, esbom.arch"
    const query = `
      select esbom.arch, esbom.source, esbom.is_in_object_store,
             status.status as sbom_status
      from external_image_sbom esbom
      left join external_image_sbom_platform_status status on status.digest = esbom.digest and status.arch = esbom.arch
      where esbom.digest = $1
        and esbom.is_in_object_store = true
        and status.status = 'succeeded'
        ${architectureFilter}
      ${architectureOrder}
      limit 1
    `
    const result = await db.query(query, arch ? [digest, arch] : [digest])

    if (result.rows.length === 0) {
      return null
    }

    const row = result.rows[0]
    let sbom = ''
    if (row.sbom_status === 'succeeded' && row.is_in_object_store) {
      try {
        sbom = await getSBOM(digest, row.arch)
      } catch (err) {
        throw new Error(`getExternalImageSBOM: failed to fetch sbom blob for digest=${digest} arch=${row.arch}: ${err}`)
      }
    }

    return {
      sbom,
      source: row.source,
    }
  } catch (err) {
    console.error(`getExternalImageSBOM error:`, err)
    throw err;
  }
},
  {
    getTags: (digest: string, arch?: ExternalImageArchitecture) => ({
      'args.digest': digest,
      'args.arch': arch,
    })
  })

/**
 * Gets the digest for a specific tag of an external image.
 * This is used when you need the exact digest for a particular tag,
 * rather than the most recently created tag's digest.
 *
 * @param teamId - The team ID to validate access against
 * @param registry - The registry hostname (e.g., "index.docker.io")
 * @param imageName - The image name (e.g., "library/busybox")
 * @param imageTag - The specific tag (e.g., "musl", "1.30")
 * @returns The digest for the specific tag, or null if not found
 */
export const getExternalImageDigestForTag = traceFunction('lib.externalimage.getExternalImageDigestForTag', async (teamId: string, registry: string, imageName: string, imageTag: string): Promise<string | null> => {
  try {
    const db = getDB(await getParam("DB_URI"))

    const query = `select t.digest
      from external_image_tag t
      inner join external_image_team et on et.team_id = $1 and et.registry = t.registry and et.image_name = t.image_name and et.image_tag = t.image_tag
      where t.registry = $2 and t.image_name = $3 and t.image_tag = $4`
    const result = await db.query(query, [teamId, registry, imageName, imageTag])

    if (result.rows.length === 0) {
      return null
    }

    return result.rows[0].digest
  } catch (err) {
    console.error(`getExternalImageDigestForTag error:`, err)
    throw err;
  }
},
  {
    getTags: (teamId: string, registry: string, imageName: string, imageTag: string) => ({
      'args.team_id': teamId,
      'args.registry': registry,
      'args.image_name': imageName,
      'args.image_tag': imageTag,
    })
  });

/**
 * Verify if a team has access to a specific digest.
 * This checks if the digest belongs to any image tag that the team has tracked.
 * @param teamId - The team ID to validate access
 * @param digest - The digest to check
 * @returns true if the team has access to this digest, false otherwise
 */
export const teamOwnsDigest = traceFunction('lib.externalimage.teamOwnsDigest', async (teamId: string, digest: string): Promise<boolean> => {
  try {
    const db = getDB(await getParam("DB_URI"))

    // Check if the digest belongs to any tag that the team has access to
    const query = `select 1
      from external_image_tag t
      inner join external_image_team et on et.team_id = $1 and et.registry = t.registry and et.image_name = t.image_name and et.image_tag = t.image_tag
      where t.digest = $2
      limit 1`
    const result = await db.query(query, [teamId, digest])

    return result.rows.length > 0
  } catch (err) {
    console.error(`teamOwnsDigest error:`, err)
    throw err;
  }
},
  {
    getTags: (teamId: string, digest: string) => ({
      'args.team_id': teamId,
      'args.digest': digest,
    })
  });

export type ExternalImageScanData = {
  scanResult: string | null
  scanCreatedAt: string
  digestFirstSeenAt: string | null
  imageSizeBytes: number
  status: string
  scanStatusMessage: string | null
  scanStatusUpdatedAt: Date | null
  scanAttemptedAt: Date | null
  scanCompletedAt: Date | null
  updatedAt: Date | null
  imageDigest: string | null
}

/**
 * Unified function to retrieve scan results with scan status metadata.
 * Uses LEFT JOIN with external_image_sbom so scan rows are visible even when
 * no SBOM row exists yet (e.g. race conditions, data integrity issues), ensuring
 * status-checking code sees queued/running scans and does not allow duplicate enqueues.
 *
 * @param digest - The image digest
 * @param arch - The architecture (x86_64 or aarch64)
 * @param format - The format: 'raw' for raw_result or 'parsed' for parsed_results_details
 * @returns Scan result with metadata including scan status fields; SBOM-derived fields may be null when no SBOM row exists. Throws on failure.
 */
export const getExternalImageScan = traceFunction('lib.externalimage.getExternalImageScan', async (digest: string, arch: string, format: 'raw' | 'parsed'): Promise<ExternalImageScanData | null> => {
  try {
    const db = getDB(await getParam("DB_URI"))

    // Query metadata only — blob content is fetched from object store
    const query = `select escan.is_in_object_store, escan.selected_scan_generation_id,
      generation.raw_object_key, generation.details_object_key,
      escan.created_at as scan_created_at, esbom.created_at as sbom_created_at, esbom.image_size_bytes as image_size_bytes,
      escan.status, escan.scan_status_message, escan.scan_status_updated_at, escan.scan_attempted_at,
      esbom.last_security_scanned_at as scan_completed_at, escan.updated_at, esbom.image_digest
      from external_image_scan escan
      left join external_image_scan_generation generation
        on generation.generation_id = escan.selected_scan_generation_id
        and generation.digest = escan.digest
        and generation.arch = escan.arch
      left join external_image_sbom esbom on escan.digest = esbom.digest and escan.arch = esbom.arch
      where escan.digest = $1 and escan.arch = $2`

    const result = await db.query(query, [digest, arch])

    if (result.rows.length === 0) {
      return null
    }

    const row = result.rows[0]

    // is_in_object_store records whether a completed result is available. A
    // subsequent rescan may move status back to queued/running/failed while
    // preserving that previous result, so status must not gate blob reads.
    const scanResult = await getPublishedScanResult(row, digest, arch, format)

    return {
      scanResult,
      scanCreatedAt: row.scan_created_at,
      digestFirstSeenAt: row.sbom_created_at ?? null,
      imageSizeBytes: row.image_size_bytes != null ? parseInt(String(row.image_size_bytes), 10) : 0,
      status: row.status,
      scanStatusMessage: row.scan_status_message,
      scanStatusUpdatedAt: row.scan_status_updated_at,
      scanAttemptedAt: row.scan_attempted_at,
      scanCompletedAt: row.scan_completed_at,
      updatedAt: row.updated_at,
      imageDigest: row.image_digest ?? null,
    }
  } catch (err) {
    console.error(`getExternalImageScan error:`, err)
    throw new Error('Failed to retrieve scan results.')
  }
},
  {
    getTags: (digest: string, arch: string, format: 'raw' | 'parsed') => ({
      'args.digest': digest,
      'args.arch': arch,
      'args.format': format,
    })
  });


export const getExternalImageSbom = traceFunction('lib.externalimage.getExternalImageSbom', async (digest: string): Promise<string | null> => {
  try {
    const db = getDB(await getParam("DB_URI"))

    await adoptStoredSBOMPlatformStatuses(db, digest)

    // Legacy callers prefer x86_64 and fall back to another usable platform.
    const query = `
      select esbom.arch, esbom.is_in_object_store,
             status.status as sbom_status
      from external_image_sbom esbom
      left join external_image_sbom_platform_status status on status.digest = esbom.digest and status.arch = esbom.arch
      where esbom.digest = $1
        and esbom.is_in_object_store = true
        and status.status = 'succeeded'
      order by case when esbom.arch = 'x86_64' then 0 else 1 end, esbom.arch
      limit 1
    `
    const result = await db.query(query, [digest])

    if (result.rows.length === 0) {
      return null
    }

    const row = result.rows[0]
    if (row.sbom_status !== 'succeeded' || !row.is_in_object_store) {
      return null
    }

    try {
      return await getSBOM(digest, row.arch)
    } catch (err) {
      throw new Error(`getExternalImageSbom: failed to fetch sbom blob for digest=${digest} arch=${row.arch}: ${err}`)
    }
  } catch (err) {
    console.error(`getExternalImageSbom error:`, err)
    throw err;
  }
},
  {
    getTags: (digest: string) => ({
      'args.digest': digest,
    })
  })

export async function unlinkExternalImage(teamId: string, registry: string, imageName: string) {
  console.log(`unlinkExternalImage: ${teamId} ${registry} ${imageName}`)
  try {
    const db = getDB(await getParam("DB_URI"))

    const query = `delete from external_image_team where team_id = $1 and registry = $2 and image_name = $3`
    await db.query(query, [teamId, registry, imageName])
  } catch (err) {
    console.error(`unlinkExternalImage error:`, err)
    throw err;
  }
}

export async function getExternalImageForTeam(teamId: string, registry: string, imageName: string): Promise<TrackedExternalImage> {
  console.log(`getExternalImageForTeam: ${registry} ${imageName} ${teamId}`)
  try {
    const db = getDB(await getParam("DB_URI"))

    await adoptTrackedSBOMPlatformStatuses(db, teamId, registry, imageName)

    // Listing query that gets image info, all tags, and completion status by registry, imageName, and imageTag
    // Also gets the SBOM status (priority: failed > generating > pending > succeeded) and scan status (priority: failed > running > queued > succeeded)
    // Note: is_scan_complete requires status='succeeded' to prevent showing stale data during rescans
    const query = `
      SELECT DISTINCT
        eteam.registry,
        eteam.image_name,
        eimg.created_at,
        etag.image_tag,
        etag.digest,
        etag.created_at,
        EXISTS(SELECT 1 FROM external_image_sbom esbom WHERE esbom.digest = etag.digest) as is_sbom_complete,
        EXISTS(SELECT 1 FROM external_image_scan escan WHERE escan.digest = etag.digest AND escan.status = 'succeeded') as is_scan_complete,
        COALESCE(
          (SELECT status FROM external_image_sbom_platform_status s
           WHERE s.digest = etag.digest AND s.arch = 'x86_64'),
          (SELECT status FROM external_image_sbom_status legacy
           WHERE legacy.digest = etag.digest),
          CASE WHEN EXISTS(
            SELECT 1 FROM external_image_sbom esbom
            WHERE esbom.digest = etag.digest AND esbom.arch = 'x86_64'
              AND esbom.is_in_object_store = true
          ) THEN 'succeeded' END
        ) as sbom_status,
        (
          SELECT CASE
            WHEN EXISTS(SELECT 1 FROM external_image_scan escan WHERE escan.digest = etag.digest AND escan.status = 'failed') THEN 'failed'
            WHEN EXISTS(SELECT 1 FROM external_image_scan escan WHERE escan.digest = etag.digest AND escan.status = 'running') THEN 'running'
            WHEN EXISTS(SELECT 1 FROM external_image_scan escan WHERE escan.digest = etag.digest AND escan.status = 'queued') THEN 'queued'
            WHEN EXISTS(SELECT 1 FROM external_image_scan escan WHERE escan.digest = etag.digest AND escan.status = 'succeeded') THEN 'succeeded'
            ELSE NULL
          END
        ) as scan_status
      FROM external_image_tag etag
        INNER JOIN external_image_team eteam ON etag.registry = eteam.registry
          AND etag.image_name = eteam.image_name
          AND etag.image_tag = eteam.image_tag
        INNER JOIN external_image eimg ON etag.registry = eimg.registry AND etag.image_name = eimg.image_name
      WHERE etag.registry = $1 AND etag.image_name = $2 AND eteam.team_id = $3
      ORDER BY etag.created_at DESC
    `
    const result = await db.query(query, [registry, imageName, teamId])

    if (result.rows.length === 0) {
      throw new Error(`External image not found for ${registry}/${imageName}`)
    }

    // Build the image object from the first row (all rows have same registry/image_name/created_at)
    const firstRow = result.rows[0]
    const image: TrackedExternalImage = {
      registry: firstRow.registry,
      imageName: firstRow.image_name,
      imageTags: [],
      createdAt: firstRow.created_at,
      hasX8664: false,
      hasArm64: false,
      tagCompletionStatus: {}
    }

    // Process all rows to build tags and completion status
    for (const row of result.rows) {
      // Add tag if not already present
      if (!image.imageTags.includes(row.image_tag)) {
        image.imageTags.push(row.image_tag)
      }

      // Set completion status for this tag
      image.tagCompletionStatus[row.image_tag] = {
        digest: row.digest,
        isSbomComplete: row.is_sbom_complete,
        isScanComplete: row.is_scan_complete,
        isSignatureComplete: false,
        sbomStatus: row.sbom_status,
        scanStatus: row.scan_status
      }
    }

    return image
  } catch (err) {
    console.error(`getExternalImageForTeam error:`, err)
    throw err;
  }
}

export async function getExternalImageLastScannedAt(digest: string): Promise<string | null> {
  try {
    const db = getDB(await getParam("DB_URI"))

    // This timestamp advances only after a usable result is stored. A later
    // failed attempt changes scan status without making the old result newer.
    const query = `select max(last_security_scanned_at) as last_scanned_at from external_image_sbom where digest = $1`
    const result = await db.query(query, [digest])

    if (result.rows.length === 0 || !result.rows[0].last_scanned_at) {
      return null
    }

    const parsedDate = parseUTCTimestamp(result.rows[0].last_scanned_at);
    if (!parsedDate || isNaN(parsedDate.getTime())) {
      console.warn(`Invalid timestamp value for digest ${digest}: ${result.rows[0].last_scanned_at}`);
      return null;
    }
    return parsedDate.toISOString()
  } catch (err) {
    console.error(`getExternalImageLastScannedAt error:`, err)
    throw err;
  }
}

export async function getExternalImagePlatforms(digest: string): Promise<string[]> {
  try {
    const db = getDB(await getParam("DB_URI"))

    const inventoryResult = await db.query(
      `select architectures from external_image_platform_inventory where digest = $1`,
      [digest],
    )

    // Preserve the existing status response for images tracked before platform
    // inventory existed. The new batch endpoint does not use this fallback: it
    // reports legacy rows as unresolved rather than treating scan completion as
    // authoritative platform metadata.
    let architectures: string[]
    if (inventoryResult.rows.length > 0) {
      architectures = inventoryResult.rows[0].architectures
    } else {
      const legacyResult = await db.query(
        `select distinct arch from external_image_scan where digest = $1 order by arch`,
        [digest],
      )
      architectures = legacyResult.rows.map((row) => row.arch)
    }

    const platforms = architectures.map((arch) => {
      if (arch === 'x86_64') {
        return 'linux/amd64'
      } else if (arch === 'aarch64') {
        return 'linux/arm64'
      } else {
        return `linux/${arch}`
      }
    })

    return platforms
  } catch (err) {
    console.error(`getExternalImagePlatforms error:`, err)
    throw err;
  }
}

export interface BatchExternalImagePlatformInventoryResult {
  digest: string;
  architectures: ExternalImageArchitecture[];
  hasAccess: boolean;
  resolved: boolean;
}

/**
 * Reads descriptor-discovered platform inventory for multiple digests while
 * preserving team ownership independently from metadata availability.
 */
export const getBatchExternalImagePlatformInventory = traceFunction(
  'lib.externalimage.getBatchExternalImagePlatformInventory',
  async (
    teamId: string,
    digests: string[],
  ): Promise<Map<string, BatchExternalImagePlatformInventoryResult>> => {
    const resultMap = new Map<string, BatchExternalImagePlatformInventoryResult>()
    if (digests.length === 0) {
      return resultMap
    }

    const db = getDB(await getParam('DB_URI'))
    const query = `
      SELECT
        requested.digest,
        COALESCE(inventory.architectures, ARRAY[]::text[]) AS architectures,
        (owned.digest IS NOT NULL) AS has_access,
        (inventory.digest IS NOT NULL AND owned.digest IS NOT NULL) AS resolved
      FROM unnest($2::text[]) AS requested(digest)
      LEFT JOIN (
        SELECT DISTINCT etag.digest
        FROM external_image_tag etag
        INNER JOIN external_image_team eteam
          ON eteam.team_id = $1
          AND eteam.registry = etag.registry
          AND eteam.image_name = etag.image_name
          AND eteam.image_tag = etag.image_tag
        WHERE etag.digest = ANY($2)
      ) owned ON owned.digest = requested.digest
      LEFT JOIN external_image_platform_inventory inventory
        ON inventory.digest = requested.digest
        AND owned.digest IS NOT NULL`

    const result = await db.query(query, [teamId, digests])
    for (const row of result.rows) {
      resultMap.set(row.digest, {
        digest: row.digest,
        architectures: row.architectures as ExternalImageArchitecture[],
        hasAccess: row.has_access === true,
        resolved: row.resolved === true,
      })
    }
    return resultMap
  },
  {
    getTags: (teamId: string, digests: string[]) => ({
      'args.team_id': teamId,
      'args.digests.length': digests.length,
    }),
  },
)

// SBOM and Scan status types and functions
/**
 * SBOM status represents the state of SBOM generation for an external image.
 * Tracked separately per architecture in external_image_sbom_platform_status.
 *
 * Status progression:
 * 1. pending: Image tracked, SBOM generation job not yet started
 * 2. generating: SBOM generation in progress (downloading from registry)
 * 3. succeeded: SBOM generated successfully
 * 4. failed: SBOM generation failed (see statusMessage for details)
 */
export type SBOMStatus = 'pending' | 'generating' | 'succeeded' | 'failed'

/**
 * Scan status represents the state of vulnerability scanning for an external image.
 * Tracked in the external_image_scan table. Scan can only start after SBOM generation succeeds.
 *
 * Status progression:
 * 1. queued: SBOM generated, waiting for vulnerability scan to start
 * 2. running: Vulnerability scan actively executing
 * 3. succeeded: Scan completed successfully with results
 * 4. failed: Scan failed with error (see scanStatusMessage for details)
 */
export type ScanStatus = 'unknown' | 'queued' | 'running' | 'succeeded' | 'failed'

export interface ScanStatusEntry {
  digest: string
  arch: string
  status: ScanStatus
  scanStatusMessage: string | null
  createdAt: Date
  updatedAt: Date | null
  scanAttemptedAt: Date | null
  scanCompletedAt: Date | null
  scanStatusUpdatedAt: Date | null
  imageDigest: string | null  // per-architecture manifest digest (from SBOM table)
}

export interface SBOMStatusEntry {
  digest: string
  arch: string
  status: SBOMStatus
  statusMessage: string | null
  createdAt: Date
  updatedAt: Date | null
  statusUpdatedAt: Date | null
}

/**
 * Reset scan status to queued for a digest.
 * This clears the scan_status_message and sets status to 'queued' so a rescan can run.
 * Note: scan_attempted_at is set when the scan actually starts (SetScanStatusRunning in Go).
 *
 * @param digest - The image digest to reset scan status for
 */
export async function resetScanStatus(digest: string): Promise<void> {
  const db = getDB(await getParam("DB_URI"))
  const now = new Date()

  // Only reset scan status for architectures that have SBOMs
  // This prevents resetting status for architectures the image doesn't support
  const resetQuery = `
    UPDATE external_image_scan eis
    SET scan_status_message = NULL, status = 'queued', updated_at = $2, scan_status_updated_at = $2
    WHERE eis.digest = $1
      AND EXISTS (
        SELECT 1 FROM external_image_sbom esbom
        WHERE esbom.digest = eis.digest AND esbom.arch = eis.arch
      )
  `
  await db.query(resetQuery, [digest, now])
}

/**
 * Initialize SBOM status as 'pending' for a digest.
 * Uses ON CONFLICT DO NOTHING to avoid overwriting existing status.
 * This should be called when an image is first tracked and SBOM work is enqueued.
 *
 * @param digest - The image digest to initialize status for
 */
export async function initializeSBOMStatusPending(digest: string): Promise<void> {
  const db = getDB(await getParam("DB_URI"))
  const now = new Date()

  const query = `
    INSERT INTO external_image_sbom_status (digest, created_at, status, updated_at, status_updated_at)
    VALUES ($1, $2, 'pending', $2, $2)
    ON CONFLICT (digest) DO NOTHING
  `

  await db.query(query, [digest, now])
}

/**
 * Get the SBOM status for one digest and architecture.
 *
 * @param digest - The image digest to check
 * @returns SBOM status entry or null if not found
 */
export async function getSBOMStatus(digest: string, arch = 'x86_64'): Promise<SBOMStatusEntry | null> {
  const db = getDB(await getParam("DB_URI"))

  await adoptStoredSBOMPlatformStatuses(db, digest)

  const query = `
    SELECT digest, arch, status, status_message, created_at, updated_at, status_updated_at
    FROM external_image_sbom_platform_status
    WHERE digest = $1 AND arch = $2
    UNION ALL
    SELECT digest, $2 AS arch, status, status_message, created_at, updated_at, status_updated_at
    FROM external_image_sbom_status legacy
    WHERE digest = $1 AND $2 = 'x86_64'
      AND NOT EXISTS (
        SELECT 1 FROM external_image_sbom_platform_status
        WHERE digest = $1 AND arch = $2
      )
    LIMIT 1
  `

  const result = await db.query(query, [digest, arch])

  if (result.rows.length === 0) {
    return null
  }

  const row = result.rows[0]
  return {
    digest: row.digest,
    arch: row.arch,
    status: row.status as SBOMStatus,
    statusMessage: row.status_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    statusUpdatedAt: row.status_updated_at,
  }
}

export async function getSBOMStatuses(digest: string): Promise<SBOMStatusEntry[]> {
  const db = getDB(await getParam("DB_URI"))
  await adoptStoredSBOMPlatformStatuses(db, digest)
  const result = await db.query(`
    WITH platform_status AS (
      SELECT digest, arch, status, status_message, created_at, updated_at, status_updated_at
      FROM external_image_sbom_platform_status
      WHERE digest = $1
    )
    SELECT * FROM platform_status
    UNION ALL
    SELECT legacy.digest, 'x86_64' AS arch, legacy.status, legacy.status_message,
           legacy.created_at, legacy.updated_at, legacy.status_updated_at
    FROM external_image_sbom_status legacy
    WHERE legacy.digest = $1
      AND NOT EXISTS (SELECT 1 FROM platform_status WHERE arch = 'x86_64')
    ORDER BY arch
  `, [digest])
  return result.rows.map(row => ({
    digest: row.digest,
    arch: row.arch,
    status: row.status as SBOMStatus,
    statusMessage: row.status_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    statusUpdatedAt: row.status_updated_at,
  }))
}

/**
 * Get the earliest scan_attempted_at timestamp for a digest.
 *
 * @param digest - The image digest to check
 * @returns The earliest scan_attempted_at timestamp, or null if not found
 */
export async function getScanAttemptedAt(digest: string): Promise<Date | null> {
  const db = getDB(await getParam("DB_URI"))

  const query = `
    SELECT MIN(scan_attempted_at) as scan_attempted_at
    FROM external_image_scan
    WHERE digest = $1
  `
  const result = await db.query(query, [digest])

  if (result.rows.length === 0 || !result.rows[0].scan_attempted_at) {
    return null
  }

  return result.rows[0].scan_attempted_at
}

export interface ImageRefTag {
  registry: string;
  repository: string;
  tag: string;
}

export interface BatchScanResult {
  digest: string;
  scanResult: string | null;
  scanCreatedAt: string | null;
  scanCompletedAt: string | null;
  digestFirstSeenAt: string | null;
  imageSizeBytes: number;
  hasAccess: boolean;
  scanStatus: string | null;
  scanStatusMessage: string | null;
  scanStatusUpdatedAt: string | null;
  sbomStatus: string | null;
  sbomStatusMessage: string | null;
  sbomStatusUpdatedAt: string | null;
}

export interface BatchScanSummaryResult {
  digest: string;
  parsedResults: string | null;
  isInObjectStore: boolean;
  scanCompletedAt: string | null;
  digestFirstSeenAt: string | null;
  imageSizeBytes: number;
  hasAccess: boolean;
  scanStatus: string | null;
  scanStatusMessage: string | null;
  scanStatusUpdatedAt: string | null;
  sbomStatus: string | null;
  sbomStatusMessage: string | null;
  sbomStatusUpdatedAt: string | null;
}

export interface BatchSbomResult {
  digest: string;
  arch: ExternalImageArchitecture | null;
  sbom: string | null;
  source: string | null;
  sbomCreatedAt: string | null;
  imageSizeBytes: number;
  hasAccess: boolean;
}

/**
 * Batch query to get scan results for multiple image digests.
 * Only returns results for digests owned by the given team (via
 * external_image_team join on external_image_tag).
 *
 * @param teamId - Team ID for access validation
 * @param digests - Array of image digests to query
 * @param arch - Target architecture (x86_64 or aarch64)
 * @param format - Scan result format ('raw' or 'parsed')
 * @param signal - Cancels queued and active object reads when the caller disconnects
 * @returns Map of digest to BatchScanResult (includes scan data, metadata, and access status)
 */
export const getBatchExternalImageScans = traceFunction('lib.externalimage.getBatchExternalImageScans', async (
  teamId: string,
  digests: string[],
  arch: string,
  format: 'raw' | 'parsed',
  signal?: AbortSignal,
): Promise<Map<string, BatchScanResult>> => {
  try {
    signal?.throwIfAborted();
    const db = getDB(await getParam("DB_URI"))

    if (digests.length === 0) {
      return new Map()
    }

    // Phase 0: Determine which of the requested digests the team owns.
    // This must be checked from external_image_tag + external_image_team directly,
    // not inferred from scan query results — a digest the team owns may have no
    // scan row yet (SBOM still pending/generating).
    const ownershipQuery = `
      SELECT DISTINCT etag.digest
      FROM external_image_tag etag
        INNER JOIN external_image_team eteam
          ON eteam.team_id = $1
          AND eteam.registry = etag.registry
          AND eteam.image_name = etag.image_name
          AND eteam.image_tag = etag.image_tag
      WHERE etag.digest = ANY($2)
    `
    const ownershipResult = await db.query(ownershipQuery, [teamId, digests])
    signal?.throwIfAborted();
    const ownedDigests = new Set(ownershipResult.rows.map((r: { digest: string }) => r.digest))

    // Build a map of "digest" -> scan result
    const resultMap = new Map<string, BatchScanResult>()

    // Phase 1: Get scan metadata (no blob column) for owned digests only
    const ownedDigestList = [...ownedDigests]
    if (ownedDigestList.length > 0) {
      await adoptStoredSBOMPlatformStatuses(db, ownedDigestList)
      signal?.throwIfAborted();

      const scanQuery = `
        SELECT
          escan.digest,
          escan.is_in_object_store,
          escan.selected_scan_generation_id,
          generation.raw_object_key,
          generation.details_object_key,
          escan.created_at as scan_created_at,
          esbom.last_security_scanned_at as scan_completed_at,
          esbom.created_at as digest_first_seen_at,
          esbom.image_size_bytes,
          escan.status as scan_status,
          escan.scan_status_message as scan_status_message,
          escan.scan_status_updated_at as scan_status_updated_at,
          COALESCE(esbom_status.status, legacy_sbom_status.status) as sbom_status,
          COALESCE(esbom_status.status_message, legacy_sbom_status.status_message) as sbom_status_message,
          COALESCE(esbom_status.status_updated_at, legacy_sbom_status.status_updated_at) as sbom_status_updated_at
        FROM external_image_scan escan
          LEFT JOIN external_image_scan_generation generation
            ON generation.generation_id = escan.selected_scan_generation_id
            AND generation.digest = escan.digest
            AND generation.arch = escan.arch
          LEFT JOIN external_image_sbom esbom
            ON esbom.digest = escan.digest
            AND esbom.arch = escan.arch
          LEFT JOIN external_image_sbom_platform_status esbom_status
            ON esbom_status.digest = escan.digest AND esbom_status.arch = escan.arch
          LEFT JOIN external_image_sbom_status legacy_sbom_status
            ON legacy_sbom_status.digest = escan.digest AND escan.arch = 'x86_64'
        WHERE
          escan.arch = $1
          AND escan.digest = ANY($2)
      `

      const scanResult = await db.query(scanQuery, [arch, ownedDigestList])

      // Process scan results. A queued/running/failed rescan may still have a
      // result from the previous successful scan in object storage.
      const scanResultBlobs = await getPublishedScanResults(scanResult.rows, arch, format, signal)
      for (const [index, row] of scanResult.rows.entries()) {
        resultMap.set(row.digest, {
          digest: row.digest,
          scanResult: scanResultBlobs[index],
          scanCreatedAt: row.scan_created_at,
          scanCompletedAt: row.scan_completed_at,
          digestFirstSeenAt: row.digest_first_seen_at,
          imageSizeBytes: parseInt(row.image_size_bytes || '0'),
          hasAccess: true,
          scanStatus: row.scan_status,
          scanStatusMessage: row.scan_status_message,
          scanStatusUpdatedAt: row.scan_status_updated_at,
          sbomStatus: row.sbom_status,
          sbomStatusMessage: row.sbom_status_message,
          sbomStatusUpdatedAt: row.sbom_status_updated_at,
        })
      }
    }

    // Phase 2: Get SBOM status for owned digests that don't have scan entries yet (pending/generating SBOM)
    const ownedDigestsWithoutScans = ownedDigestList.filter(d => !resultMap.has(d))
    if (ownedDigestsWithoutScans.length > 0) {
      const sbomStatusQuery = `
        WITH platform_status AS (
          SELECT
            esbom_status.digest,
            esbom_status.status as sbom_status,
            esbom_status.status_message as sbom_status_message,
            esbom_status.status_updated_at as sbom_status_updated_at
          FROM external_image_sbom_platform_status esbom_status
          WHERE esbom_status.digest = ANY($1) AND esbom_status.arch = $2
        )
        SELECT * FROM platform_status
        UNION ALL
        SELECT
          esbom_status.digest,
          esbom_status.status as sbom_status,
          esbom_status.status_message as sbom_status_message,
          esbom_status.status_updated_at as sbom_status_updated_at
        FROM external_image_sbom_status esbom_status
        WHERE
          esbom_status.digest = ANY($1) AND $2 = 'x86_64'
          AND NOT EXISTS (
            SELECT 1 FROM platform_status WHERE platform_status.digest = esbom_status.digest
          )
      `
      const sbomStatusResult = await db.query(sbomStatusQuery, [ownedDigestsWithoutScans, arch])

      // Add SBOM status entries for digests without scan data yet
      for (const row of sbomStatusResult.rows) {
        resultMap.set(row.digest, {
          digest: row.digest,
          scanResult: null,
          scanCreatedAt: null,
          scanCompletedAt: null,
          digestFirstSeenAt: null,
          imageSizeBytes: 0,
          hasAccess: true,
          scanStatus: null,
          scanStatusMessage: null,
          scanStatusUpdatedAt: null,
          sbomStatus: row.sbom_status,
          sbomStatusMessage: row.sbom_status_message,
          sbomStatusUpdatedAt: row.sbom_status_updated_at,
        })
      }
    }

    // Preserve ownership independently from result availability. An owned
    // digest may not have data for the requested architecture yet.
    for (const digest of digests) {
      if (!resultMap.has(digest)) {
        resultMap.set(digest, {
          digest: digest,
          scanResult: null,
          scanCreatedAt: null,
          scanCompletedAt: null,
          digestFirstSeenAt: null,
          imageSizeBytes: 0,
          hasAccess: ownedDigests.has(digest),
          scanStatus: null,
          scanStatusMessage: null,
          scanStatusUpdatedAt: null,
          sbomStatus: null,
          sbomStatusMessage: null,
          sbomStatusUpdatedAt: null,
        })
      }
    }

    return resultMap
  } catch (err) {
    if (!signal?.aborted && !(err instanceof BatchScanReadQueueFullError)) {
      console.error(`getBatchExternalImageScans error:`, err)
    }
    throw err;
  }
},
  {
    getTags: (teamId: string, digests: string[], arch: string, format: 'raw' | 'parsed') => ({
      'args.team_id': teamId,
      'args.digests.length': digests.length,
      'args.arch': arch,
      'args.format': format,
    })
  })

/**
 * Batch query for the small vulnerability-count summaries stored in
 * external_image_scan.parsed_results. Unlike getBatchExternalImageScans, this
 * does not fetch or decompress detailed scan blobs from object storage.
 */
export const getBatchExternalImageScanSummaries = traceFunction('lib.externalimage.getBatchExternalImageScanSummaries', async (
  teamId: string,
  digests: string[],
  arch: string,
): Promise<Map<string, BatchScanSummaryResult>> => {
  const db = getDB(await getParam("DB_URI"))

  if (digests.length === 0) {
    return new Map()
  }

  const query = `
    SELECT
      requested.digest,
      escan.parsed_results,
      escan.is_in_object_store,
      esbom.last_security_scanned_at AS scan_completed_at,
      esbom.created_at AS digest_first_seen_at,
      esbom.image_size_bytes,
      escan.status AS scan_status,
      escan.scan_status_message,
      escan.scan_status_updated_at,
      COALESCE(platform_status.status, legacy_status.status) AS sbom_status,
      COALESCE(platform_status.status_message, legacy_status.status_message) AS sbom_status_message,
      COALESCE(platform_status.status_updated_at, legacy_status.status_updated_at) AS sbom_status_updated_at,
      (owned.digest IS NOT NULL) AS has_access
    FROM unnest($2::text[]) AS requested(digest)
      LEFT JOIN (
        SELECT DISTINCT etag.digest
        FROM external_image_tag etag
          INNER JOIN external_image_team eteam
            ON eteam.team_id = $1
            AND eteam.registry = etag.registry
            AND eteam.image_name = etag.image_name
            AND eteam.image_tag = etag.image_tag
        WHERE etag.digest = ANY($2)
      ) owned ON owned.digest = requested.digest
      LEFT JOIN external_image_scan escan
        ON escan.digest = requested.digest
        AND escan.arch = $3
        AND owned.digest IS NOT NULL
      LEFT JOIN external_image_sbom esbom
        ON esbom.digest = escan.digest
        AND esbom.arch = escan.arch
      LEFT JOIN external_image_sbom_platform_status platform_status
        ON platform_status.digest = owned.digest
        AND platform_status.arch = $3
      LEFT JOIN external_image_sbom_status legacy_status
        ON legacy_status.digest = owned.digest
        AND $3 = 'x86_64'
        AND platform_status.digest IS NULL
  `

  const queryResult = await db.query(query, [teamId, digests, arch])
  const resultMap = new Map<string, BatchScanSummaryResult>()

  for (const row of queryResult.rows) {
    resultMap.set(row.digest, {
      digest: row.digest,
      parsedResults: row.parsed_results,
      isInObjectStore: row.is_in_object_store === true,
      scanCompletedAt: row.scan_completed_at,
      digestFirstSeenAt: row.digest_first_seen_at,
      imageSizeBytes: parseInt(row.image_size_bytes || '0'),
      hasAccess: row.has_access,
      scanStatus: row.scan_status,
      scanStatusMessage: row.scan_status_message,
      scanStatusUpdatedAt: row.scan_status_updated_at,
      sbomStatus: row.sbom_status,
      sbomStatusMessage: row.sbom_status_message,
      sbomStatusUpdatedAt: row.sbom_status_updated_at,
    })
  }

  return resultMap
}, {
  getTags: (teamId: string, digests: string[], arch: string) => ({
    'args.team_id': teamId,
    'args.digests.length': digests.length,
    'args.arch': arch,
  })
})

const sbomReadConcurrency = 8

/**
 * Batch query to get SBOM data for multiple image digests.
 * Only returns results for digests owned by the given team (via
 * external_image_team join on external_image_tag).
 *
 * @param teamId - Team ID for access validation
 * @param digests - Array of image digests to query
 * @param arch - Target architecture (x86_64 or aarch64)
 * @returns Map of digest to BatchSbomResult (includes SBOM data, metadata, and access status)
 */
export const getBatchExternalSboms = traceFunction('lib.externalimage.getBatchExternalSboms', async (
  teamId: string,
  digests: string[],
  arch: ExternalImageArchitecture
): Promise<Map<string, BatchSbomResult>> => {
  try {
    const db = getDB(await getParam("DB_URI"))

    if (digests.length === 0) {
      return new Map()
    }

    await adoptStoredSBOMPlatformStatuses(db, digests)

    // Single query that:
    // 1. Queries external_image_sbom for SBOM metadata (no blob column)
    // 2. Filters by architecture and digest array
    // 3. Validates team access without multiplying rows when several tags share a digest
    // 4. Returns metadata for all requested digests in one query

    const query = `
      SELECT
        esbom.digest,
        esbom.arch,
        esbom.source,
        esbom.is_in_object_store,
        esbom_status.status as sbom_status,
        esbom.created_at as sbom_created_at,
        esbom.image_size_bytes
      FROM external_image_sbom esbom
        LEFT JOIN external_image_sbom_platform_status esbom_status
          ON esbom_status.digest = esbom.digest AND esbom_status.arch = esbom.arch
      WHERE
        esbom.arch = $2
        AND esbom.digest = ANY($3)
        AND EXISTS (
          SELECT 1
          FROM external_image_tag etag
          INNER JOIN external_image_team eteam
            ON eteam.team_id = $1
            AND eteam.registry = etag.registry
            AND eteam.image_name = etag.image_name
            AND eteam.image_tag = etag.image_tag
          WHERE etag.digest = esbom.digest
        )
    `

    const result = await db.query(query, [teamId, arch, digests])

    // Build a map of "digest" -> SBOM result, fetching blob content from object store
    const resultMap = new Map<string, BatchSbomResult>()

    for (let start = 0; start < result.rows.length; start += sbomReadConcurrency) {
      const batch = result.rows.slice(start, start + sbomReadConcurrency)
      const entries = await Promise.all(batch.map(async (row): Promise<BatchSbomResult> => {
        let sbomContent: string | null = null
        if (row.sbom_status === 'succeeded' && row.is_in_object_store) {
          try {
            sbomContent = await getSBOM(row.digest, row.arch)
          } catch (err) {
            throw new Error(`getBatchExternalSboms: failed to fetch sbom blob for digest=${row.digest} arch=${row.arch}: ${err}`)
          }
        }
        return {
          digest: row.digest,
          arch: row.arch,
          sbom: sbomContent,
          source: row.source,
          sbomCreatedAt: row.sbom_created_at,
          imageSizeBytes: parseInt(row.image_size_bytes || '0'),
          hasAccess: true,
        }
      }))
      for (const entry of entries) {
        resultMap.set(entry.digest, entry)
      }
    }

    // For image digests not found in the result (no access or doesn't exist),
    // add them with hasAccess: false
    for (const digest of digests) {
      if (!resultMap.has(digest)) {
        resultMap.set(digest, {
          digest: digest,
          arch: null,
          sbom: null,
          source: null,
          sbomCreatedAt: null,
          imageSizeBytes: 0,
          hasAccess: false,
        })
      }
    }

    return resultMap
  } catch (err) {
    console.error(`getBatchExternalSboms error:`, err)
    throw err;
  }
},
  {
    getTags: (teamId: string, digests: string[], arch: ExternalImageArchitecture) => ({
      'args.team_id': teamId,
      'args.digests.length': digests.length,
      'args.arch': arch,
    })
  })

/**
 * Batch query to get digests for multiple image reference tags.
 * Returns an array of digests in the same order as the input imageTags array.
 * For images that are not found or not accessible to the team, returns undefined.
 *
 * @param teamId - Team ID for access validation
 * @param imageTags - Array of image references (registry, repository, tag)
 * @returns Array of digests (undefined for not found/inaccessible images)
 */
export const getBatchDigestsForTags = traceFunction('lib.externalimage.getBatchDigestsForTags', async (
  teamId: string,
  imageTags: ImageRefTag[]
): Promise<(string | undefined)[]> => {
  try {
    const db = getDB(await getParam("DB_URI"))

    if (imageTags.length === 0) {
      return []
    }

    // Build arrays for the query
    const registries = imageTags.map(t => t.registry)
    const imageNames = imageTags.map(t => t.repository)
    const tags = imageTags.map(t => t.tag)

    // Single query that:
    // 1. Uses the primary key (registry, image_name, image_tag) for efficient lookup
    // 2. Validates team access via external_image_team join
    // 3. Returns digest for each accessible image tag
    const query = `
      SELECT
        etag.registry,
        etag.image_name,
        etag.image_tag,
        etag.digest
      FROM external_image_tag etag
      INNER JOIN external_image_team eteam
        ON eteam.team_id = $1
        AND eteam.registry = etag.registry
        AND eteam.image_name = etag.image_name
        AND eteam.image_tag = etag.image_tag
      WHERE (etag.registry, etag.image_name, etag.image_tag) IN (
        SELECT unnest($2::text[]), unnest($3::text[]), unnest($4::text[])
      )
    `

    const result = await db.query(query, [teamId, registries, imageNames, tags])

    // Build a map of "registry/repository:tag" -> digest
    const resultMap = new Map<string, string>()

    for (const row of result.rows) {
      const key = `${row.registry}/${row.image_name}:${row.image_tag}`
      resultMap.set(key, row.digest)
    }

    const resultArray = []

    // For image tags not found in the result (no access or doesn't exist),
    // add them with undefined digest
    for (const imgTag of imageTags) {
      const key = `${imgTag.registry}/${imgTag.repository}:${imgTag.tag}`
      resultArray.push(resultMap.get(key));
    }

    return resultArray
  } catch (err) {
    console.error(`getDigestsForImageRefTags error:`, err)
    throw err;
  }
},
  {
    getTags: (teamId: string, imageTags: ImageRefTag[]) => ({
      'args.team_id': teamId,
      'args.image_tags.length': imageTags.length,
    })
  })

export interface EnqueueScanResult {
  scanStartedAt: Date | null
  enqueued: boolean
}

interface LockedExternalImageScanRow {
  digest: string
  arch: string
  status: string
  scan_attempted_at: Date | null
  last_security_scanned_at: Date | null
}

/**
 * Lock scan rows before reading SBOM freshness. These must be separate
 * statements so the freshness read gets a new READ COMMITTED snapshot after
 * any worker transaction that held a scan-row lock has committed.
 */
export async function lockExternalImageScanRowsAndReadFreshness(
  client: PoolClient,
  digest: string,
): Promise<LockedExternalImageScanRow[]> {
  const scanResult = await client.query(
    `SELECT digest, arch, status, scan_attempted_at
     FROM external_image_scan
     WHERE digest = $1
     ORDER BY arch
     FOR UPDATE`,
    [digest]
  )

  const freshnessResult = await client.query(
    `SELECT arch, last_security_scanned_at
     FROM external_image_sbom
     WHERE digest = $1`,
    [digest]
  )
  const freshnessByArch = new Map(
    freshnessResult.rows.map((row) => [row.arch, row.last_security_scanned_at])
  )

  return scanResult.rows.map((row) => ({
    ...row,
    last_security_scanned_at: freshnessByArch.get(row.arch) ?? null,
  }))
}

/**
 * EnqueueScanForDigest triggers an on-demand scan for a digest if the existing
 * scan results are stale (older than 4 hours) or missing. Uses a transaction
 * with row locking (SELECT ... FOR UPDATE) on external_image_scan to ensure
 * atomicity and prevent duplicate enqueues.
 *
 * Steps (all inside one transaction):
 *  1. Lock scan rows before reading SBOM freshness. The freshness read uses a
 *     separate statement so it gets a new READ COMMITTED snapshot after any
 *     worker transaction that held a scan-row lock has committed.
 *  2. Staleness check: if any arch is queued/running, or all arches were
 *     scanned within 4 hours, skip enqueue and return existing scan_attempted_at.
 *  3. If stale/missing: insert into work_queue + pg_notify, then upsert
 *     external_image_scan rows to 'queued' with a WHERE guard preventing
 *     overwriting rows already in 'queued' or 'running' status.
 *  4. Commit and return scan_attempted_at.
 *
 * @param digest - The image digest to scan
 * @returns { scanStartedAt, enqueued } — scanStartedAt is the scan_attempted_at
 *          timestamp (set to now() when enqueued, or existing value when not).
 *          enqueued is true if a new scan was triggered.
 */
export async function EnqueueScanForDigest(digest: string): Promise<EnqueueScanResult> {
  const db = getDB(await getParam("DB_URI"))

  // Step 1 (pre-transaction): Ensure scan rows exist for architectures that
  // have SBOMs. New rows get status='unknown' (no scan ever attempted).
  // ON CONFLICT DO NOTHING leaves existing rows untouched.
  // Only arches with SBOMs are queued — an arch without an SBOM would leave
  // a queued scan that can never be completed. Images may have one or both
  // architectures.
  const archResult = await db.query(
    `SELECT DISTINCT arch FROM external_image_sbom WHERE digest = $1`,
    [digest]
  )
  if (archResult.rows.length === 0) {
    throw new Error(`no SBOMs found for digest ${digest}`)
  }

  for (const row of archResult.rows) {
    await db.query(
      `INSERT INTO external_image_scan (digest, arch, created_at, status, updated_at, scan_status_updated_at)
       VALUES ($1, $2, $3, 'unknown', $3, $3)
       ON CONFLICT (digest, arch) DO NOTHING`,
      [digest, row.arch, new Date()]
    )
  }

  // Step 2 (transaction): Lock scan rows, check staleness, enqueue if needed.
  return withTransaction(db, async (client) => {
    const scanRows = await lockExternalImageScanRowsAndReadFreshness(client, digest)

    // Step 3: Staleness check
    let hasInProgress = false
    let allRecent = true
    let existingScanAttemptedAt: Date | null = null
    const fourHoursAgo = new Date(Date.now() - 4 * 60 * 60 * 1000)

    for (const row of scanRows) {
      const status = row.status
      const lastSecurityScannedAt = row.last_security_scanned_at

      if (status === 'queued' || status === 'running') {
        hasInProgress = true
      }

      if (status === 'unknown' || !lastSecurityScannedAt || new Date(lastSecurityScannedAt) < fourHoursAgo) {
        allRecent = false
      }

      if (row.scan_attempted_at) {
        const attemptedAt = new Date(row.scan_attempted_at)
        if (!existingScanAttemptedAt || attemptedAt < existingScanAttemptedAt) {
          existingScanAttemptedAt = attemptedAt
        }
      }
    }

    if (hasInProgress || (allRecent && scanRows.length > 0)) {
      return { scanStartedAt: existingScanAttemptedAt, enqueued: false }
    }

    // Step 4: Enqueue work + update scan rows to 'queued'
    const now = new Date()

    await enqueueWork('external_image_scan', { digest }, client)

    for (const row of scanRows) {
      await client.query(
        `UPDATE external_image_scan
         SET status = 'queued',
             updated_at = $3,
             scan_attempted_at = $3,
             scan_status_updated_at = $3
         WHERE digest = $1 AND arch = $2 AND status NOT IN ('queued', 'running')`,
        [digest, row.arch, now]
      )
    }

    return { scanStartedAt: now, enqueued: true }
  })
}
