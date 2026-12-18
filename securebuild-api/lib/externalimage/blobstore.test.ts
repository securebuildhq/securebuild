import { gzipSync } from 'node:zlib';
import { S3Client } from '@aws-sdk/client-s3';
import { getDB } from '../data/db';
import type * as Blobstore from './blobstore';

jest.mock('../data/db', () => ({ getDB: jest.fn() }));
jest.mock('@aws-sdk/client-s3', () => ({
  ...jest.requireActual('@aws-sdk/client-s3'),
  S3Client: jest.fn(),
}));

const send = jest.fn();
jest.mocked(S3Client).mockImplementation(() => ({ send } as unknown as S3Client));

describe('getScanResultObject', () => {
  let getScanResultObject: typeof Blobstore.getScanResultObject;

  async function startApi(dynamicFolders?: 'true') {
    const env = { ...process.env, NEXT_RUNTIME: 'nodejs', TELEMETRY_BACKEND: 'none', R2_IMAGE_SCANS_BUCKET_NAME: 'fixture' };
    jest.replaceProperty(process, 'env', env);
    if (dynamicFolders) process.env.R2_USE_DYNAMIC_FOLDER = dynamicFolders;
    else delete process.env.R2_USE_DYNAMIC_FOLDER;

    await jest.isolateModulesAsync(async () => {
      const { register } = await import('../../instrumentation');
      await register();
    });
    // Mirror separate startup and route module instances in the standalone build.
    await jest.isolateModulesAsync(async () => {
      ({ getScanResultObject } = await import('./blobstore'));
    });
  }

  function captureStartupFailure() {
    const exit = new Error('process exited');
    const exitProcess = jest.spyOn(process, 'exit').mockImplementation(() => { throw exit; });
    const logError = jest.spyOn(console, 'error').mockImplementation(() => {});
    return { exit, exitProcess, logError };
  }

  beforeEach(() => {
    send.mockReset();
    jest.mocked(getDB).mockReset();
  });
  afterEach(() => jest.restoreAllMocks());

  it('loads the configured folder at startup and reuses it for object reads', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [{ value: 'scan-folder' }] });
    jest.mocked(getDB).mockReturnValue({ query } as unknown as ReturnType<typeof getDB>);

    await startApi('true');
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith({
      text: 'SELECT value FROM dynamic_config WHERE key = $1',
      values: ['r2_directory'],
      query_timeout: 3_000,
    });
    const data = '{"matches":[]}';
    const compressed = new Blob([new Uint8Array(gzipSync(data))]);
    send.mockResolvedValue({ Body: { transformToWebStream: () => compressed.stream() } });

    await expect(getScanResultObject('scan.json.gz')).resolves.toBe(data);
    await expect(getScanResultObject('scan-folder/prefixed.json.gz')).resolves.toBe(data);
    expect(query).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenNthCalledWith(1, expect.objectContaining({
      input: { Bucket: 'fixture', Key: 'scan-folder/scan.json.gz' },
    }), { abortSignal: undefined });
    expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({
      input: { Bucket: 'fixture', Key: 'scan-folder/prefixed.json.gz' },
    }), { abortSignal: undefined });
  });

  it.each([
    { title: 'missing', rows: [] },
    { title: 'blank', rows: [{ value: '  ' }] },
  ])('fails startup when the enabled folder is $title', async ({ rows }) => {
    const query = jest.fn().mockResolvedValue({ rows });
    jest.mocked(getDB).mockReturnValue({ query } as unknown as ReturnType<typeof getDB>);
    const failure = captureStartupFailure();

    await expect(startApi('true')).rejects.toBe(failure.exit);
    expect(failure.exitProcess).toHaveBeenCalledWith(1);
    expect(failure.logError).toHaveBeenCalledWith('SecureBuild API startup failed:', expect.objectContaining({
      message: expect.stringContaining('dynamic_config.r2_directory is required'),
    }));
  });

  it('fails startup when the enabled folder query times out', async () => {
    const timeout = new Error('Query read timeout');
    const query = jest.fn().mockRejectedValue(timeout);
    jest.mocked(getDB).mockReturnValue({ query } as unknown as ReturnType<typeof getDB>);
    const failure = captureStartupFailure();

    await expect(startApi('true')).rejects.toBe(failure.exit);
    expect(failure.exitProcess).toHaveBeenCalledWith(1);
    expect(failure.logError).toHaveBeenCalledWith('SecureBuild API startup failed:', expect.objectContaining({
      message: expect.stringContaining('Failed to load dynamic_config.r2_directory'),
      cause: timeout,
    }));
  });

  it('starts at the bucket root with the flag unset and passes the deadline to S3', async () => {
    await startApi();
    const data = '{"description":"café"}';
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(gzipSync(data)));
        controller.close();
      },
    });
    send.mockResolvedValue({ Body: { transformToWebStream: () => stream } });

    const { signal } = new AbortController();
    await expect(getScanResultObject('scan.json.gz', signal)).resolves.toBe(data);
    expect(getDB).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      input: { Bucket: 'fixture', Key: 'scan.json.gz' },
    }), { abortSignal: signal });
  });

  it('cancels a stalled response body after the S3 headers arrive', async () => {
    await startApi();
    const bodyStarted = Promise.withResolvers<void>();
    const cancel = jest.fn();
    const stream = new ReadableStream({ cancel });
    send.mockResolvedValue({
      Body: {
        transformToWebStream() {
          bodyStarted.resolve();
          return stream;
        },
      },
    });

    const controller = new AbortController();
    const pending = getScanResultObject('scan.json.gz', controller.signal);
    const error = new Error('scan read deadline');
    const result = expect(pending).rejects.toThrow(error);
    await bodyStarted.promise;
    controller.abort(error);
    await result;
    expect(cancel).toHaveBeenCalledWith(error);
  });
});
