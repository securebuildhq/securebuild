import { NextRequest } from 'next/server';
import { getBatchExternalSBOMRefs, getExternalImageSBOMRef, teamOwnsDigest, type SBOMRef } from '@/lib/externalimage/externalimage';
import { findServiceAccountWithValue } from '@/lib/team/service-account';
import type * as merger from '@/lib/sbom/merger';
import * as pool from '@/lib/sbom/pool';
import { getSBOM } from '@/lib/externalimage/blobstore';
import { getActiveSpan } from '@/lib/observability/tracing';
import { GET } from './route';

jest.mock('@/lib/data/param', () => ({
  getSBOMPoolOptions: () => jest.requireActual('@/lib/data/param').getSBOMPoolOptions({}),
}));
jest.mock('@/lib/externalimage/blobstore', () => ({ getSBOM: jest.fn() }));

jest.mock('@/lib/externalimage/externalimage', () => ({
  getBatchExternalSBOMRefs: jest.fn(),
  getExternalImageSBOMRef: jest.fn(),
  teamOwnsDigest: jest.fn(),
}));
jest.mock('@/lib/externalimage/registry', () => ({ parseImageRef: jest.fn() }));
jest.mock('@/lib/team/service-account', () => ({ findServiceAccountWithValue: jest.fn() }));
jest.mock('@/lib/observability/tracing', () => ({
  getActiveSpan: jest.fn(),
  withTrace: (_name: string, fn: () => unknown) => fn(),
  traceFunction: (_name: string, fn: unknown) => fn,
}));

function sbom(name: string): string {
  return JSON.stringify({
    SPDXID: 'SPDXRef-DOCUMENT',
    name,
    dataLicense: 'CC0-1.0',
    creationInfo: { created: '2026-10-05T00:00:00Z', creators: ['Tool: test'] },
    spdxVersion: 'SPDX-2.3',
    documentNamespace: `https://example.com/${name}`,
    packages: [{
      SPDXID: `SPDXRef-${name}`,
      name,
      versionInfo: '1.0',
      downloadLocation: 'NOASSERTION',
      filesAnalyzed: false,
      description: 'Unicode text: café 日本語',
    }],
    relationships: [{
      spdxElementId: 'SPDXRef-DOCUMENT',
      relationshipType: 'DESCRIBES',
      relatedSpdxElement: `SPDXRef-${name}`,
    }],
  }, null, 2);
}

function bytes(body: string): ArrayBuffer {
  return new TextEncoder().encode(body).buffer;
}

function ref(digest: string, arch: SBOMRef['arch'] = 'x86_64'): SBOMRef {
  return { digest, arch, source: 'syft', createdAt: null };
}

function mockBatch(first: string, second?: string, arch: SBOMRef['arch'] = 'x86_64') {
  const reports = new Map([['sha256:first', first]]);
  if (second !== undefined) reports.set('sha256:second', second);
  jest.mocked(getBatchExternalSBOMRefs).mockResolvedValue(
    new Map([...reports.keys()].map(digest => [digest, ref(digest, arch)])),
  );
  // Each fetch returns a fresh buffer for transfer to the worker.
  jest.mocked(getSBOM).mockImplementation(async digest => bytes(reports.get(digest)!));
}

function mockSingle(body: string, arch: SBOMRef['arch'] = 'x86_64') {
  jest.mocked(teamOwnsDigest).mockResolvedValue(true);
  jest.mocked(getExternalImageSBOMRef).mockResolvedValue(ref('sha256:first', arch));
  jest.mocked(getSBOM).mockImplementation(async () => bytes(body));
}

function request(arch?: string, summaryOnly = false): NextRequest {
  const architectureQuery = arch ? `&arch=${encodeURIComponent(arch)}` : '';
  return new NextRequest(`http://localhost/api/v1/external-image/sbom?digest=sha256:first&digest=sha256:second${architectureQuery}${summaryOnly ? '&summary=true' : ''}`, {
    headers: { Authorization: 'Bearer test-token' },
  });
}

