import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { getSBOMPoolOptions } from '../data/param';

it('keeps the default limits for missing, invalid, or conflicting overrides', () => {
  const defaults = { minThreads: 1, maxThreads: 2, maxQueue: 2, idleTimeout: 60_000 };
  expect(getSBOMPoolOptions({})).toEqual(defaults);
  expect(getSBOMPoolOptions({
    SBOM_POOL_MIN_THREADS: '2',
    SBOM_POOL_MAX_THREADS: '4',
    SBOM_POOL_MAX_QUEUE: '8',
    SBOM_POOL_IDLE_TIMEOUT_MS: '0',
  })).toEqual({ minThreads: 2, maxThreads: 4, maxQueue: 8, idleTimeout: 0 });

  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(getSBOMPoolOptions({
      SBOM_POOL_MIN_THREADS: '3',
      SBOM_POOL_MAX_THREADS: '0',
      SBOM_POOL_MAX_QUEUE: '2.5',
      SBOM_POOL_IDLE_TIMEOUT_MS: '2147483648',
    })).toEqual(defaults);
    expect(getSBOMPoolOptions({ SBOM_POOL_MIN_THREADS: '0', SBOM_POOL_MAX_THREADS: '1' }).minThreads).toBe(1);
    expect(warn).toHaveBeenCalledTimes(5);
  } finally {
    warn.mockRestore();
  }
});

it('reports custom capacity, saturation, job outcomes and timings through OpenTelemetry', async () => {
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    SBOM_POOL_MIN_THREADS: '1',
    SBOM_POOL_MAX_THREADS: '1',
    SBOM_POOL_MAX_QUEUE: '1',
    SBOM_POOL_IDLE_TIMEOUT_MS: '500',
  });
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter });
  const provider = new MeterProvider({ readers: [reader] });
  metrics.setGlobalMeterProvider(provider);

  async function snapshot() {
    await provider.forceFlush();
    const data = exporter.getMetrics().at(-1)!.scopeMetrics.flatMap(scope => scope.metrics);
    return (name: string) => data.find(m => m.descriptor.name === `securebuild_sbom_pool_${name}`)!.dataPoints;
  }

  try {
    expect(getSBOMPoolOptions()).toEqual({ minThreads: 1, maxThreads: 1, maxQueue: 1, idleTimeout: 500 });
    const { registerSBOMPoolMetrics, runSBOMTask, SBOMPoolBusyError } = await import('./pool');
    registerSBOMPoolMetrics();
    const idle = await snapshot();
    expect(idle('active_threads')[0].value).toBe(0);
    expect(idle('queue_size')[0].value).toBe(0);
    expect(idle('max_threads')[0].value).toBe(1);
    expect(idle('max_queue')[0].value).toBe(1);
    expect(idle('jobs')).toContainEqual(expect.objectContaining({
      attributes: { mode: 'single', outcome: 'rejected' }, value: 0,
    }));

    const read = Promise.withResolvers<ArrayBuffer[]>();
    const downloading = runSBOMTask({ mode: 'merge', documents: () => read.promise }, new AbortController().signal);
    const loading = await snapshot();
    expect(loading('reserved')[0].value).toBe(1);
    expect(loading('active_threads')[0].value).toBe(0);
    expect(loading('queue_size')[0].value).toBe(0);
    const failed = runSBOMTask({
      mode: 'merge', documents: async () => { throw new Error('read failed'); },
    }, new AbortController().signal);
    const overflow = jest.fn();
    await expect(runSBOMTask({ mode: 'merge', documents: overflow }, new AbortController().signal))
      .rejects.toThrow(SBOMPoolBusyError);
    expect(overflow).not.toHaveBeenCalled();
    await expect(failed).rejects.toThrow('read failed');
    read.resolve([]);
    await expect(downloading).resolves.toBeNull();

    const controllerDuringRead = new AbortController();
    const canceled = runSBOMTask({ mode: 'merge', documents: async () => [] }, controllerDuringRead.signal);
    controllerDuringRead.abort();
    await expect(canceled).rejects.toMatchObject({ name: 'AbortError' });
    const afterReads = await snapshot();
    expect(afterReads('reserved')[0].value).toBe(0);
    expect(afterReads('read_seconds')).toMatchObject([{ attributes: { mode: 'merge' }, value: { count: 3 } }]);
    for (const outcome of ['rejected', 'empty', 'failed', 'canceled']) {
      expect(afterReads('jobs')).toContainEqual(expect.objectContaining({
        attributes: { mode: 'merge', outcome }, value: 1,
      }));
    }

    const run = (json = '{}', signal = new AbortController().signal) =>
      runSBOMTask({ mode: 'single', documents: [new TextEncoder().encode(json).buffer] }, signal);

    // Capture the gauges before the event loop can deliver a worker reply.
    const pending = [run(), run()];
    const busy = snapshot();
    await expect(run()).rejects.toThrow(SBOMPoolBusyError);
    expect((await busy)('reserved')[0].value).toBe(2);
    expect((await busy)('active_threads')[0].value).toBe(1);
    expect((await busy)('queue_size')[0].value).toBe(1);
    await Promise.all(pending);
    await expect(run('{')).rejects.toThrow();
    await expect(run('{}', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });

    // An abort terminates the only worker. Its replacement must drain the
    // queue without waiting for another submission to start a worker.
    const controller = new AbortController();
    const running = run(JSON.stringify({ data: 'x'.repeat(1_000_000) }), controller.signal);
    const queued = run();
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
    await expect(queued).resolves.toBeDefined();

    const drained = await snapshot();
    expect(drained('reserved')[0].value).toBe(0);
    expect(drained('active_threads')[0].value).toBe(0);
    expect(drained('queue_size')[0].value).toBe(0);
    for (const [outcome, value] of Object.entries({ completed: 3, rejected: 1, failed: 1, canceled: 2 })) {
      expect(drained('jobs')).toContainEqual(expect.objectContaining({
        attributes: { mode: 'single', outcome }, value,
      }));
    }
    for (const name of ['wait_seconds', 'run_seconds']) {
      expect(drained(name)).toMatchObject([{ attributes: { mode: 'single' }, value: { count: 3 } }]);
    }
  } finally {
    metrics.disable();
    await provider.shutdown();
    env.restore();
  }
});
