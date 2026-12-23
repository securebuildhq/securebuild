import { runSBOMTask, SBOMPoolBusyError } from './pool';

// These saturation tests exercise the defaults even when the developer has
// configured their own pool limits in the shell.
jest.mock('../data/param', () => ({
  getSBOMPoolOptions: () => jest.requireActual('../data/param').getSBOMPoolOptions({}),
}));

function document(name: string) {
  return new TextEncoder().encode(JSON.stringify({
    spdxVersion: 'SPDX-2.3',
    packages: [{ name, SPDXID: 'SPDXRef-test' }],
    relationships: [],
  })).buffer;
}

function runSingle(name: string, signal = new AbortController().signal) {
  return runSBOMTask({ documents: [document(name)], mode: 'single' }, signal);
}

it('transfers a shared digest once while preserving duplicate inputs', async () => {
  const input = document('shared');
  const result = await runSBOMTask(
    { documents: [input, input], mode: 'summary' },
    new AbortController().signal,
  );
  expect(input.byteLength).toBe(0);
  expect(JSON.parse(new TextDecoder().decode(result!))).toMatchObject({
    components: 1,
    tool: 'SecureBuild SBOM Merger',
  });
});

it('limits outstanding jobs and routes concurrent responses back to the right caller', async () => {
  // Submit all jobs in one turn, before any worker replies can be handled.
  const names = ['one', 'two', 'three', 'four'];
  const jobs = names.map(name => runSingle(name));
  await expect(runSingle('overflow')).rejects.toThrow(SBOMPoolBusyError);
  const results = await Promise.all(jobs);
  expect(results.map(result => JSON.parse(new TextDecoder().decode(result!)).packages[0].name))
    .toEqual(names);
  await expect(runSingle('after drain')).resolves.toBeDefined();
});

it('skips disconnected requests before transferring any bytes', async () => {
  const input = document('unused');
  await expect(runSBOMTask({ documents: [input], mode: 'single' }, AbortSignal.abort()))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(input.byteLength).toBeGreaterThan(0);
});

it('skips downloads when canceling a running job leaves the queue full', async () => {
  await Promise.all([runSingle('warm first'), runSingle('warm second')]);

  // Keep everything in one turn so no worker reply can drain the queue.
  const controller = new AbortController();
  const running = runSingle('x'.repeat(1_000_000), controller.signal);
  const remaining = [runSingle('other'), runSingle('queued 1'), runSingle('queued 2')];
  controller.abort();
  await expect(running).rejects.toMatchObject({ name: 'AbortError' });

  const load = jest.fn(async () => [document('retry')]);
  try {
    await expect(runSBOMTask({ mode: 'summary', documents: load }, new AbortController().signal))
      .rejects.toThrow(SBOMPoolBusyError);
    expect(load).not.toHaveBeenCalled();
  } finally {
    await Promise.all(remaining);
  }
  await expect(runSingle('after drain')).resolves.not.toBeNull();
});

it('drops canceled queued jobs without losing the other requests', async () => {
  const controller = new AbortController();
  const first = runSingle('first');
  const second = runSingle('second');
  const queued = runSingle('queued');
  const canceled = runSingle('canceled', controller.signal);
  controller.abort();
  await expect(canceled).rejects.toMatchObject({ name: 'AbortError' });
  const load = jest.fn(async () => [document('replacement')]);
  const replacement = runSBOMTask({ mode: 'single', documents: load }, new AbortController().signal);
  await Promise.all([first, second, queued, replacement]);
  expect(load).toHaveBeenCalledTimes(1);
});

it('processes subsequent reports after malformed input', async () => {
  const invalid = new TextEncoder().encode('{').buffer;
  await expect(runSBOMTask({ documents: [invalid], mode: 'single' }, new AbortController().signal))
    .rejects.toMatchObject({ name: 'SyntaxError' });
  await expect(runSingle('valid')).resolves.toBeDefined();
});
