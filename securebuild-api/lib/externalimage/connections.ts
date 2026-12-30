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
export class MissingConnection extends Error {}

async function database() { return getDB(await getParam('DB_URI')); }

const connectionMatch = 'connection_id=$1 AND team_id=$2 AND registry=$3';

export async function registerConnection(client: PoolClient, team: string, host: string, id?: string, pair?: RegistryPair) {
  if (!id) {
    if (!pair) return undefined;
    const connectionId = randomUUID();
    await client.query(
      `INSERT INTO external_image_registry_connection (connection_id, team_id, registry, username, password)
       VALUES ($1,$2,$3,$4,$5)`, [connectionId, team, host, pair.username, await encryptPassword(pair.password)]);
    return connectionId;
  }

  const result = pair
    ? await client.query(
        `UPDATE external_image_registry_connection SET username=$4, password=$5 WHERE ${connectionMatch}`,
        [id, team, host, pair.username, await encryptPassword(pair.password)])
    : await client.query(
        `SELECT 1 FROM external_image_registry_connection WHERE ${connectionMatch} FOR SHARE`,
        [id, team, host]);
  if (!result.rowCount) throw new MissingConnection();
  return id;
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
