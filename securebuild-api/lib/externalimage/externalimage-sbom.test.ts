import { getDB } from '../data/db';
import { getParam } from '../data/param';
import { getSBOM } from './blobstore';
import { getBatchExternalSboms } from './externalimage';
import { adoptStoredSBOMPlatformStatuses } from './sbom-status';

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
  const result = await getBatchExternalSboms('team-1', digests, 'x86_64');

  expect(query).toHaveBeenCalledWith(expect.stringMatching(/AND EXISTS\s*\(/), ['team-1', 'x86_64', digests]);
  expect(peakInFlight).toBe(8);
  expect(jest.mocked(getSBOM).mock.calls).toEqual(storedDigests.map(digest => [digest, 'x86_64']));
  for (const digest of storedDigests) {
    expect(result.get(digest)?.hasAccess).toBe(true);
    expect(new TextDecoder().decode(result.get(digest)?.sbom ?? undefined)).toBe(JSON.stringify({ digest }));
  }
  expect(result.get(pending)).toEqual(expect.objectContaining({ sbom: null, hasAccess: true }));
  expect(result.get(inaccessible)).toEqual(expect.objectContaining({ sbom: null, hasAccess: false }));
});
