import { setImmediate as afterMicrotasks, setTimeout as delay } from 'node:timers/promises';
import { getDB } from '../data/db';
import { getParsedResultsDetails, getRawResult, getScanResultObject } from './blobstore';
import { BatchScanReadQueueFullError, getBatchExternalImageScans } from './externalimage';

jest.mock('../data/db', () => ({ getDB: jest.fn() }));
jest.mock('../data/param', () => ({ getParam: jest.fn() }));
jest.mock('../observability/tracing', () => ({
  traceFunction: (_name: string, callback: unknown) => callback,
}));
jest.mock('./blobstore', () => ({
  getParsedResultsDetails: jest.fn(),
  getRawResult: jest.fn(),
  getScanResultObject: jest.fn(),
}));
jest.mock('./sbom-status', () => ({ adoptStoredSBOMPlatformStatuses: jest.fn() }));

function scanRow(digest: string) {
  return {
    digest,
    is_in_object_store: true,
    selected_scan_generation_id: 'generation',
    raw_object_key: digest + '/raw',
    details_object_key: digest + '/details',
    scan_status: 'succeeded',
  };
}

function useScanRows(rows: ReturnType<typeof scanRow>[]) {
  const byDigest = new Map(rows.map(row => [row.digest, row]));
  const query = jest.fn(async (sql: string, args: [string, string[]]) => {
    const digests = args[1];
    const owned = digests.filter(digest => byDigest.has(digest));
    if (sql.includes('SELECT DISTINCT etag.digest')) {
      return { rows: owned.map(digest => ({ digest })) };
    }
    return { rows: owned.map(digest => byDigest.get(digest)) };
  });
  jest.mocked(getDB).mockReturnValue({ query } as unknown as ReturnType<typeof getDB>);
}

function digests(prefix: string) {
  return Array.from({ length: 20 }, (_, index) => prefix + index);
}

