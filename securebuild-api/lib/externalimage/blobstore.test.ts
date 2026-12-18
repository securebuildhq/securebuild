import { gzipSync } from 'node:zlib';
import { S3Client } from '@aws-sdk/client-s3';
import { getParam } from '../data/param';
import { getScanResultObject } from './blobstore';

jest.mock('../data/param', () => ({ getParam: jest.fn() }));
jest.mock('@aws-sdk/client-s3', () => ({
  ...jest.requireActual('@aws-sdk/client-s3'),
  S3Client: jest.fn(),
}));

const send = jest.fn();
jest.mocked(S3Client).mockImplementation(() => ({ send } as unknown as S3Client));
jest.mocked(getParam).mockImplementation(async key => key === 'R2_USE_DYNAMIC_FOLDER' ? 'false' : 'fixture');

describe('scan object body', () => {
  beforeEach(() => send.mockReset());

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
