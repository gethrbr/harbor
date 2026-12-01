import type { Request, Response } from 'express';

const approveProposalMock = jest.fn();

jest.mock('@/services/proposal-review.service', () => ({
  approveProposal: (...args: unknown[]) => approveProposalMock(...args),
  dismissProposal: jest.fn(),
  listProposals: jest.fn(),
}));

jest.mock('@/services/service-registry', () => ({ serviceRegistry: {} }));

jest.mock('@/lib/utils/promise-safety', () => ({ logError: jest.fn() }));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { bulkApproveRecommendations } from '@/controllers/recommendation.controller';
import { logError } from '@/lib/utils/promise-safety';
import { AppError } from '@/middleware/error-handler';

interface BulkBody {
  approved: number;
  failed: number;
  results: Array<{
    ok: boolean;
    recommendationId: string;
    conventionId?: string;
    status?: number;
    error?: string;
  }>;
}

function mockRes() {
  let markSettled: () => void;
  const settled = new Promise<void>((resolve) => {
    markSettled = resolve;
  });
  const res = {
    statusCode: 200,
    body: null as unknown,
    settled,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(data: unknown) {
      res.body = data;
      markSettled();
      return res;
    },
  };
  return res as unknown as Response & {
    statusCode: number;
    settled: Promise<void>;
    body: { success: boolean; data: BulkBody };
  };
}

function mockReq(items: Array<Record<string, unknown>>): Request {
  return {
    headers: {},
    query: {},
    params: { workspaceId: 'ws_1' },
    body: { items },
    user: { id: 'user_a' },
  } as unknown as Request;
}

async function run(items: Array<Record<string, unknown>>) {
  const res = mockRes();
  // asyncHandler returns void, so the call itself proves nothing about the work.
  await bulkApproveRecommendations(mockReq(items), res, jest.fn());
  await res.settled;
  return res;
}

const ids = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ recommendationId: `rec_${i}` }));

describe('bulkApproveRecommendations', () => {
  beforeEach(() => jest.clearAllMocks());

  it('approves the rows one at a time, never in parallel', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];

    approveProposalMock.mockImplementation(
      async (_actor: unknown, recommendationId: string) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(recommendationId);
        // Yield the event loop. Under a Promise.all this is exactly where the
        // other eleven would pile in behind it, and maxInFlight would be 12.
        await new Promise((r) => setImmediate(r));
        inFlight -= 1;
        return { recommendationId, conventionId: `conv_${recommendationId}` };
      }
    );

    const res = await run(ids(12));

    expect(maxInFlight).toBe(1);
    expect(order).toEqual(ids(12).map((i) => i.recommendationId));
    expect(res.body.data.approved).toBe(12);
    expect(res.body.data.failed).toBe(0);
  });

  it('reports a verdict per row and still returns 200 when some fail', async () => {
    approveProposalMock.mockImplementation(
      async (_actor: unknown, recommendationId: string) => {
        if (recommendationId === 'rec_1') {
          throw new AppError(
            'Recommendation not found or already resolved',
            404
          );
        }
        return { recommendationId, conventionId: `conv_${recommendationId}` };
      }
    );

    const res = await run(ids(3));

    expect(res.statusCode).toBe(200);
    expect(res.body.data.approved).toBe(2);
    expect(res.body.data.failed).toBe(1);
    expect(res.body.data.results).toEqual([
      { ok: true, recommendationId: 'rec_0', conventionId: 'conv_rec_0' },
      {
        ok: false,
        recommendationId: 'rec_1',
        status: 404,
        error: 'Recommendation not found or already resolved',
      },
      { ok: true, recommendationId: 'rec_2', conventionId: 'conv_rec_2' },
    ]);
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it('fails only the row the caller may not publish, and keeps going', async () => {
    approveProposalMock.mockImplementation(
      async (_actor: unknown, recommendationId: string) => {
        if (recommendationId === 'rec_1') {
          throw new AppError('Insufficient permissions', 403);
        }
        return { recommendationId, conventionId: `conv_${recommendationId}` };
      }
    );

    const res = await run(ids(3));

    expect(res.body.data.approved).toBe(2);
    expect(res.body.data.results[1]).toEqual({
      ok: false,
      recommendationId: 'rec_1',
      status: 403,
      error: 'Insufficient permissions',
    });
    expect(approveProposalMock).toHaveBeenCalledTimes(3);
  });

  it('never puts an unexpected error message on the wire', async () => {
    // A real Prisma transaction error, word for word.
    approveProposalMock.mockRejectedValue(
      new Error(
        'Transaction API error: Transaction already closed: A query cannot be executed on an expired transaction.'
      )
    );

    const res = await run(ids(1));

    expect(res.body.data.results[0]).toEqual({
      ok: false,
      recommendationId: 'rec_0',
      status: 500,
      error: 'Approval failed',
    });
    // Logged in full, so nothing is swallowed.
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it('carries each row’s own scope override to the writer', async () => {
    approveProposalMock.mockImplementation(
      async (_actor: unknown, recommendationId: string) => ({
        recommendationId,
      })
    );

    await run([
      { recommendationId: 'rec_0' },
      {
        recommendationId: 'rec_1',
        scopeLevel: 'PROJECT',
        spaceId: 'proj_9',
        body: 'amended body',
      },
    ]);

    expect(approveProposalMock).toHaveBeenNthCalledWith(
      2,
      { workspaceId: 'ws_1', userId: 'user_a' },
      'rec_1',
      { scopeLevel: 'PROJECT', spaceId: 'proj_9', body: 'amended body' },
      null,
      null
    );
    // The origin guard stays `null` exactly as the single-row route passes it:
    // approving in bulk must not relax a check the one-at-a-time door applies.
    expect(approveProposalMock).toHaveBeenNthCalledWith(
      1,
      { workspaceId: 'ws_1', userId: 'user_a' },
      'rec_0',
      {},
      null,
      null
    );
  });
});
