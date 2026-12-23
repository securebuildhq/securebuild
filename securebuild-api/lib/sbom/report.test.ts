import { getSBOM } from '../externalimage/blobstore';
import type { SBOMRef } from '../externalimage/externalimage';
import { runSBOMTask, SBOMPoolBusyError } from './pool';
import { getSBOMReport, SBOMReadError } from './report';

jest.mock('../externalimage/blobstore', () => ({ getSBOM: jest.fn() }));
jest.mock('./pool', () => ({ runSBOMTask: jest.fn(), SBOMPoolBusyError: class extends Error {} }));

const first: SBOMRef = { digest: 'first', arch: 'x86_64', source: 'syft', createdAt: 'v1' };
const second = { ...first, digest: 'second' };

function summary(signal: AbortSignal, refs = [first], team = 'team') {
  return getSBOMReport(team, refs, 'summary', signal);
}

const worker = jest.fn<Promise<ArrayBuffer>, [ArrayBuffer[], AbortSignal]>();

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(getSBOM).mockImplementation(async () => new ArrayBuffer(4));
  worker.mockImplementation(async () => new ArrayBuffer(8));
  jest.mocked(runSBOMTask).mockImplementation(async (task, signal) => {
    const documents = typeof task.documents === 'function' ? await task.documents() : task.documents;
    signal.throwIfAborted();
    return worker(documents, signal);
  });
});

it('keeps working for the other caller when the first disconnects', async () => {
  const read = Promise.withResolvers<ArrayBuffer>();
  jest.mocked(getSBOM).mockReturnValueOnce(read.promise);
  const controller = new AbortController();
  const leaving = summary(controller.signal);
  const staying = summary(new AbortController().signal);
  controller.abort();
  await expect(leaving).rejects.toMatchObject({ name: 'AbortError' });
  const shared = jest.mocked(getSBOM).mock.calls[0][2]!;
  expect(shared.aborted).toBe(false);
  read.resolve(new ArrayBuffer(4));
  await expect(staying).resolves.toMatchObject({ refs: [first] });
  expect(worker).toHaveBeenCalledTimes(1);
  expect(worker.mock.calls[0][1].aborted).toBe(false);
});

it('cancels the worker only after the last caller leaves', async () => {
  const started = Promise.withResolvers<AbortSignal>();
  worker.mockImplementationOnce((_documents, signal) => {
    started.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  const a = new AbortController();
  const b = new AbortController();
  const jobs = [summary(a.signal), summary(b.signal)];
  const workerSignal = await started.promise;
  b.abort();
  expect(workerSignal.aborted).toBe(false);
  a.abort();
  expect(workerSignal.aborted).toBe(true);
  await Promise.all(jobs.map(job => expect(job).rejects.toMatchObject({ name: 'AbortError' })));
  expect(worker).toHaveBeenCalledTimes(1);
});

it('drops an abandoned read immediately and keeps its replacement when the old read finishes', async () => {
  const old = Promise.withResolvers<ArrayBuffer>();
  const fresh = Promise.withResolvers<ArrayBuffer>();
  jest.mocked(getSBOM).mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  const a = new AbortController();
  const abandoned = summary(a.signal);
  a.abort();
  expect(jest.mocked(getSBOM).mock.calls[0][2]?.aborted).toBe(true);
  const replacement = summary(new AbortController().signal);
  old.resolve(new ArrayBuffer(4));
  await expect(abandoned).rejects.toMatchObject({ name: 'AbortError' });
  await new Promise<void>(resolve => setImmediate(resolve));
  const follower = summary(new AbortController().signal);
  fresh.resolve(new ArrayBuffer(4));
  await Promise.all([replacement, follower]);
  expect(getSBOM).toHaveBeenCalledTimes(2);
  expect(worker).toHaveBeenCalledTimes(1);
});

it('isolates teams, architectures, versions, input order, multiplicity and full reports', async () => {
  const signal = new AbortController().signal;
  await Promise.all([
    summary(signal), summary(signal, [first], 'other'),
    summary(signal, [{ ...first, arch: 'aarch64' }]),
    summary(signal, [{ ...first, createdAt: 'v2' }]),
    summary(signal, [first, second]), summary(signal, [second, first]),
    summary(signal, [first, first]),
    getSBOMReport('team', [first], 'single', signal),
    getSBOMReport('team', [first], 'single', signal),
  ]);
  expect(runSBOMTask).toHaveBeenCalledTimes(9);
  const duplicate = worker.mock.calls.find(([documents]) =>
    documents.length === 2 && documents[0] === documents[1]);
  expect(duplicate).toBeDefined();
});

it('shares errors without caching a read failure or a busy pool', async () => {
  const signal = new AbortController().signal;
  jest.mocked(getSBOM).mockRejectedValueOnce(new Error('storage error'));
  for (const error of [SBOMReadError, SBOMPoolBusyError]) {
    if (error === SBOMPoolBusyError) jest.mocked(runSBOMTask).mockRejectedValueOnce(new SBOMPoolBusyError());
    await Promise.all([summary(signal), summary(signal)].map(job => expect(job).rejects.toThrow(error)));
  }
  await expect(summary(signal)).resolves.toMatchObject({ refs: [first] });
  expect(getSBOM).toHaveBeenCalledTimes(2);
  expect(runSBOMTask).toHaveBeenCalledTimes(3);
  expect(worker).toHaveBeenCalledTimes(1);
});

it('stops the rest of a batch when a shared read fails', async () => {
  jest.mocked(getSBOM).mockRejectedValueOnce(new Error('unavailable')).mockImplementationOnce((_digest, _arch, signal) =>
    new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason))));
  const refs = Array.from({ length: 9 }, (_, i) => ({ ...first, digest: String(i) }));
  await expect(summary(new AbortController().signal, refs)).rejects.toThrow(SBOMReadError);
  expect(getSBOM).toHaveBeenCalledTimes(8);
  expect(jest.mocked(getSBOM).mock.calls[1][2]?.aborted).toBe(true);
  expect(worker).not.toHaveBeenCalled();
});
