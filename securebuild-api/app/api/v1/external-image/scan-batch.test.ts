import { NextRequest } from 'next/server';
import { BatchScanReadQueueFullError, getBatchExternalImageScans } from '@/lib/externalimage/externalimage';
import { POST as postScan } from './scan/route';
import { POST as postScanSummary } from './scan-summary/route';

jest.mock('@/lib/team/service-account', () => ({
  findServiceAccountWithValue: async () => ({ teamId: 'team' }),
}));
jest.mock('@/lib/externalimage/externalimage', () => ({
  ...jest.requireActual('@/lib/externalimage/externalimage'),
  getBatchExternalImageScans: jest.fn(),
  getBatchExternalImageScanSummaries: async () => new Map([
    ['digest', { digest: 'digest', hasAccess: true, isInObjectStore: true, parsedResults: null }],
  ]),
}));

describe.each([
  { endpoint: 'scan', post: postScan },
  { endpoint: 'scan-summary', post: postScanSummary },
])('POST /external-image/$endpoint', ({ endpoint, post }) => {
  it('passes the request signal to object reads and returns 503 if the queue is full', async () => {
    const error = new BatchScanReadQueueFullError();
    jest.mocked(getBatchExternalImageScans).mockRejectedValueOnce(error);
    const request = new NextRequest(`http://localhost/api/v1/external-image/${endpoint}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
      body: JSON.stringify({ digests: ['digest'] }),
    });

    const response = await post(request);
    expect(getBatchExternalImageScans).toHaveBeenLastCalledWith('team', ['digest'], 'x86_64', 'parsed', request.signal);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: error.message });
  });
});
