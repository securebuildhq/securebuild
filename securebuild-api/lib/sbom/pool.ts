import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import Piscina, { move, transferableSymbol, valueSymbol } from 'piscina';
import { getSBOMPoolOptions } from '../data/param';
import { withTrace } from '../observability/tracing';
import { UnsupportedSBOMFormatError } from './merger';
import { createSBOMPoolMetrics, type JobOutcome } from './metrics';
import type { SBOMResult, SBOMTask } from './worker';

export class SBOMPoolBusyError extends Error {}

// Next can load instrumentation and routes in separate bundles. Share the
// gauges' source and the worker limit across both, without starting idle workers.
interface PoolState {
  options: ReturnType<typeof getSBOMPoolOptions>;
  reserved: number;
  pool?: Piscina<ReturnType<typeof move>, SBOMResult>;
  metrics?: ReturnType<typeof createSBOMPoolMetrics>;
}

const runtime = globalThis as typeof globalThis & { sbomPool?: PoolState };
const state: PoolState = runtime.sbomPool ??= { options: getSBOMPoolOptions(), reserved: 0 };

export function registerSBOMPoolMetrics() {
  state.metrics ??= createSBOMPoolMetrics(state.options, () => state.pool, () => state.reserved);
}

function getPool() {
  if (!state.pool) {
    // A job can hold hundreds of megabytes of decompressed SBOMs. Bound
    // both CPU concurrency and the number of batches waiting in memory.
    state.pool = new Piscina({
      filename: join(process.cwd(), 'lib/sbom/worker.ts'),
      ...state.options,
    });
    state.pool.on('error', error => console.error('SBOM worker error:', error));
  }
  return state.pool;
}

// Reserve synchronously before starting any storage I/O. Checking queueSize
// alone would let a burst of requests all start downloading while it is zero.
type SBOMJob = {
  mode: SBOMTask['mode'];
  documents: ArrayBuffer[] | (() => Promise<ArrayBuffer[]>);
};

export function runSBOMTask(task: SBOMJob, signal: AbortSignal): Promise<ArrayBuffer | null> {
  return withTrace('lib.sbom.runSBOMTask', async span => {
    const { mode } = task;
    let outcome: JobOutcome = 'failed';
    let reserved = false;
    try {
      signal.throwIfAborted();
      span?.setAttribute('sbom.mode', mode);
      // Canceling a running job can remove a worker without freeing a queue
      // slot. Recheck at dispatch too, since the queue can change during I/O.
      const queueFull = (state.pool?.queueSize ?? 0) >= state.options.maxQueue;
      if (queueFull || state.reserved >= state.options.maxThreads + state.options.maxQueue) {
        outcome = 'rejected';
        throw new SBOMPoolBusyError('SBOM processing capacity exhausted');
      }
      state.reserved++;
      reserved = true;

      let documents = task.documents;
      if (typeof documents === 'function') {
        const started = performance.now();
        try {
          documents = await documents();
        } finally {
          state.metrics?.read.record((performance.now() - started) / 1000, { mode });
        }
        signal.throwIfAborted();
      }
      if (!documents.length) {
        outcome = 'empty';
        return null;
      }

      const workers = getPool();
      span?.setAttribute('sbom.documents', documents.length);
      span?.setAttribute('sbom.queue_size', workers.queueSize);
      if (workers.queueSize >= workers.options.maxQueue) {
        outcome = 'rejected';
        throw new SBOMPoolBusyError('SBOM worker queue is full');
      }
      // Node's monotonic clock has the same origin on all worker threads.
      const submittedAt = performance.now();
      const result = await workers.run(move({
        [valueSymbol]: { mode, documents },
        [transferableSymbol]: [...new Set(documents)],
      }), { signal });
      if ('unsupportedFormat' in result) {
        throw new UnsupportedSBOMFormatError(result.unsupportedFormat);
      }
      outcome = 'completed';
      state.metrics?.wait.record((result.startedAt - submittedAt) / 1000, { mode });
      state.metrics?.run.record(result.runMs / 1000, { mode });
      return result.body;
    } finally {
      if (reserved) state.reserved--;
      if (outcome === 'failed' && signal.aborted) outcome = 'canceled';
      state.metrics?.jobs.add(1, { mode, outcome });
    }
  });
}
