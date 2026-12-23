import { join } from 'node:path';
import Piscina, { move, transferableSymbol, valueSymbol } from 'piscina';
import { withTrace } from '../observability/tracing';
import { UnsupportedSBOMFormatError } from './merger';
import type { SBOMTask } from './worker';

export class SBOMPoolBusyError extends Error {}

type SBOMResult = ArrayBuffer | { unsupportedFormat: string };

let pool: Piscina<ReturnType<typeof move>, SBOMResult> | undefined;

function getPool() {
  if (!pool) {
    // A job can hold hundreds of megabytes of decompressed SBOMs. Bound
    // both CPU concurrency and the number of batches waiting in memory.
    pool = new Piscina<ReturnType<typeof move>, SBOMResult>({
      filename: join(process.cwd(), 'lib/sbom/worker.ts'),
      minThreads: 1,
      maxThreads: 2,
      maxQueue: 2,
      idleTimeout: 60_000,
    });
    pool.on('error', error => console.error('SBOM worker error:', error));
  }
  return pool;
}

// Takes ownership of the input buffers. Several tags can resolve to the
// same digest, so only transfer each buffer once, preserving input order.
export function runSBOMTask(task: SBOMTask, signal: AbortSignal): Promise<ArrayBuffer> {
  return withTrace('lib.sbom.runSBOMTask', async span => {
    signal.throwIfAborted();
    const workers = getPool();
    span?.setAttribute('sbom.mode', task.mode);
    span?.setAttribute('sbom.documents', task.documents.length);
    span?.setAttribute('sbom.queue_size', workers.queueSize);
    if (workers.queueSize >= workers.options.maxQueue) {
      throw new SBOMPoolBusyError('SBOM worker queue is full');
    }
    const result = await workers.run(move({
      [valueSymbol]: task,
      [transferableSymbol]: [...new Set(task.documents)],
    }), { signal });
    if ('unsupportedFormat' in result) {
      throw new UnsupportedSBOMFormatError(result.unsupportedFormat);
    }
    return result;
  });
}
