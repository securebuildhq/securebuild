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
  pool?: Piscina<ReturnType<typeof move>, SBOMResult>;
  metrics?: ReturnType<typeof createSBOMPoolMetrics>;
}

const runtime = globalThis as typeof globalThis & { sbomPool?: PoolState };
const state: PoolState = runtime.sbomPool ??= { options: getSBOMPoolOptions() };

export function registerSBOMPoolMetrics() {
  state.metrics ??= createSBOMPoolMetrics(state.options, () => state.pool);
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

// Takes ownership of the input buffers. Several tags can resolve to the
// same digest, so only transfer each buffer once, preserving input order.
export function runSBOMTask(task: SBOMTask, signal: AbortSignal): Promise<ArrayBuffer> {
  return withTrace('lib.sbom.runSBOMTask', async span => {
    const { mode } = task;
    let outcome: JobOutcome = 'failed';
    try {
      signal.throwIfAborted();
      const workers = getPool();
      span?.setAttribute('sbom.mode', mode);
      span?.setAttribute('sbom.documents', task.documents.length);
      span?.setAttribute('sbom.queue_size', workers.queueSize);
      if (workers.queueSize >= workers.options.maxQueue) {
        outcome = 'rejected';
        throw new SBOMPoolBusyError('SBOM worker queue is full');
      }
      // Node's monotonic clock has the same origin on all worker threads.
      const submittedAt = performance.now();
      const result = await workers.run(move({
        [valueSymbol]: task,
        [transferableSymbol]: [...new Set(task.documents)],
      }), { signal });
      if ('unsupportedFormat' in result) {
        throw new UnsupportedSBOMFormatError(result.unsupportedFormat);
      }
      outcome = 'completed';
      state.metrics?.wait.record((result.startedAt - submittedAt) / 1000, { mode });
      state.metrics?.run.record(result.runMs / 1000, { mode });
      return result.body;
    } finally {
      if (outcome === 'failed' && signal.aborted) outcome = 'canceled';
      state.metrics?.jobs.add(1, { mode, outcome });
    }
  });
}
