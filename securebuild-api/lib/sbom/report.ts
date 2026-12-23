import { getSBOM } from '../externalimage/blobstore';
import type { SBOMRef } from '../externalimage/externalimage';
import { runSBOMTask } from './pool';
import type { SBOMTask } from './worker';

const readConcurrency = 8;

export class SBOMReadError extends Error {}

interface Report {
  body: ArrayBuffer;
  refs: SBOMRef[];
}

export async function getSBOMReport(refs: SBOMRef[], mode: SBOMTask['mode'], signal: AbortSignal): Promise<Report | null> {
  signal.throwIfAborted();
  if (!refs.length) return null;

  // A request targets one architecture. Fetch each digest once, then restore
  // input order and duplicates for the merger and response headers.
  const buffers = new Map<string, ArrayBuffer>();
  const body = await runSBOMTask({
    mode,
    documents: async () => {
      const unique = [...new Map(refs.map(ref => [ref.digest, ref])).values()];
      const stop = new AbortController();
      const readSignal = AbortSignal.any([signal, stop.signal]);
      for (let i = 0; i < unique.length; i += readConcurrency) {
        readSignal.throwIfAborted();
        const batch = unique.slice(i, i + readConcurrency);
        const reads = batch.map(async ({ digest, arch }) => {
          try {
            const bytes = await getSBOM(digest, arch, readSignal);
            if (bytes.byteLength) buffers.set(digest, bytes);
          } catch (cause) {
            // Cancel sibling reads and retain the first error for the client.
            stop.abort(new SBOMReadError(`Failed to fetch SBOM for ${digest} (${arch})`, { cause }));
          }
        });
        await Promise.all(reads);
        readSignal.throwIfAborted();
      }
      return refs.flatMap(ref => buffers.get(ref.digest) ?? []);
    },
  }, signal);
  if (!body) return null;
  return { body, refs: refs.filter(ref => buffers.has(ref.digest)) };
}
