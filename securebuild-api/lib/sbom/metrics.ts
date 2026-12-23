import { metrics } from '@opentelemetry/api';
import type Piscina from 'piscina';
import type { SBOMTask } from './worker';

export type JobOutcome = 'completed' | 'rejected' | 'canceled' | 'failed' | 'empty';

export function createSBOMPoolMetrics(
  limits: { maxThreads: number; maxQueue: number },
  getWorkers: () => Pick<Piscina, 'threads' | 'idleThreads' | 'queueSize'> | undefined,
  getReserved: () => number,
) {
  const meter = metrics.getMeter('securebuild-api.sbom');
  const reserved = meter.createObservableGauge('securebuild_sbom_pool_reserved');
  const active = meter.createObservableGauge('securebuild_sbom_pool_active_threads');
  const queued = meter.createObservableGauge('securebuild_sbom_pool_queue_size');
  const maxThreads = meter.createObservableGauge('securebuild_sbom_pool_max_threads');
  const maxQueue = meter.createObservableGauge('securebuild_sbom_pool_max_queue');

  meter.addBatchObservableCallback(result => {
    const pool = getWorkers();
    result.observe(reserved, getReserved());
    result.observe(active, pool ? pool.threads.length - pool.idleThreads : 0);
    result.observe(queued, pool?.queueSize ?? 0);
    result.observe(maxThreads, limits.maxThreads);
    result.observe(maxQueue, limits.maxQueue);
  }, [reserved, active, queued, maxThreads, maxQueue]);

  const jobs = meter.createCounter('securebuild_sbom_pool_jobs');
  // Start at zero so the first rejection is visible as a counter increase.
  const modes: SBOMTask['mode'][] = ['single', 'merge', 'summary'];
  const outcomes: JobOutcome[] = ['completed', 'rejected', 'canceled', 'failed', 'empty'];
  for (const mode of modes) {
    for (const outcome of outcomes) jobs.add(0, { mode, outcome });
  }

  const timing = {
    unit: 's',
    advice: { explicitBucketBoundaries: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30] },
  };
  const read = meter.createHistogram('securebuild_sbom_pool_read_seconds', timing);
  const wait = meter.createHistogram('securebuild_sbom_pool_wait_seconds', timing);
  const run = meter.createHistogram('securebuild_sbom_pool_run_seconds', timing);
  return { jobs, read, wait, run };
}
