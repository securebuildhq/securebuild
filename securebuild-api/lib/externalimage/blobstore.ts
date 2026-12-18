import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getDB } from '../data/db';
import { getParam } from '../data/param';

let s3Client: S3Client | null = null;

export async function getS3Client(): Promise<S3Client> {
  if (s3Client) {
    return s3Client;
  }

  const [accessKey, secretKey, endpoint] = await Promise.all([
    getParam('R2_ACCESS_KEY'),
    getParam('R2_SECRET_KEY'),
    getParam('R2_ENDPOINT'),
  ]);

  s3Client ??= new S3Client({
    region: 'auto',
    endpoint,
    credentials: {
      accessKeyId: accessKey,
      secretAccessKey: secretKey,
    },
    forcePathStyle: true,
  });

  return s3Client;
}

function stripDigestAlgo(digest: string): string {
  const idx = digest.indexOf(':');
  if (idx !== -1) {
    return digest.substring(idx + 1);
  }
  return digest;
}

let cachedDynamicFolder: Promise<string> | undefined;

function getDynamicFolder(): Promise<string> {
  cachedDynamicFolder ??= loadDynamicFolder().catch(error => {
    cachedDynamicFolder = undefined;
    throw error;
  });
  return cachedDynamicFolder;
}

async function loadDynamicFolder(): Promise<string> {
  const useDynamic = await getParam('R2_USE_DYNAMIC_FOLDER');
  if (useDynamic !== 'true') {
    return '';
  }

  // Fetch r2_directory from the dynamic_config table — same source as the Go R2Client
  const db = getDB(await getParam('DB_URI'));
  const query = {
    text: 'SELECT value FROM dynamic_config WHERE key = $1',
    values: ['r2_directory'],
    // Bound the shared lookup so its cached promise can clear and be retried.
    query_timeout: 3_000,
  };
  const result = await db.query<{ value: string | null }>(query);
  return result.rows[0]?.value ?? '';
}

async function getObjectKey(digest: string, arch: string, filename: string): Promise<string> {
  const folder = await getDynamicFolder();
  const prefix = folder ? `${folder}/` : '';
  return `${prefix}${stripDigestAlgo(digest)}/${arch}/${filename}`;
}

async function qualifyObjectKey(key: string): Promise<string> {
  const folder = await getDynamicFolder();
  if (!folder || key.startsWith(`${folder}/`)) {
    return key;
  }
  return `${folder}/${key}`;
}

async function fetchAndDecompress(key: string, bucket: string, signal?: AbortSignal): Promise<string> {
  const client = await getS3Client();
  signal?.throwIfAborted();
  const response = await client.send(new GetObjectCommand({
    Bucket: bucket,
    Key: key,
  }), { abortSignal: signal });

  if (!response.Body) {
    throw new Error(`object ${key} has no body`);
  }

  // Keep the deadline in effect after S3 returns headers. Cancelling the
  // pipeline also cancels the response stream while it is being read.
  const decompressed = response.Body.transformToWebStream().pipeThrough(
    new DecompressionStream('gzip'), { signal },
  );
  return new Response(decompressed).text();
}

export async function getRawResult(digest: string, arch: string, signal?: AbortSignal): Promise<string> {
  const bucket = await getParam('R2_IMAGE_SCANS_BUCKET_NAME');
  const key = await getObjectKey(digest, arch, 'raw_result.json.gz');
  return fetchAndDecompress(key, bucket, signal);
}

export async function getParsedResultsDetails(digest: string, arch: string, signal?: AbortSignal): Promise<string> {
  const bucket = await getParam('R2_IMAGE_SCANS_BUCKET_NAME');
  const key = await getObjectKey(digest, arch, 'parsed_results_details.json.gz');
  return fetchAndDecompress(key, bucket, signal);
}

/** Fetches a generation-specific scan object using the relative key stored in PostgreSQL. */
export async function getScanResultObject(key: string, signal?: AbortSignal): Promise<string> {
  const bucket = await getParam('R2_IMAGE_SCANS_BUCKET_NAME');
  return fetchAndDecompress(await qualifyObjectKey(key), bucket, signal);
}

export async function getSBOM(digest: string, arch: string): Promise<string> {
  const bucket = await getParam('R2_IMAGE_SCANS_BUCKET_NAME');
  const key = await getObjectKey(digest, arch, 'sbom.json.gz');
  return fetchAndDecompress(key, bucket);
}