describe('getBatchExternalImageScans', () => {
  beforeEach(() => jest.resetAllMocks());
  afterEach(() => jest.restoreAllMocks());

  it('limits reads per batch and across batches while keeping scan results in input order', async () => {
    const first = digests('first-');
    const second = digests('second-');
    useScanRows([...first, ...second].map(scanRow));

    const activeByBatch = [0, 0];
    const peakByBatch = [0, 0];
    let peak = 0;
    jest.mocked(getScanResultObject).mockImplementation(async key => {
      const batch = key.startsWith('first-') ? 0 : 1;
      activeByBatch[batch]++;
      peakByBatch[batch] = Math.max(peakByBatch[batch], activeByBatch[batch]);
      peak = Math.max(peak, activeByBatch[0] + activeByBatch[1]);
      await delay(key.endsWith('-0/details') ? 5 : 1);
      activeByBatch[batch]--;
      return key;
    });

    const [firstResults, secondResults] = await Promise.all([
      getBatchExternalImageScans('team', first, 'x86_64', 'parsed'),
      getBatchExternalImageScans('team', second, 'x86_64', 'parsed'),
    ]);

    expect(peakByBatch[0]).toBe(8);
    expect(peakByBatch[1]).toBeLessThanOrEqual(8);
    expect(peak).toBe(12);
    expect([...firstResults.values()].map(row => row.scanResult)).toEqual(first.map(digest => digest + '/details'));
    expect([...secondResults.values()].map(row => row.scanResult)).toEqual(second.map(digest => digest + '/details'));
  });

  it('keeps the selected generation and legacy raw reads and skips missing or unowned objects', async () => {
    const selected = scanRow('selected');
    const legacy = { ...scanRow('legacy'), selected_scan_generation_id: '', scan_status: 'running' };
    const missing = { ...legacy, digest: 'missing', is_in_object_store: false };
    useScanRows([selected, legacy, missing]);
    jest.mocked(getScanResultObject).mockResolvedValue('current raw');
    jest.mocked(getRawResult).mockResolvedValue('legacy raw');

    const result = await getBatchExternalImageScans('team', ['selected', 'legacy', 'missing', 'unowned'], 'aarch64', 'raw');

    expect(getScanResultObject).toHaveBeenCalledTimes(1);
    expect(getScanResultObject).toHaveBeenCalledWith('selected/raw', expect.any(AbortSignal));
    expect(getRawResult).toHaveBeenCalledTimes(1);
    expect(getRawResult).toHaveBeenCalledWith('legacy', 'aarch64', expect.any(AbortSignal));
    expect(getParsedResultsDetails).not.toHaveBeenCalled();
    expect(result.get('selected')).toMatchObject({ scanResult: 'current raw', hasAccess: true });
    expect(result.get('legacy')).toMatchObject({ scanResult: 'legacy raw', scanStatus: 'running', hasAccess: true });
    expect(result.get('missing')).toMatchObject({ scanResult: null, hasAccess: true });
    expect(result.get('unowned')).toMatchObject({ scanResult: null, hasAccess: false });
  });

  it('returns metadata-only results while the shared read slots are busy', async () => {
    const first = digests('first-');
    const second = digests('second-');
    const pending = { ...scanRow('pending'), selected_scan_generation_id: '', is_in_object_store: false };
    useScanRows([...first.map(scanRow), ...second.map(scanRow), pending]);
    const held = Promise.withResolvers<void>();
    const read = jest.mocked(getScanResultObject);
    read.mockImplementation(async key => {
      await held.promise;
      return key;
    });

    const busy = Promise.all([
      getBatchExternalImageScans('team', first, 'x86_64', 'parsed'),
      getBatchExternalImageScans('team', second, 'x86_64', 'parsed'),
    ]);
    try {
      await afterMicrotasks();
      expect(read).toHaveBeenCalledTimes(12);

      const metadata = getBatchExternalImageScans('team', ['pending'], 'x86_64', 'parsed');
      const result = await Promise.race([metadata, afterMicrotasks('waiting for read slot')]);
      expect(result).toEqual(new Map([['pending', expect.objectContaining({ scanResult: null, hasAccess: true })]]));
      expect(read).toHaveBeenCalledTimes(12);
    } finally {
      held.resolve();
      await busy;
    }
  });

  it('rejects a full queue and admits a live batch as soon as a queued request disconnects', async () => {
    const activeDigests = digests('active-').slice(0, 12);
    const waitingDigests = digests('waiting-').slice(0, 8);
    useScanRows([...activeDigests, ...waitingDigests, 'disconnected', 'live'].map(scanRow));
    const held = Promise.withResolvers<void>();
    const read = jest.mocked(getScanResultObject);
    read.mockImplementation(async key => {
      if (key.startsWith('active-')) await held.promise;
      return key;
    });

    const active = Promise.allSettled([
      getBatchExternalImageScans('team', activeDigests.slice(0, 8), 'x86_64', 'parsed'),
      getBatchExternalImageScans('team', activeDigests.slice(8), 'x86_64', 'parsed'),
    ]);
    const controller = new AbortController();
    const waiting: Promise<unknown>[] = [];
    try {
      await afterMicrotasks();
      expect(read).toHaveBeenCalledTimes(12);

      const disconnected = getBatchExternalImageScans('team', ['disconnected'], 'x86_64', 'parsed', controller.signal).catch(error => error);
      const queued = Promise.allSettled(Array.from({ length: 12 }, (_, index) =>
        getBatchExternalImageScans('team', index === 11 ? waitingDigests.slice(0, 7) : waitingDigests, 'x86_64', 'parsed'),
      ));
      waiting.push(disconnected, queued);
      const stillWaiting = Symbol();
      await afterMicrotasks();
      expect(await Promise.race([disconnected, afterMicrotasks(stillWaiting)])).toBe(stillWaiting);

      const rejected = getBatchExternalImageScans('team', ['live'], 'x86_64', 'parsed').catch(error => error);
      waiting.push(rejected);
      expect(await Promise.race([rejected, afterMicrotasks(stillWaiting)])).toBeInstanceOf(BatchScanReadQueueFullError);

      controller.abort(new Error('client disconnected'));
      expect(await Promise.race([disconnected, afterMicrotasks(stillWaiting)])).toBe(controller.signal.reason);
      const live = getBatchExternalImageScans('team', ['live'], 'x86_64', 'parsed');
      waiting.push(live.catch(() => undefined));
      expect(await Promise.race([live, afterMicrotasks(stillWaiting)])).toBe(stillWaiting);

      held.resolve();
      expect((await live).get('live')?.scanResult).toBe('live/details');
      expect(read).not.toHaveBeenCalledWith('disconnected/details', expect.anything());
    } finally {
      controller.abort();
      held.resolve();
      await Promise.all([active, ...waiting]);
    }
  });

  it('aborts an active read on disconnect and transfers its slot after it unwinds', async () => {
    const activeDigests = digests('active-').slice(0, 11);
    useScanRows([...activeDigests, 'disconnected', 'live'].map(scanRow));
    const held = Promise.withResolvers<void>();
    const canceled = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    const read = jest.mocked(getScanResultObject);
    read.mockImplementation(async (key, signal) => {
      if (key === 'disconnected/details' && signal) {
        const aborted = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        await Promise.race([aborted, cleanup.promise]);
        canceled.resolve();
        await cleanup.promise;
        signal.throwIfAborted();
      }
      if (key.startsWith('active-')) await held.promise;
      return key;
    });

    const controller = new AbortController();
    const active = Promise.allSettled([
      getBatchExternalImageScans('team', activeDigests.slice(0, 8), 'x86_64', 'parsed'),
      getBatchExternalImageScans('team', activeDigests.slice(8), 'x86_64', 'parsed'),
    ]);
    const disconnected = getBatchExternalImageScans('team', ['disconnected'], 'x86_64', 'parsed', controller.signal).catch(error => error);
    const live = getBatchExternalImageScans('team', ['live'], 'x86_64', 'parsed');
    const liveSettled = live.catch(() => undefined);
    const stillWaiting = Symbol();
    try {
      await afterMicrotasks();
      expect(read).toHaveBeenCalledTimes(12);
      controller.abort(new Error('client disconnected'));
      expect(await Promise.race([canceled.promise, afterMicrotasks(stillWaiting)])).toBeUndefined();
      expect(await Promise.race([live, afterMicrotasks(stillWaiting)])).toBe(stillWaiting);

      cleanup.resolve();
      expect(await disconnected).toBe(controller.signal.reason);
      expect((await live).get('live')?.scanResult).toBe('live/details');
    } finally {
      controller.abort();
      cleanup.resolve();
      held.resolve();
      await Promise.all([active, disconnected, liveSettled]);
    }
  });

  it('aborts stalled reads and lets a queued batch use the released slots', async () => {
    jest.useFakeTimers();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const first = digests('first-');
      const second = digests('second-');
      useScanRows([...first, ...second, 'healthy'].map(scanRow));

      const read = jest.mocked(getScanResultObject);
      read.mockImplementation(async key => {
        if (key === 'healthy/details') return 'healthy scan';
        // Model a non-cancellable preflight lookup that never returns.
        return new Promise(() => {});
      });

      const stalled = Promise.allSettled([
        getBatchExternalImageScans('team', first, 'x86_64', 'parsed'),
        getBatchExternalImageScans('team', second, 'x86_64', 'parsed'),
      ]);
      await jest.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalledTimes(12);
      const signals = read.mock.calls.map(([, signal]) => signal);

      const healthy = getBatchExternalImageScans('team', ['healthy'], 'x86_64', 'parsed');
      await jest.advanceTimersByTimeAsync(9_999);
      expect(read).toHaveBeenCalledTimes(12);
      expect(signals.every(signal => signal?.aborted === false)).toBe(true);

      await jest.advanceTimersByTimeAsync(1);
      expect(signals.every(signal => signal?.aborted === true)).toBe(true);
      expect((await healthy).get('healthy')?.scanResult).toBe('healthy scan');
      expect(await stalled).toEqual([
        { status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('Timed out reading scan object') }) },
        { status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('Timed out reading scan object') }) },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects a failed batch while a worker is still reading and frees the slots', async () => {
    const inputs = digests('image-');
    useScanRows(inputs.map(scanRow));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const held = Promise.withResolvers<void>();
    let active = 0;
    const read = jest.mocked(getScanResultObject);
    const failure = new Error('missing scan object');
    read.mockImplementation(async key => {
      if (key === 'image-0/details') throw failure;
      active++;
      await held.promise;
      active--;
      return key;
    });

    const first = getBatchExternalImageScans('team', inputs, 'x86_64', 'parsed').catch(error => error);
    try {
      expect(await Promise.race([first, afterMicrotasks('waiting for other reads')])).toBe(failure);
      expect(active).toBeGreaterThan(0);
      expect(read.mock.calls.length).toBeLessThanOrEqual(8);
    } finally {
      held.resolve();
      await first;
      await afterMicrotasks();
    }
    expect(active).toBe(0);

    read.mockClear();
    read.mockImplementation(async key => key);
    const result = await getBatchExternalImageScans('team', inputs, 'x86_64', 'parsed');
    expect(result.size).toBe(inputs.length);
    expect(read).toHaveBeenCalledTimes(inputs.length);
  });
});
