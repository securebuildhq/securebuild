import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { getParam } from '../data/param';
import { getR2Folder } from './r2-folder';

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

function getObjectKey(digest: string, arch: string, filename: string): string {
  const folder = getR2Folder();
  const prefix = folder ? `${folder}/` : '';
  return `${prefix}${stripDigestAlgo(digest)}/${arch}/${filename}`;
}

function qualifyObjectKey(key: string): string {
  const folder = getR2Folder();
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
  const key = getObjectKey(digest, arch, 'raw_result.json.gz');
  return fetchAndDecompress(key, bucket, signal);
}

export async function getParsedResultsDetails(digest: string, arch: string, signal?: AbortSignal): Promise<string> {
  const bucket = await getParam('R2_IMAGE_SCANS_BUCKET_NAME');
  const key = getObjectKey(digest, arch, 'parsed_results_details.json.gz');
  return fetchAndDecompress(key, bucket, signal);
}

/** Fetches a generation-specific scan object using the relative key stored in PostgreSQL. */
export async function getScanResultObject(key: string, signal?: AbortSignal): Promise<string> {
  const bucket = await getParam('R2_IMAGE_SCANS_BUCKET_NAME');
  return fetchAndDecompress(qualifyObjectKey(key), bucket, signal);
}

export async function getSBOM(digest: string, arch: string): Promise<string> {
  const bucket = await getParam('R2_IMAGE_SCANS_BUCKET_NAME');
  const key = getObjectKey(digest, arch, 'sbom.json.gz');
  return fetchAndDecompress(key, bucket);
}
