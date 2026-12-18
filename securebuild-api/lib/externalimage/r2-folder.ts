import { getDB } from '../data/db';
import { getParam } from '../data/param';

// Startup instrumentation and route handlers can be bundled separately.
const folderKey = Symbol.for('securebuild.r2Folder');
const runtime = globalThis as typeof globalThis & { [folderKey]?: string };

export async function initializeR2Folder(): Promise<void> {
  if (await getParam('R2_USE_DYNAMIC_FOLDER') !== 'true') {
    runtime[folderKey] = '';
    return;
  }

  const db = getDB(await getParam('DB_URI'));
  const query = {
    text: 'SELECT value FROM dynamic_config WHERE key = $1',
    values: ['r2_directory'],
    query_timeout: 3_000,
  };
  const result = await db.query<{ value: string | null }>(query).catch(cause => {
    throw new Error('Failed to load dynamic_config.r2_directory with dynamic R2 folders enabled', { cause });
  });
  const folder = result.rows[0]?.value;
  if (!folder?.trim()) {
    throw new Error('dynamic_config.r2_directory is required when R2_USE_DYNAMIC_FOLDER is true');
  }

  runtime[folderKey] = folder;
}

export function getR2Folder(): string {
  const folder = runtime[folderKey];
  if (folder === undefined) {
    throw new Error('R2 folder configuration has not been initialized');
  }
  return folder;
}