function singleRequest(arch?: string, summaryOnly = false): NextRequest {
  const architectureQuery = arch ? `&arch=${encodeURIComponent(arch)}` : '';
  return new NextRequest(`http://localhost/api/v1/external-image/sbom?digest=sha256:first${architectureQuery}${summaryOnly ? '&summary=true' : ''}`, {
    headers: { Authorization: 'Bearer test-token' },
  });
}

describe('batch SBOM response', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.mocked(findServiceAccountWithValue).mockResolvedValue({
      teamId: 'test-team',
      serviceAccount: {
        id: 'test-account', name: 'test', createdAt: new Date(),
        expiresAt: null, expiresIn: null, lastUsedAt: null,
        partialValue: 'test', isSystem: false,
      },
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('returns the serialized merged document verbatim with JSON and image headers', async () => {
    mockBatch(sbom('first'), sbom('second'));
    const run = jest.spyOn(pool, 'runSBOMTask');

    const response = await GET(request());
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('application/json');
    expect(body).toBe(new TextDecoder().decode(await run.mock.results[0].value));
    const document = JSON.parse(body);
    expect(document.name).toBe('Combined SBOM');
    expect(document.packages.map((pkg: merger.SPDXPackage) => pkg.name)).toEqual(['first', 'second']);
    expect(document.packages[0].description).toBe('Unicode text: café 日本語');
    expect(document.relationships.map((rel: merger.SPDXRelationship) => rel.relatedSpdxElement))
      .toEqual(document.packages.map((pkg: merger.SPDXPackage) => pkg.SPDXID));
    expect(response.headers.get('X-SecureBuild-Image_Count')).toBe('2');
    expect(response.headers.get('X-SecureBuild-Image_Digest')).toBe('sha256:first,sha256:second');
    expect(response.headers.get('X-SecureBuild-SBOM_Source')).toBe('syft,syft');
    expect(getBatchExternalSBOMRefs).toHaveBeenCalledWith(
      'test-team',
      ['sha256:first', 'sha256:second'],
      'x86_64',
    );
  });

  it('summarizes the deduplicated merge without serializing the report on the API thread', async () => {
    const shared = sbom('shared');
    mockBatch(shared, shared, 'aarch64');
    const serialize = jest.spyOn(JSON, 'stringify');
    const serializedReports = () => serialize.mock.calls.filter(([value]) => (
      typeof value === 'object' && value !== null && 'packages' in value && 'relationships' in value
    ));

    // The response body and the summary should both be encoded in a worker.
    const document = await (await GET(request('arm64'))).json();
    expect(serializedReports()).toHaveLength(0);
    serialize.mockClear();
    const response = await GET(request('arm64', true));

    expect(response.status).toBe(200);
    expect(response.headers.get('X-SecureBuild-Architecture')).toBe('arm64');
    expect(response.headers.get('X-SecureBuild-SBOM_Source')).toBe('syft,syft');
    expect(document.packages).toHaveLength(1);
    expect(await response.json()).toEqual({
      format: 'SPDX 2.3',
      components: document.packages.length,
      dependencies: document.relationships.length,
      generatedAt: expect.any(String),
      tool: 'SecureBuild SBOM Merger',
    });
    expect(serializedReports()).toHaveLength(0);
    expect(getBatchExternalSBOMRefs).toHaveBeenLastCalledWith(
      'test-team', ['sha256:first', 'sha256:second'], 'aarch64',
    );
  });

  it('shares overlapping downloads and work, with independent responses and access checks', async () => {
    mockBatch(sbom('first'), sbom('second'));
    const run = jest.spyOn(pool, 'runSBOMTask');
    const leader = { setAttribute: jest.fn() };
    const follower = { setAttribute: jest.fn() };
    jest.mocked(getActiveSpan)
      .mockReturnValueOnce(leader as unknown as ReturnType<typeof getActiveSpan>)
      .mockReturnValueOnce(follower as unknown as ReturnType<typeof getActiveSpan>);
    const responses = await Promise.all([GET(request('amd64', true)), GET(request('amd64', true))]);
    expect(leader.setAttribute).toHaveBeenCalledWith('sbom.summary_shared', false);
    expect(follower.setAttribute).toHaveBeenCalledWith('sbom.summary_shared', true);
    expect(findServiceAccountWithValue).toHaveBeenCalledTimes(2);
    expect(getBatchExternalSBOMRefs).toHaveBeenCalledTimes(2);
    expect(getSBOM).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(1);
    const [first, second] = await Promise.all(responses.map(response => response.json()));
    expect(first).toMatchObject({ components: 2, dependencies: 2 });
    expect(second).toEqual(first);
    expect(responses[1].headers.get('X-SecureBuild-Image_Digest')).toBe('sha256:first,sha256:second');

    await GET(request('amd64', true));
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('lets a matching summary join at capacity and cancels only when both callers leave', async () => {
    mockSingle(sbom('first'));
    const full = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    jest.mocked(getSBOM).mockImplementation(async (_digest, _arch, signal) => {
      signals.push(signal!);
      if (signals.length === 4) full.resolve();
      await Promise.race([
        release.promise,
        new Promise<never>((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason))),
      ]);
      return bytes(sbom('first'));
    });
    const joined = Promise.withResolvers<void>();
    const setAttribute = (key: string, value: boolean) => {
      if (key === 'sbom.summary_shared' && value) joined.resolve();
    };
    jest.mocked(getActiveSpan).mockReturnValue({ setAttribute } as unknown as ReturnType<typeof getActiveSpan>);
    const start = (signal: AbortSignal) => {
      const req = singleRequest('amd64', true);
      return GET(new NextRequest(req.url, { headers: req.headers, signal }));
    };
    const first = new AbortController();
    const second = new AbortController();
    const leader = start(first.signal);
    const others = Array.from({ length: 3 }, () => GET(singleRequest()));
    try {
      await full.promise;
      expect((await GET(singleRequest())).status).toBe(503);
      const follower = start(second.signal);
      await joined.promise;
      expect(getSBOM).toHaveBeenCalledTimes(4);
      first.abort();
      expect((await leader).status).toBe(499);
      expect(signals.every(signal => !signal.aborted)).toBe(true);
      second.abort();
      expect((await follower).status).toBe(499);
      expect(signals.filter(signal => signal.aborted)).toHaveLength(1);
    } finally {
      release.resolve();
      await Promise.all(others);
    }
    expect((await GET(singleRequest('amd64', true))).status).toBe(200);
    expect(getSBOM).toHaveBeenCalledTimes(5);
  });

  it('returns a shared read failure to both callers and reads again on retry', async () => {
    mockSingle(sbom('first'));
    jest.mocked(getSBOM).mockRejectedValueOnce(new Error('storage failure'));
    const responses = await Promise.all([GET(singleRequest('amd64', true)), GET(singleRequest('amd64', true))]);
    expect(responses.map(r => r.status)).toEqual([500, 500]);
    expect(getSBOM).toHaveBeenCalledTimes(1);
    expect((await GET(singleRequest('amd64', true))).status).toBe(200);
    expect(getSBOM).toHaveBeenCalledTimes(2);
  });

  it('keeps inaccessible digests out of a concurrent summary', async () => {
    mockBatch(sbom('first'), sbom('second'));
    jest.mocked(getBatchExternalSBOMRefs).mockResolvedValueOnce(new Map([['sha256:first', ref('sha256:first')]]));
    const [partial, full] = await Promise.all([GET(request(undefined, true)), GET(request(undefined, true))]);
    expect(partial.headers.get('X-SecureBuild-Image_Digest')).toBe('sha256:first');
    expect((await partial.json()).components).toBe(1);
    expect((await full.json()).components).toBe(2);
  });

  it('checks ownership before joining a single summary', async () => {
    mockSingle(sbom('first'));
    jest.mocked(teamOwnsDigest).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const [ok, denied] = await Promise.all([GET(singleRequest(undefined, true)), GET(singleRequest(undefined, true))]);
    expect([ok.status, denied.status]).toEqual([200, 404]);
    expect(getSBOM).toHaveBeenCalledTimes(1);
  });

  it('summarizes a single CycloneDX SBOM for the requested architecture', async () => {
    mockSingle(JSON.stringify({
      bomFormat: 'CycloneDX',
      specVersion: '1.6',
      components: [{ name: 'package' }],
      dependencies: [],
      metadata: { timestamp: '2026-10-05T00:00:00Z', tools: { components: [{ name: 'test' }] } },
    }), 'aarch64');

    const response = await GET(singleRequest('arm64', true));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      format: 'CycloneDX 1.6', components: 1, dependencies: 0,
      generatedAt: '2026-10-05T00:00:00Z', tool: 'test',
    });
    expect(getExternalImageSBOMRef).toHaveBeenCalledWith('sha256:first', 'aarch64');
  });

  it('returns merged SBOMs for the requested architecture', async () => {
    mockBatch(sbom('first-arm64'), sbom('second-arm64'), 'aarch64');

    const response = await GET(request('arm64'));

    expect(response.status).toBe(200);
    expect(response.headers.get('X-SecureBuild-Architecture')).toBe('arm64');
    expect(getBatchExternalSBOMRefs).toHaveBeenCalledWith(
      'test-team',
      ['sha256:first', 'sha256:second'],
      'aarch64',
    );
  });

  it('returns a single SBOM for the requested architecture without falling back', async () => {
    mockSingle(sbom('single-arm64'), 'aarch64');

    const response = await GET(singleRequest('arm64'));

    expect(response.status).toBe(200);
    expect(response.headers.get('X-SecureBuild-Architecture')).toBe('arm64');
    expect(getExternalImageSBOMRef).toHaveBeenCalledWith('sha256:first', 'aarch64');
  });

  it('returns 404 instead of falling back when the requested architecture is unavailable', async () => {
    jest.mocked(teamOwnsDigest).mockResolvedValue(true);
    jest.mocked(getExternalImageSBOMRef).mockResolvedValue(null);

    const response = await GET(singleRequest('arm64'));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'SBOM not found' });
    expect(getExternalImageSBOMRef).toHaveBeenCalledWith('sha256:first', 'aarch64');
  });

  it('preserves the legacy single-image fallback when architecture is omitted', async () => {
    mockSingle(sbom('legacy-default'));

    const response = await GET(singleRequest());

    expect(response.status).toBe(200);
    expect(response.headers.has('X-SecureBuild-Architecture')).toBe(false);
    expect(getExternalImageSBOMRef).toHaveBeenCalledWith('sha256:first', undefined);
  });

  it('skips CPU work when the client disconnects during retrieval', async () => {
    const controller = new AbortController();
    const original = request();
    const aborted = new NextRequest(original.url, { headers: original.headers, signal: controller.signal });
    jest.mocked(getBatchExternalSBOMRefs).mockImplementation(async () => {
      controller.abort();
      return new Map([['sha256:first', ref('sha256:first')]]);
    });

    expect((await GET(aborted)).status).toBe(499);
    expect(getSBOM).not.toHaveBeenCalled();
  });

  it('rejects excess work before fetching any blobs, even with an empty worker queue', async () => {
    mockBatch(sbom('first'), sbom('second'));
    mockSingle(sbom('first'));
    const downloading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let reads = 0;
    jest.mocked(getSBOM).mockImplementation(async digest => {
      if (++reads === 4) downloading.resolve();
      await release.promise;
      return bytes(sbom(digest));
    });

    const pending = Array.from({ length: 4 }, () => GET(singleRequest()));
    try {
      await downloading.promise;
      for (const overflow of [singleRequest(), request(), request('amd64', true)]) {
        const response = await GET(overflow);
        expect(response.status).toBe(503);
        expect(response.headers.get('Retry-After')).toBe('1');
        expect(response.headers.has('X-SecureBuild-Image_Count')).toBe(false);
      }
      jest.mocked(getBatchExternalSBOMRefs).mockResolvedValueOnce(new Map());
      expect((await GET(request())).status).toBe(404);
      expect(getSBOM).toHaveBeenCalledTimes(4);
    } finally {
      release.resolve();
      const responses = await Promise.all(pending);
      expect(responses.map(r => r.status)).toEqual([200, 200, 200, 200]);
    }
    expect((await GET(request())).status).toBe(200);
  });

  it('cancels sibling reads after a failed download and skips later batches', async () => {
    const refs = Array.from({ length: 9 }, (_, i) => ref('sha256:' + i));
    jest.mocked(getBatchExternalSBOMRefs).mockResolvedValue(new Map(refs.map(r => [r.digest, r])));
    jest.mocked(getSBOM).mockRejectedValueOnce(new Error('storage failure'))
      .mockImplementation(async (_digest, _arch, signal) =>
        new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason))));
    const url = 'http://localhost/api/v1/external-image/sbom?' + refs.map(r => 'digest=' + r.digest).join('&');
    const response = await GET(new NextRequest(url, { headers: request().headers }));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to retrieve SBOM' });
    expect(getSBOM).toHaveBeenCalledTimes(8);
    expect(jest.mocked(getSBOM).mock.calls[1][2]?.aborted).toBe(true);
  });

  it('rejects an unsupported architecture', async () => {
    const response = await GET(request('s390x'));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'Invalid architecture. Supported: amd64, arm64',
    });
    expect(getBatchExternalSBOMRefs).not.toHaveBeenCalled();
  });

  it('returns the available SBOM verbatim when another requested SBOM is missing', async () => {
    const body = sbom('first');
    mockBatch(body);

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(body);
    expect(response.headers.get('X-SecureBuild-Image_Count')).toBe('1');
    expect(response.headers.get('X-SecureBuild-Image_Digest')).toBe('sha256:first');
    expect(response.headers.get('X-SecureBuild-SBOM_Source')).toBe('syft');
  });

  it('returns a JSON 404 when no requested SBOM is available', async () => {
    jest.mocked(getBatchExternalSBOMRefs).mockResolvedValue(new Map());

    const response = await GET(request());

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'No SBOMs found for the requested images' });
  });

  it.each([
    { mode: 'full report', summaryOnly: false },
    { mode: 'summary', summaryOnly: true },
  ])('explains why a mixed-format merge cannot return a $mode', async ({ summaryOnly }) => {
    const cycloneDX = JSON.stringify({
      bomFormat: 'CycloneDX',
      specVersion: '1.6',
      components: [{ name: 'package' }],
      dependencies: [],
    });
    mockBatch(sbom('first'), cycloneDX);

    const response = await GET(request('arm64', summaryOnly));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Multi-image SBOM merges require SPDX JSON with packages and relationships' });
  });

  it('returns a JSON 500 when the only available SBOM has malformed JSON', async () => {
    mockBatch('{invalid JSON');

    const response = await GET(request());

    expect(response.status).toBe(500);
    expect(response.headers.get('Content-Type')).toBe('application/json');
    expect(await response.json()).toEqual({ error: 'Failed to merge SBOMs' });
    expect(response.headers.has('X-SecureBuild-Image_Count')).toBe(false);
  });

  it('returns a JSON 500 when merging fails', async () => {
    mockBatch(sbom('first'), '{invalid JSON');

    const response = await GET(request());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to merge SBOMs' });
  });
});
