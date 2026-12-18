import { setImmediate as afterMicrotasks } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { S3Client } from '@aws-sdk/client-s3';
import { getDB } from '../data/db';
import { getParam } from '../data/param';
import type * as Blobstore from './blobstore';

jest.mock('../data/db', () => ({ getDB: jest.fn() }));
jest.mock('../data/param', () => ({ getParam: jest.fn() }));
jest.mock('@aws-sdk/client-s3', () => ({
  ...jest.requireActual('@aws-sdk/client-s3'),
  S3Client: jest.fn(),
}));

const send = jest.fn();
jest.mocked(S3Client).mockImplementation(() => ({ send } as unknown as S3Client));

describe('getScanResultObject', () => {
  let getScanResultObject: typeof Blobstore.getScanResultObject;

  beforeEach(async () => {
    send.mockReset();
    jest.mocked(getDB).mockReset();
    jest.mocked(getParam).mockImplementation(async key => key === 'R2_USE_DYNAMIC_FOLDER' ? 'false' : 'fixture');
    await jest.isolateModulesAsync(async () => {
      ({ getScanResultObject } = await import('./blobstore'));
    });
  });

  it('shares the folder lookup and retries after a query timeout', async () => {
    jest.mocked(getParam).mockImplementation(async key => key === 'R2_USE_DYNAMIC_FOLDER' ? 'true' : 'fixture');
    const stalled = Promise.withResolvers<never>();
    const query = jest.fn()
      .mockReturnValueOnce(stalled.promise)
      .mockResolvedValueOnce({ rows: [{ value: 'scan-folder' }] });
    jest.mocked(getDB).mockReturnValue({ query } as unknown as ReturnType<typeof getDB>);

    const timeout = new Error('Query read timeout');
    const first = expect(getScanResultObject('first.json.gz')).rejects.toThrow(timeout);
    const second = expect(getScanResultObject('second.json.gz')).rejects.toThrow(timeout);
    await afterMicrotasks();

    stalled.reject(timeout);
    await Promise.all([first, second]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith({
      text: 'SELECT value FROM dynamic_config WHERE key = $1',
      values: ['r2_directory'],
      query_timeout: 3_000,
    });
    expect(send).not.toHaveBeenCalled();

    const data = '{"matches":[]}';
    const compressed = new Blob([new Uint8Array(gzipSync(data))]);
    send.mockResolvedValue({ Body: { transformToWebStream: () => compressed.stream() } });

    await expect(getScanResultObject('retry.json.gz')).resolves.toBe(data);
    expect(query).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      input: { Bucket: 'fixture', Key: 'scan-folder/retry.json.gz' },
    }), { abortSignal: undefined });
  });

  it('passes the deadline through to S3 and decodes a valid gzip body', async () => {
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
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      input: { Bucket: 'fixture', Key: 'scan.json.gz' },
    }), { abortSignal: signal });
  });

  it('cancels a stalled response body after the S3 headers arrive', async () => {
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
