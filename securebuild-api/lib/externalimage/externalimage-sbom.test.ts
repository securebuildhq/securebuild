import { getDB } from '../data/db';
import { getParam } from '../data/param';
import { getSBOM } from './blobstore';
import { getSBOMReport } from '../sbom/report';
import { runSBOMTask } from '../sbom/pool';
import { getBatchExternalSBOMRefs } from './externalimage';
import { adoptStoredSBOMPlatformStatuses } from './sbom-status';

jest.mock('../sbom/pool', () => ({ runSBOMTask: jest.fn() }));
jest.mock('../data/db');
jest.mock('../data/param');
jest.mock('./blobstore');
jest.mock('./sbom-status');

it('bounds concurrent reads of authorized stored SBOMs', async () => {
  const storedDigests = Array.from({ length: 11 }, (_, index) => `sha256:stored-${index}`);
  const pending = 'sha256:pending';
  const inaccessible = 'sha256:inaccessible';
  const rows = [...storedDigests, pending].map(digest => ({
    digest,
    arch: 'x86_64',
    source: 'syft',
    is_in_object_store: digest !== pending,
    sbom_status: digest === pending ? 'pending' : 'succeeded',
    image_size_bytes: '1024',
  }));
  const query = jest.fn().mockResolvedValue({ rows });
  jest.mocked(getDB).mockReturnValue({ query } as unknown as ReturnType<typeof getDB>);
  jest.mocked(getParam).mockResolvedValue('unused-test-uri');
  jest.mocked(adoptStoredSBOMPlatformStatuses).mockResolvedValue(undefined);

  let inFlight = 0;
  let peakInFlight = 0;
  jest.mocked(getSBOM).mockImplementation(async digest => {
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    await Promise.resolve();
    inFlight--;
    return new TextEncoder().encode(JSON.stringify({ digest })).buffer;
  });

  const digests = [...storedDigests, pending, inaccessible];
  const result = await getBatchExternalSBOMRefs('team-1', digests, 'x86_64');

  expect(query).toHaveBeenCalledWith(expect.stringMatching(/AND EXISTS\s*\(/), ['team-1', 'x86_64', digests]);
  expect(getSBOM).not.toHaveBeenCalled();
  expect([...result.keys()]).toEqual(storedDigests);
  const signal = new AbortController().signal;
  const documents: ArrayBuffer[] = [];
  jest.mocked(runSBOMTask).mockImplementation(async task => {
    documents.push(...(typeof task.documents === 'function' ? await task.documents() : task.documents));
    return new ArrayBuffer(1);
  });
  await getSBOMReport('team-1', [...result.values()], 'merge', signal);
  expect(peakInFlight).toBe(8);
  expect(jest.mocked(getSBOM).mock.calls).toEqual(storedDigests.map(digest => [digest, 'x86_64', expect.any(AbortSignal)]));
  expect(documents.map(document => JSON.parse(new TextDecoder().decode(document)).digest)).toEqual(storedDigests);
  expect(result.has(pending)).toBe(false);
  expect(result.has(inaccessible)).toBe(false);
});
