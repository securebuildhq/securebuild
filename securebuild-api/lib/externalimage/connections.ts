import { randomUUID } from 'crypto';
import { PoolClient } from 'pg';
import { getDB, withTransaction } from '../data/db';
import { getParam } from '../data/param';
import { decryptPassword, encryptPassword } from './credential-crypto';

export type RegistryPair = { username: string; password: string };
export const noConnection = '00000000-0000-0000-0000-000000000000';
export const validID = (id: unknown): id is string =>
  typeof id === 'string' && id !== noConnection && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id);
export function isPair(value: unknown): value is RegistryPair {
  // Typed credentials are scoped to a single image pull.
  return typeof value === 'object' && value !== null &&
    !('type' in value) &&
    'username' in value && typeof value.username === 'string' && value.username.length > 0 &&
    'password' in value && typeof value.password === 'string' && value.password.length > 0;
}
export const canonicalRegistry = (host: string) => host === 'docker.io' ? 'index.docker.io' : host;
export class MissingConnection extends Error {}

async function database() { return getDB(await getParam('DB_URI')); }

// Strip the port only from the requested host. A stored host without a port
// matches any port, while a stored host with a port requires an exact match.
const connectionMatch = `connection_id=$1 AND team_id=$2
  AND (registry=$3 OR registry=regexp_replace($3, ':[0-9]+$', ''))`;

export async function createConnection(team: string, host: string, pair: RegistryPair | undefined, images: string[], existingId?: string) {
  return withTransaction(await database(), async client => {
    const id = existingId ?? randomUUID();
    if (existingId) {
      // Adopting repos must never recreate a deleted connection or overwrite a rotated token.
      const existing = await client.query(
        `SELECT 1 FROM external_image_registry_connection WHERE ${connectionMatch} FOR UPDATE`,
        [id, team, host]);
      if (!existing.rowCount) throw new MissingConnection();
    } else {
      if (!pair) throw new Error('New connections require credentials');
      await client.query(
        `INSERT INTO external_image_registry_connection (connection_id, team_id, registry, username, password)
         VALUES ($1,$2,$3,$4,$5)`, [id, team, host, pair.username, await encryptPassword(pair.password)]);
    }
    if (!images.length) return id;
    // Copy only known, authenticated tag registrations. Multiple connections can
    // adopt the same tag, including on a later run after its legacy row is gone.
    const args = [team, host, images, id, noConnection];
    await client.query(`
      INSERT INTO external_image_team
        (team_id,registry,image_name,image_tag,connection_id,created_at,next_check_digest_at,digest_monitoring_enabled)
      SELECT DISTINCT ON (t.image_name,t.image_tag)
        t.team_id,t.registry,t.image_name,t.image_tag,$4::uuid,t.created_at,
        COALESCE(t.next_check_digest_at,tag.next_check_digest_at),true
      FROM external_image_team t
      LEFT JOIN external_image_tag tag USING (registry,image_name,image_tag)
      WHERE t.team_id=$1 AND t.registry=$2 AND (t.image_name || ':' || t.image_tag)=ANY($3::text[])
        AND t.digest_monitoring_enabled AND (t.connection_id<>$5 OR EXISTS (
          SELECT 1 FROM external_image_credential c
          WHERE c.team_id=t.team_id AND c.registry=t.registry AND c.image_name=t.image_name))
      ORDER BY t.image_name,t.image_tag,t.connection_id ASC
      ON CONFLICT DO NOTHING`, args);
    // Retire only the old tag registration. Queued SBOM jobs without a
    // connection ID still read external_image_credential until they finish.
    await client.query(`
      DELETE FROM external_image_team t USING external_image_team adopted
      WHERE t.team_id=$1 AND t.registry=$2 AND (t.image_name || ':' || t.image_tag)=ANY($3::text[])
        AND t.connection_id=$5 AND t.digest_monitoring_enabled AND adopted.connection_id=$4
        AND (adopted.team_id,adopted.registry,adopted.image_name,adopted.image_tag)
          = (t.team_id,t.registry,t.image_name,t.image_tag)
        AND EXISTS (SELECT 1 FROM external_image_credential c
          WHERE c.team_id=t.team_id AND c.registry=t.registry AND c.image_name=t.image_name)`, args);
    return id;
  });
}

export async function rotateConnection(team: string, id: string, pair: RegistryPair) {
  const db = await database();
  const result = await db.query('UPDATE external_image_registry_connection SET username=$3, password=$4 WHERE team_id=$1 AND connection_id=$2',
    [team, id, pair.username, await encryptPassword(pair.password)]);
  return !!result.rowCount;
}

export async function deleteConnection(team: string, id: string) {
  return withTransaction(await database(), async client => {
    const result = await client.query('DELETE FROM external_image_registry_connection WHERE team_id=$1 AND connection_id=$2', [team, id]);
    if (!result.rowCount) return false;
    await client.query('DELETE FROM external_image_team WHERE connection_id=$1 AND team_id=$2', [id, team]);
    return true;
  });
}

export async function readConnection(team: string, host: string, id: string) {
  const db = await database();
  const result = await db.query(
    `SELECT username,password FROM external_image_registry_connection WHERE ${connectionMatch}`,
    [id, team, host]);
  if (!result.rowCount) throw new MissingConnection();
  return {username: result.rows[0].username as string, password: await decryptPassword(result.rows[0].password)};
}

export async function lockConnection(client: PoolClient, team: string, host: string, id: string) {
  const locked = await client.query(
    `SELECT 1 FROM external_image_registry_connection WHERE ${connectionMatch} FOR SHARE`,
    [id, team, host]);
  if (!locked.rowCount) throw new MissingConnection();
}
