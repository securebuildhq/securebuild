import * as path from 'path';
import {
  SEED_TEAM_ID,
  TEST_ENCRYPTION_SECRET,
  setupTestEnvironment,
  TestEnvironment,
} from '../../../fixtures/environment';
import { HttpClient } from '../../../fixtures/http-client';
import { decryptPassword } from '@/lib/externalimage/credential-crypto';

/**
 * Integration tests for POST/GET /api/v1/external-image (the "create" path).
 *
 * Phase 1 — Create:  POST a new image -> 201 + digest, then GET its status.
 * Phase 3 — Auth:    missing/invalid token -> 401.
 *
 * Runs against a local Testcontainers stack using real HTTP requests.
 */
describe('POST/GET /api/v1/external-image', () => {
  let env: TestEnvironment;
  let createdDigest: string;

  beforeAll(async () => {
    const seedDataDir = path.join(__dirname, 'seed-data');
    env = await setupTestEnvironment(seedDataDir);
  });

  afterAll(async () => {
    await env.teardown();
  });

  it('rotates independent connections and migrates existing repository credentials', async () => {
    const registry = env.createImage.split('/')[0];
    const credentials = { username: 'reader', password: 'synthetic' };
    const fresh = { username: 'reader', password: 'updated' };
    const request = (method: string, suffix: string, body?: unknown, token = env.token) => fetch(env.baseUrl+'/api/v1/external-image/connections'+suffix, {
      method, headers: { Authorization: 'Bearer '+token, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const register = (connection_id?: string) => env.client.post('/api/v1/external-image', {image_url: env.createImage,credentials,connection_id});
    const originalSecret = process.env.EXTERNAL_REGISTRY_ENCRYPTION_SECRET;
    process.env.EXTERNAL_REGISTRY_ENCRYPTION_SECRET = TEST_ENCRYPTION_SECRET;
    try {
      await env.dbPool.query(
        `INSERT INTO external_image_credential (team_id,registry,image_name,username,password,created_at)
         VALUES ($1,$2,'adopted','old','legacy',NOW()), ($1,$2,'ambiguous','old','legacy',NOW()),
                ('other-team',$2,'adopted','other','legacy',NOW())`, [SEED_TEAM_ID, registry]);
      await env.dbPool.query(`INSERT INTO external_image_team (team_id,registry,image_name,image_tag,created_at)
        VALUES ($1,$2,'adopted','v1',NOW()), ($1,$2,'adopted','v2',NOW())`, [SEED_TEAM_ID,registry]);
      // An old builder still registers this repo without a connection ID during rollout.
      expect((await register()).status).toBe(201);
      const deadline = new Date(Date.now() + 24 * 60 * 60 * 1000);
      await env.dbPool.query(`UPDATE external_image_team SET next_check_digest_at=$3
        WHERE team_id=$1 AND registry=$2 AND image_name='test-image' AND image_tag='latest'`, [SEED_TEAM_ID, registry, deadline]);
      const repoCredentials = () => env.dbPool.query(
        'SELECT username FROM external_image_credential WHERE team_id=$1 AND registry=$2 AND image_name=$3',
        [SEED_TEAM_ID,registry,'test-image']);
      expect((await repoCredentials()).rows).toEqual([{username: credentials.username}]);
      expect((await env.dbPool.query('SELECT 1 FROM external_image_registry_connection WHERE team_id=$1 AND registry=$2', [SEED_TEAM_ID,registry])).rowCount).toBe(0);
      const body = {registry, credentials, images: ['adopted:v1','test-image:latest','never-tracked:v1']};
      const unknown = '00000000-0000-4000-8000-000000000100';
      const foreign = '00000000-0000-4000-8000-000000000101';
      await env.dbPool.query(`INSERT INTO external_image_registry_connection
        (connection_id,team_id,registry,username,password) VALUES ($1,'other-team',$2,'other','untouched')`, [foreign,registry]);
      expect((await request('POST','',{...body,connection_id:unknown})).status).toBe(404);
      expect((await request('POST','',{...body,connection_id:foreign})).status).toBe(404);
      expect((await env.dbPool.query('SELECT 1 FROM external_image_registry_connection WHERE connection_id=$1', [unknown])).rowCount).toBe(0);
      expect((await env.dbPool.query('SELECT 1 FROM external_image_team WHERE connection_id=$1', [foreign])).rowCount).toBe(0);
      expect((await request('POST','',body,'invalid')).status).toBe(401);
      const create = {registry, credentials};
      expect((await request('POST', '', { registry })).status).toBe(400);
      const [created, shared] = await Promise.all([request('POST','',create), request('POST','',create)]);
      expect(created.status).toBe(201);
      expect(shared.status).toBe(201);
      const {connection_id: first} = await created.json();
      const {connection_id: second} = await shared.json();
      for (const pullCredentials of [
        { type: 'basic', ...credentials },
        { type: 'ecr_authorization_token', username: 'AWS', password: 'temporary', expires_at: new Date(Date.now() + 3600000).toISOString() },
      ]) {
        expect((await request('POST', '', { registry, credentials: pullCredentials })).status).toBe(400);
        expect((await request('PATCH', '/' + second, { credentials: pullCredentials })).status).toBe(400);
      }
      expect(first).not.toBe(second);
      const adoptions = await Promise.all([first,second].map(connection_id =>
        request('POST','',{registry, images: body.images, connection_id})));
      expect(adoptions.map(response => response.status)).toEqual([201,201]);
      const maps = await env.dbPool.query('SELECT registry,image_name,image_tag FROM external_image_team WHERE connection_id=ANY($1::uuid[])', [[first,second]]);
      expect(maps.rows.map(row => row.image_name).sort()).toEqual(['adopted','adopted','test-image','test-image']);
      expect(maps.rows.filter(row => row.image_name==='adopted').map(row => row.image_tag)).toEqual(['v1','v1']);
      const registrations = await env.dbPool.query(`SELECT connection_id,next_check_digest_at FROM external_image_team
        WHERE team_id=$1 AND registry=$2 AND image_name='test-image' AND image_tag='latest'`, [SEED_TEAM_ID,registry]);
      expect(registrations.rows.map(row => row.connection_id).sort()).toEqual([first,second].sort());
      expect(registrations.rows.map(row => row.next_check_digest_at)).toEqual([deadline, deadline]);
      const activeJobs = `channel='external_image_sbom' AND payload->>'team_id'=$1
        AND payload->>'registry'=$2 AND payload->>'image_name'='test-image' AND completed_at IS NULL`;
      const queued = () => env.dbPool.query(`SELECT payload->>'connection_id' AS id FROM work_queue WHERE ${activeJobs}`, [SEED_TEAM_ID, registry]);
      const legacy = await queued();
      expect(legacy.rows.length).toBeGreaterThan(0);
      for (const row of legacy.rows) expect(row.id).toBeNull();
      const retained = await env.dbPool.query(`SELECT username,password FROM external_image_credential
        WHERE team_id=$1 AND registry=$2 AND image_name='test-image'`, [SEED_TEAM_ID,registry]);
      expect(retained.rows).toHaveLength(1);
      expect(retained.rows[0].username).toBe(credentials.username);
      expect(await decryptPassword(retained.rows[0].password)).toBe(credentials.password);
      for (const id of [first, second]) {
        // An active job for the same digest and architecture would suppress the new enqueue.
        await env.dbPool.query(`DELETE FROM work_queue WHERE ${activeJobs}`, [SEED_TEAM_ID, registry]);
        expect((await register(id)).status).toBe(201);
        const jobs = await queued();
        expect(jobs.rows).toHaveLength(legacy.rows.length);
        for (const row of jobs.rows) expect(row.id).toBe(id);
      }
      expect((await request('PATCH','/'+first,{credentials:fresh})).status).toBe(204);
      expect((await request('POST','',{...body,connection_id:first})).status).toBe(201);
      const pairs = await env.dbPool.query('SELECT connection_id,password FROM external_image_registry_connection WHERE connection_id=ANY($1::uuid[])', [[first,second]]);
      for (const row of pairs.rows) expect(await decryptPassword(row.password)).toBe(row.connection_id===first ? fresh.password : credentials.password);
      expect((await request('DELETE','/'+first)).status).toBe(204);
      expect((await request('POST','',{...body,connection_id:first})).status).toBe(404);
      expect((await register(first)).status).toBe(404);
      expect((await request('PATCH','/'+first,{credentials})).status).toBe(404);
      const remaining = await env.dbPool.query('SELECT DISTINCT connection_id FROM external_image_team WHERE connection_id=ANY($1::uuid[])', [[first,second]]);
      expect(remaining.rows).toEqual([{connection_id:second}]);
      expect((await request('DELETE','/'+second)).status).toBe(204);
      expect((await env.dbPool.query("SELECT team_id,image_name FROM external_image_credential WHERE image_name IN ('adopted','ambiguous') ORDER BY image_name,team_id")).rows).toEqual([
        ...['other-team', SEED_TEAM_ID].sort().map(team_id => ({team_id,image_name:'adopted'})),
        {team_id:SEED_TEAM_ID,image_name:'ambiguous'},
      ]);
      expect((await register()).status).toBe(201);
      expect((await register()).status).toBe(201);
      expect((await repoCredentials()).rows).toEqual([{username: credentials.username}]);
    } finally {
      if (originalSecret === undefined) delete process.env.EXTERNAL_REGISTRY_ENCRYPTION_SECRET;
      else process.env.EXTERNAL_REGISTRY_ENCRYPTION_SECRET = originalSecret;
    }
  });

  it('explains which connection field needs correcting', async () => {
    const registry = 'private.example.test';
    const credentials = {username: 'reader', password: 'synthetic'};
    for (const [body, field] of [
      [[], 'JSON object'],
      [{registry: ' '}, 'registry'],
      [{registry, connection_id: 'invalid'}, 'connection_id'],
      [{registry}, 'credentials'],
      [{registry, credentials: {username: 'reader'}}, 'password'],
      [{registry, credentials, images: ['missing-tag']}, 'repository:tag'],
    ] as const) {
      const response = await env.client.post('/api/v1/external-image/connections', body);
      expect(response.status).toBe(400);
      expect((response.data as {error: string}).error).toContain(field);
    }
  });

  it('requires an exact registry match including the port', async () => {
    const host = 'private.example.test';
    const selected = host + ':5000';
    const sibling = host + ':5001';
    const foreign = 'other.example.test:5000';
    const repo = 'org/port-test';
    const credentials = {username: 'reader', password: 'synthetic'};
    const url = '/api/v1/external-image/connections';
    const created = await env.client.post(url, {registry: selected, credentials});
    expect(created.status).toBe(201);
    const {connection_id} = created.data as {connection_id: string};
    const registries = [selected, sibling, foreign, host];
    await env.dbPool.query(`INSERT INTO external_image_credential
      (team_id,registry,image_name,username,password,created_at)
      SELECT $1, unnest($2::text[]),$3,'old','fixture',NOW()`, [SEED_TEAM_ID,registries,repo]);

    await env.dbPool.query(`INSERT INTO external_image_team (team_id,registry,image_name,image_tag,created_at)
      SELECT $1,unnest($2::text[]),$3,'v1',NOW()`, [SEED_TEAM_ID,registries,repo]);
    const adopt = (registry: string) => env.client.post(url, {connection_id, registry, credentials, images: [repo+':v1']});
    const portless = await env.client.post(url, {registry: host, credentials});
    expect(portless.status).toBe(201);
    const portlessID = (portless.data as {connection_id: string}).connection_id;
    expect((await env.client.post(url, {connection_id: portlessID, registry: selected, images: [repo+':v1']})).status).toBe(404);
    expect((await adopt(host)).status).toBe(404);
    expect((await adopt(sibling)).status).toBe(404);
    expect((await adopt(foreign)).status).toBe(404);
    expect((await adopt(selected)).status).toBe(201);
    const mapped = await env.dbPool.query('SELECT registry FROM external_image_team WHERE connection_id=$1 AND image_name=$2', [connection_id,repo]);
    expect(mapped.rows).toEqual([{registry: selected}]);
    const legacy = await env.dbPool.query('SELECT registry FROM external_image_credential WHERE team_id=$1 AND image_name=$2', [SEED_TEAM_ID,repo]);
    expect(legacy.rows.map(row => row.registry).sort()).toEqual([...registries].sort());
  });

  describe('Phase 1 — Create', () => {
    it('POST /external-image returns 201 with digest', async () => {
      const res = await env.client.post('/api/v1/external-image', {
        image_url: env.createImage,
      });

      expect(res.status).toBe(201);
      const data = res.data as Record<string, unknown>;
      expect(typeof data.digest).toBe('string');
      expect((data.digest as string).startsWith('sha256:')).toBe(true);
      expect(data.image_url).toBe(env.createImage);
      expect(data.status).toBe(201);

      createdDigest = data.digest as string;

      const inventory = await env.dbPool.query(
        `SELECT architectures FROM external_image_platform_inventory WHERE digest = $1`,
        [createdDigest],
      );
      expect(inventory.rows).toEqual([{ architectures: ['x86_64'] }]);
    });

    it('deduplicates active and recovers stale SBOM work', async () => {
      const responses = await Promise.all(
        Array.from({ length: 5 }, () => env.client.post('/api/v1/external-image', {
          image_url: env.createImage,
        })),
      );
      for (const response of responses) {
        expect(response.status).toBe(201);
        expect((response.data as Record<string, unknown>).digest).toBe(createdDigest);
      }

      const result = await env.dbPool.query(
        `SELECT COUNT(*)::int AS count,
                ARRAY_AGG(dedupe_key ORDER BY dedupe_key) AS dedupe_keys,
                BOOL_AND((payload->>'architecture_verified')::boolean) AS architectures_verified
         FROM work_queue
         WHERE channel = 'external_image_sbom'
           AND completed_at IS NULL
           AND payload->>'digest' = $1`,
        [createdDigest],
      );
      expect(result.rows[0].count).toBe(1);
      expect(result.rows[0].dedupe_keys).toEqual([`${createdDigest}:x86_64`]);
      expect(result.rows[0].architectures_verified).toBe(true);

      // Dispatch completion releases the queue key before asynchronous Syft
      // generation completes. The generating status must still suppress a
      // second job during that window.
      await env.dbPool.query(
        `UPDATE work_queue
         SET completed_at = NOW()
         WHERE channel = 'external_image_sbom' AND payload->>'digest' = $1`,
        [createdDigest],
      );
      await env.dbPool.query(
        `UPDATE external_image_sbom_platform_status SET status = 'generating' WHERE digest = $1`,
        [createdDigest],
      );

      const generatingResponse = await env.client.post('/api/v1/external-image', {
        image_url: env.createImage,
      });
      expect(generatingResponse.status).toBe(201);

      const duringGeneration = await env.dbPool.query(
        `SELECT COUNT(*)::int AS count
         FROM work_queue
         WHERE channel = 'external_image_sbom'
           AND completed_at IS NULL
           AND payload->>'digest' = $1`,
        [createdDigest],
      );
      expect(duringGeneration.rows[0].count).toBe(0);

      await env.dbPool.query(
        `UPDATE external_image_sbom_platform_status
         SET status_updated_at = NOW() - INTERVAL '32 minutes'
         WHERE digest = $1`,
        [createdDigest],
      );

      const staleGeneratingResponse = await env.client.post('/api/v1/external-image', {
        image_url: env.createImage,
      });
      expect(staleGeneratingResponse.status).toBe(201);

      const recoveredGeneration = await env.dbPool.query(
        `SELECT
           (SELECT COUNT(*)::int
            FROM work_queue
            WHERE channel = 'external_image_sbom'
              AND completed_at IS NULL
              AND payload->>'digest' = $1) AS count,
           (SELECT status
            FROM external_image_sbom_platform_status
            WHERE digest = $1 AND arch = 'x86_64') AS status`,
        [createdDigest],
      );
      expect(recoveredGeneration.rows[0].count).toBe(1);
      expect(recoveredGeneration.rows[0].status).toBe('pending');

      const retainedCompletedKeys = await env.dbPool.query(
        `SELECT COUNT(*)::int AS count
         FROM work_queue
         WHERE channel = 'external_image_sbom'
           AND completed_at IS NOT NULL
           AND dedupe_key LIKE $1`,
        [`${createdDigest}:%`],
      );
      expect(retainedCompletedKeys.rows[0].count).toBe(0);
    });

    it('GET /external-image?sha=<createdDigest> returns status fields', async () => {
      // No worker runs — the created image has sbom_status='pending' immediately.
      const res = await env.client.get(`/api/v1/external-image?sha=${encodeURIComponent(createdDigest)}`);

      expect(res.status).toBe(200);
      const data = res.data as Record<string, unknown>;
      expect(data.digest).toBe(createdDigest);
      expect(data.sbom_status).toBe('pending');
      expect(data.sbom_statuses).toEqual([
        expect.objectContaining({ arch: 'x86_64', status: 'pending' }),
      ]);
      expect(data.scan_status).toBeDefined();
      expect(data.platforms).toEqual(['linux/amd64']);
    });

    it('preserves scan-derived platforms for images tracked before inventory existed', async () => {
      await env.dbPool.query(
        `DELETE FROM external_image_platform_inventory WHERE digest = $1`,
        [createdDigest],
      );
      await env.dbPool.query(
        `INSERT INTO external_image_scan (digest, arch, parsed_results, created_at, status)
         VALUES ($1, 'x86_64', '{}', NOW(), 'succeeded')
         ON CONFLICT (digest, arch) DO UPDATE SET status = 'succeeded'`,
        [createdDigest],
      );

      const res = await env.client.get(`/api/v1/external-image?sha=${encodeURIComponent(createdDigest)}`);

      expect(res.status).toBe(200);
      expect((res.data as Record<string, unknown>).platforms).toEqual(['linux/amd64']);

      // Restore authoritative descriptor inventory for the remaining tests.
      const restore = await env.client.post('/api/v1/external-image', {
        image_url: env.createImage,
      });
      expect(restore.status).toBe(201);
    });

    it('does not bypass pending legacy digest-keyed SBOM work', async () => {
      await env.dbPool.query(
        `UPDATE work_queue
         SET completed_at = NOW(), dedupe_key = NULL
         WHERE channel = 'external_image_sbom'
           AND completed_at IS NULL
           AND payload->>'digest' = $1`,
        [createdDigest],
      );
      await env.dbPool.query(
        `INSERT INTO work_queue (id, channel, payload, dedupe_key, created_at, priority)
         VALUES ('legacy-api-sbom-work', 'external_image_sbom', $1, $2, NOW(), 0)`,
        [JSON.stringify({ digest: createdDigest, team_id: 'team-1' }), createdDigest],
      );

      const response = await env.client.post('/api/v1/external-image', {
        image_url: env.createImage,
      });
      expect(response.status).toBe(201);

      const activeWork = await env.dbPool.query(
        `SELECT dedupe_key, payload->>'arch' AS arch
         FROM work_queue
         WHERE channel = 'external_image_sbom'
           AND completed_at IS NULL
           AND payload->>'digest' = $1`,
        [createdDigest],
      );
      expect(activeWork.rows).toEqual([
        { dedupe_key: createdDigest, arch: null },
      ]);
    });

    it('only adopts stored SBOMs for the submitted digest when no platforms can be queued', async () => {
      // Both seeded tags have stored SBOMs but no per-platform status yet.
      const staleDigest = 'sha256:stale1234567890123456789012345678901234567890123456789012345';
      const digests = [env.existingDigest, staleDigest];
      await env.dbPool.query(
        `DELETE FROM external_image_sbom_platform_status WHERE digest = ANY($1)`,
        [digests],
      );

      const previousDBURI = process.env.DB_URI;
      try {
        process.env.DB_URI = env.connectionString;
        const { upsertExternalImage } = await import('@/lib/externalimage/externalimage');
        await upsertExternalImage(
          'test-registry.example.com', 'test-org/test-image', 'latest', env.existingDigest,
          null, null, SEED_TEAM_ID, [], false,
        );
      } finally {
        if (previousDBURI === undefined) delete process.env.DB_URI;
        else process.env.DB_URI = previousDBURI;
      }

      const statuses = await env.dbPool.query(
        `SELECT digest, arch, status FROM external_image_sbom_platform_status
         WHERE digest = ANY($1) ORDER BY arch`,
        [digests],
      );
      expect(statuses.rows).toEqual([
        { digest: env.existingDigest, arch: 'aarch64', status: 'succeeded' },
        { digest: env.existingDigest, arch: 'x86_64', status: 'succeeded' },
      ]);
    });

    it('adopts stored legacy SBOMs before building dashboard status', async () => {
      await env.dbPool.query(
        `INSERT INTO external_image_sbom
           (digest, arch, created_at, source, image_size_bytes, image_digest, is_in_object_store)
         VALUES ($1, 'x86_64', NOW(), 'syft', 1, $1, true)
         ON CONFLICT (digest, arch) DO UPDATE
         SET is_in_object_store = true`,
        [createdDigest],
      );
      await env.dbPool.query(
        `DELETE FROM external_image_sbom_platform_status WHERE digest = $1`,
        [createdDigest],
      );
      await env.dbPool.query(
        `INSERT INTO external_image_sbom_status
           (digest, status, status_message, created_at, updated_at, status_updated_at)
         VALUES ($1, 'failed', 'stale legacy failure', NOW(), NOW(), NOW())
         ON CONFLICT (digest) DO UPDATE
         SET status = EXCLUDED.status,
             status_message = EXCLUDED.status_message,
             updated_at = EXCLUDED.updated_at,
             status_updated_at = EXCLUDED.status_updated_at`,
        [createdDigest],
      );

      const previousDBURI = process.env.DB_URI;
      process.env.DB_URI = env.connectionString;
      const { listExternalImages } = await import('@/lib/externalimage/externalimage');
      const images = await listExternalImages(SEED_TEAM_ID);
      if (previousDBURI === undefined) {
        delete process.env.DB_URI;
      } else {
        process.env.DB_URI = previousDBURI;
      }
      const createdImage = images.find(image => image.imageName === 'test-image');

      expect(createdImage?.tagCompletionStatus.latest?.sbomStatus).toBe('succeeded');
      const adopted = await env.dbPool.query(
        `SELECT status
         FROM external_image_sbom_platform_status
         WHERE digest = $1 AND arch = 'x86_64'`,
        [createdDigest],
      );
      expect(adopted.rows).toEqual([{ status: 'succeeded' }]);
    });

    it('attempts every discovered platform when one enqueue transaction fails', async () => {
      await env.dbPool.query(
        `DELETE FROM work_queue
         WHERE channel = 'external_image_sbom' AND payload->>'digest' = $1`,
        [createdDigest],
      );
      await env.dbPool.query(
        `DELETE FROM external_image_sbom_platform_status WHERE digest = $1`,
        [createdDigest],
      );
      await env.dbPool.query(
        `DELETE FROM external_image_sbom WHERE digest = $1`,
        [createdDigest],
      );
      await env.dbPool.query(`
        CREATE FUNCTION reject_x86_sbom_platform_status() RETURNS trigger AS $$
        BEGIN
          IF NEW.arch = 'x86_64' THEN
            RAISE EXCEPTION 'test x86_64 status failure';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql
      `);
      await env.dbPool.query(`
        CREATE TRIGGER reject_x86_sbom_platform_status
        BEFORE INSERT OR UPDATE ON external_image_sbom_platform_status
        FOR EACH ROW EXECUTE FUNCTION reject_x86_sbom_platform_status()
      `);

      const previousDBURI = process.env.DB_URI;
      try {
        process.env.DB_URI = env.connectionString;
        const { enqueueExternalImageSBOMWork } = await import('@/lib/utils/queue');
        await expect(enqueueExternalImageSBOMWork(
          { digest: createdDigest, team_id: SEED_TEAM_ID },
          createdDigest,
          ['x86_64', 'aarch64'],
        )).rejects.toBeInstanceOf(AggregateError);
        const activeWork = await env.dbPool.query(
          `SELECT dedupe_key, payload->>'arch' AS arch
           FROM work_queue
           WHERE channel = 'external_image_sbom'
             AND completed_at IS NULL
             AND payload->>'digest' = $1
           ORDER BY payload->>'arch'`,
          [createdDigest],
        );
        expect(activeWork.rows).toEqual([
          { dedupe_key: `${createdDigest}:aarch64`, arch: 'aarch64' },
        ]);
        const inventory = await env.dbPool.query(
          `SELECT architectures FROM external_image_platform_inventory WHERE digest = $1`,
          [createdDigest],
        );
        expect(inventory.rows).toEqual([{ architectures: ['x86_64'] }]);
      } finally {
        if (previousDBURI === undefined) {
          delete process.env.DB_URI;
        } else {
          process.env.DB_URI = previousDBURI;
        }
        await env.dbPool.query(
          `DROP TRIGGER reject_x86_sbom_platform_status ON external_image_sbom_platform_status`,
        );
        await env.dbPool.query(`DROP FUNCTION reject_x86_sbom_platform_status()`);
      }
    });

    it('keeps legacy credentials compatible and scopes typed pull behavior to the submitting team', async () => {
      const registry = env.createImage.split('/')[0];
      await env.dbPool.query(
        `DELETE FROM work_queue WHERE channel = 'external_image_sbom' AND payload->>'digest' = $1`,
        [createdDigest],
      );
      await env.dbPool.query(`DELETE FROM external_image_sbom WHERE digest = $1`, [createdDigest]);
      await env.dbPool.query(`DELETE FROM external_image_sbom_platform_status WHERE digest = $1`, [createdDigest]);

      const legacyResponse = await env.client.post('/api/v1/external-image', {
        image_url: env.createImage,
        credentials: { username: 'legacy-user', password: 'legacy-password' },
      });
      expect(legacyResponse.status).toBe(201);
      const legacyBefore = await env.dbPool.query(
        `SELECT username, password
         FROM external_image_credential
         WHERE team_id = $1 AND registry = $2 AND image_name = 'test-image'`,
        [SEED_TEAM_ID, registry],
      );
      expect(legacyBefore.rows).toHaveLength(1);
      expect(legacyBefore.rows[0].username).toBe('legacy-user');
      expect(legacyBefore.rows[0].password).not.toBe('legacy-password');
      await env.dbPool.query(
        `INSERT INTO external_image_team
           (team_id, registry, image_name, image_tag, created_at, digest_monitoring_enabled)
         VALUES ('other-team', $1, 'test-image', 'latest', NOW(), true)`,
        [registry],
      );
      const legacyMonitoring = await env.dbPool.query(
        `SELECT team_id, digest_monitoring_enabled
         FROM external_image_team
         WHERE registry = $1 AND image_name = 'test-image' AND image_tag = 'latest'`,
        [registry],
      );
      expect(legacyMonitoring.rows).toHaveLength(2);
      expect(legacyMonitoring.rows).toEqual(expect.arrayContaining([
        { team_id: SEED_TEAM_ID, digest_monitoring_enabled: true },
        { team_id: 'other-team', digest_monitoring_enabled: true },
      ]));

      await env.dbPool.query(
        `DELETE FROM work_queue WHERE channel = 'external_image_sbom' AND payload->>'digest' = $1`,
        [createdDigest],
      );
      await env.dbPool.query(`DELETE FROM external_image_sbom_platform_status WHERE digest = $1`, [createdDigest]);

      const typedResponse = await env.client.post('/api/v1/external-image', {
        image_url: env.createImage,
        credentials: { type: 'basic', username: 'typed-user', password: 'typed-password' },
      });
      expect(typedResponse.status).toBe(201);
      expect(typedResponse.data).toEqual(expect.objectContaining({
        enqueued: true,
        deduplicated: false,
      }));

      const duplicateTypedResponse = await env.client.post('/api/v1/external-image', {
        image_url: env.createImage,
        credentials: { type: 'basic', username: 'replacement-user', password: 'replacement-password' },
      });
      expect(duplicateTypedResponse.status).toBe(201);
      expect(duplicateTypedResponse.data).toEqual(expect.objectContaining({
        enqueued: false,
        deduplicated: true,
      }));

      const queued = await env.dbPool.query(
        `SELECT q.payload->>'credential_id' AS credential_id,
                q.payload->>'registry' AS queued_registry,
                q.payload->>'image_name' AS queued_image_name,
                c.credential_type,
                c.username,
                c.password,
                c.delete_after > NOW() AS is_live
         FROM work_queue q
         JOIN external_image_pull_credential c
           ON c.id = q.payload->>'credential_id'
         WHERE q.channel = 'external_image_sbom'
           AND q.payload->>'digest' = $1`,
        [createdDigest],
      );
      expect(queued.rows).toHaveLength(1);
      expect(queued.rows[0]).toEqual(expect.objectContaining({
        queued_registry: registry,
        queued_image_name: 'test-image',
        credential_type: 'basic',
        username: 'typed-user',
        is_live: true,
      }));
      expect(queued.rows[0].credential_id).toBeTruthy();
      expect(queued.rows[0].password).not.toBe('typed-password');

      const pullCredentialCount = await env.dbPool.query(
        `SELECT COUNT(*)::int AS count
         FROM external_image_pull_credential
         WHERE team_id = $1 AND registry = $2 AND image_name = 'test-image'`,
        [SEED_TEAM_ID, registry],
      );
      expect(pullCredentialCount.rows).toEqual([{ count: 1 }]);

      const legacyAfter = await env.dbPool.query(
        `SELECT username, password
         FROM external_image_credential
         WHERE team_id = $1 AND registry = $2 AND image_name = 'test-image'`,
        [SEED_TEAM_ID, registry],
      );
      expect(legacyAfter.rows).toEqual(legacyBefore.rows);

      const typedMonitoring = await env.dbPool.query(
        `SELECT team_id, digest_monitoring_enabled
         FROM external_image_team
         WHERE registry = $1 AND image_name = 'test-image' AND image_tag = 'latest'`,
        [registry],
      );
      expect(typedMonitoring.rows).toHaveLength(2);
      expect(typedMonitoring.rows).toEqual(expect.arrayContaining([
        { team_id: SEED_TEAM_ID, digest_monitoring_enabled: false },
        { team_id: 'other-team', digest_monitoring_enabled: true },
      ]));

      const resumedLegacyResponse = await env.client.post('/api/v1/external-image', {
        image_url: env.createImage,
        credentials: { username: 'legacy-user', password: 'legacy-password' },
      });
      expect(resumedLegacyResponse.status).toBe(201);

      const resumedLegacyMonitoring = await env.dbPool.query(
        `SELECT team_id, digest_monitoring_enabled
         FROM external_image_team
         WHERE registry = $1 AND image_name = 'test-image' AND image_tag = 'latest'`,
        [registry],
      );
      expect(resumedLegacyMonitoring.rows).toHaveLength(2);
      expect(resumedLegacyMonitoring.rows).toEqual(expect.arrayContaining([
        { team_id: SEED_TEAM_ID, digest_monitoring_enabled: true },
        { team_id: 'other-team', digest_monitoring_enabled: true },
      ]));
    });
  });

  describe('Phase 3 — Auth', () => {
    it('POST /external-image without token returns 401', async () => {
      const res = await env.client.postNoAuth('/api/v1/external-image', {
        image_url: env.createImage,
      });
      expect(res.status).toBe(401);
    });

    it('GET /external-image without token returns 401', async () => {
      const res = await env.client.getNoAuth(`/api/v1/external-image?sha=${encodeURIComponent(createdDigest)}`);
      expect(res.status).toBe(401);
    });

    it('POST /external-image with invalid token returns 401', async () => {
      const badClient = new HttpClient(env.baseUrl, 'invalid-token');
      const res = await badClient.post('/api/v1/external-image', {
        image_url: env.createImage,
      });
      expect(res.status).toBe(401);
    });
  });
});
