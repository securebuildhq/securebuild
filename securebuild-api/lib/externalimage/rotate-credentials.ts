import { getDB, withTransaction } from '../data/db';
import { getParam } from '../data/param';
import { decryptPassword, encryptPassword } from './credential-crypto';

type Credentials = { username: string; password: string };

export async function rotateExternalImageCredentials(
  teamId: string, registry: string, previous: Credentials, credentials: Credentials,
) {
  const db = getDB(await getParam('DB_URI'));
  const host = registry === 'docker.io' ? 'index.docker.io' : registry;
  await withTransaction(db, async client => {
    // A bare hostname matches any port on that host. An explicit port matches only that port.
    const result = await client.query<{ registry: string; image_name: string; password: string }>(
      `SELECT registry, image_name, password FROM external_image_credential
       WHERE team_id = $1 AND username = $3
         AND (registry = $2 OR ($2 !~ ':[0-9]+$' AND regexp_replace(registry, ':[0-9]+$', '') = $2))
       ORDER BY registry, image_name FOR UPDATE`, [teamId, host, previous.username]);
    for (const row of result.rows) {
      if (await decryptPassword(row.password) !== previous.password) continue;
      if (previous.username === credentials.username && previous.password === credentials.password) continue;
      await client.query(
        `UPDATE external_image_credential SET username = $4, password = $5
         WHERE team_id = $1 AND registry = $2 AND image_name = $3`,
        [teamId, row.registry, row.image_name, credentials.username, await encryptPassword(credentials.password)]);
    }
  });
}
