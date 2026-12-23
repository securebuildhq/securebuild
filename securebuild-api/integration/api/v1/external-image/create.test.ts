import * as path from 'path';
import {
  SEED_TEAM_ID,
  TEST_ENCRYPTION_SECRET,
  setupTestEnvironment,
  TestEnvironment,
} from '../../../fixtures/environment';
import { HttpClient } from '../../../fixtures/http-client';
import { decryptPassword, encryptPassword } from '@/lib/externalimage/credential-crypto';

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

  it('rotates only matching registry credentials and accepts the same rotation twice', async () => {
    const originalSecret = process.env.EXTERNAL_REGISTRY_ENCRYPTION_SECRET;
    process.env.EXTERNAL_REGISTRY_ENCRYPTION_SECRET = TEST_ENCRYPTION_SECRET;
    try {
      const registry = 'rotation.example.com';
      const previous = { username: 'reader', password: 'old' };
      const credentials = { username: 'new-reader', password: 'new' };
      const portCredentials = { username: 'port-reader', password: 'port-only' };
      const portRegistry = registry + ':5000';
      const seeds = [
        [SEED_TEAM_ID, registry, 'one', 'reader', 'old'],
        [SEED_TEAM_ID, registry, 'two', 'reader', 'old'],
        [SEED_TEAM_ID, portRegistry, 'one', 'reader', 'old'],
        [SEED_TEAM_ID, registry + ':5001', 'one', 'reader', 'old'],
        [SEED_TEAM_ID, registry + '.other:5000', 'similar-host', 'reader', 'old'],
        [SEED_TEAM_ID, registry, 'three', 'reader', 'different'],
        ['other-team', registry, 'four', 'reader', 'old'],
        [SEED_TEAM_ID, 'other.example.com', 'five', 'reader', 'old'],
      ];
      for (const [team, host, repo, user, pass] of seeds) {
        await env.dbPool.query(
          'INSERT INTO external_image_credential (team_id, registry, image_name, username, password, created_at) VALUES ($1,$2,$3,$4,$5,NOW())',
          [team, host, repo, user, await encryptPassword(pass)]);
      }
      const url = env.baseUrl + '/api/v1/external-image/credentials';
      const patch = (token: string, next = credentials, host = registry, old = previous) => fetch(url, {
        method: 'PATCH',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ registry: host, previous: old, credentials: next }),
      });
      expect((await patch('invalid')).status).toBe(401);
      expect((await patch(env.token, { username: 'reader', password: '' })).status).toBe(400);
      expect((await patch(env.token)).status).toBe(204);
      expect((await patch(env.token)).status).toBe(204);
      expect((await patch(env.token, portCredentials, portRegistry, credentials)).status).toBe(204);
      for (const [team, host, repo, user, pass] of seeds) {
        const { rows } = await env.dbPool.query(
          'SELECT username, password FROM external_image_credential WHERE team_id=$1 AND registry=$2 AND image_name=$3',
          [team, host, repo]);
        let expected = { username: user, password: pass };
        if (repo === 'one' || repo === 'two') expected = credentials;
        if (host === portRegistry) expected = portCredentials;
        expect({ username: rows[0].username, password: await decryptPassword(rows[0].password) }).toEqual(expected);
      }
    } finally {
      if (originalSecret === undefined) delete process.env.EXTERNAL_REGISTRY_ENCRYPTION_SECRET;
      else process.env.EXTERNAL_REGISTRY_ENCRYPTION_SECRET = originalSecret;
    }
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
