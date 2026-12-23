import { getSBOM } from '../externalimage/blobstore';
import type { SBOMRef } from '../externalimage/externalimage';
import { getActiveSpan } from '../observability/tracing';
import { runSBOMTask } from './pool';
import type { SBOMTask } from './worker';

const readConcurrency = 8;

export class SBOMReadError extends Error {}

interface Report {
  body: ArrayBuffer;
  refs: SBOMRef[];
}

async function buildReport(refs: SBOMRef[], mode: SBOMTask['mode'], signal: AbortSignal): Promise<Report | null> {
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

interface SummaryJob {
  controller: AbortController;
  result: Promise<Report | null>;
  callers: number;
}

const summaries = new Map<string, SummaryJob>();

// Only share active summaries. Each caller has already independently resolved
// its tags, team ownership, architecture and published SBOM versions.
export async function getSBOMReport(teamId: string, refs: SBOMRef[], mode: SBOMTask['mode'], signal: AbortSignal) {
  signal.throwIfAborted();
  if (!refs.length) return null;
  if (mode !== 'summary') return buildReport(refs, mode, signal);

  // Join before reserving capacity so a full process can still serve callers
  // waiting for the same result. Only buildReport starts a new pool job.
  const key = JSON.stringify([teamId, refs]);
  let job = summaries.get(key);
  getActiveSpan()?.setAttribute('sbom.summary_shared', !!job);
  if (!job) {
    const controller = new AbortController();
    const result = buildReport(refs, mode, controller.signal).finally(() => {
      // A replacement may have started while an abandoned job was unwinding.
      if (summaries.get(key)?.controller === controller) summaries.delete(key);
    });
    job = { controller, result, callers: 0 };
    summaries.set(key, job);
  }

  return waitForSummary(key, job, signal);
}

async function waitForSummary(key: string, job: SummaryJob, signal: AbortSignal) {
  job.callers++;
  const canceled = Promise.withResolvers<never>();
  function onAbort() {
    canceled.reject(signal.reason);
    if (--job.callers === 0) {
      if (summaries.get(key) === job) summaries.delete(key);
      job.controller.abort();
    }
  }
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([job.result, canceled.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
