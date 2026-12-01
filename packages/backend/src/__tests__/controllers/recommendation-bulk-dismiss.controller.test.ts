import type { Request, Response } from 'express';

const dismissProposalMock = jest.fn();

jest.mock('@/services/proposal-review.service', () => ({
  approveProposal: jest.fn(),
  dismissProposal: (...args: unknown[]) => dismissProposalMock(...args),
  listProposals: jest.fn(),
}));

jest.mock('@/services/service-registry', () => ({ serviceRegistry: {} }));

jest.mock('@/lib/utils/promise-safety', () => ({ logError: jest.fn() }));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { bulkDismissRecommendations } from '@/controllers/recommendation.controller';
import { logError } from '@/lib/utils/promise-safety';
import { AppError } from '@/middleware/error-handler';

interface BulkBody {
  dismissed: number;
  failed: number;
  results: Array<{
    ok: boolean;
    recommendationId: string;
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

function mockReq(recommendationIds: string[]): Request {
  return {
    headers: {},
    query: {},
    params: { workspaceId: 'ws_1' },
    body: { recommendationIds },
    user: { id: 'user_a' },
  } as unknown as Request;
}

async function run(recommendationIds: string[]) {
  const res = mockRes();
  // asyncHandler returns void, so the call itself proves nothing about the work.
  await bulkDismissRecommendations(mockReq(recommendationIds), res, jest.fn());
  await res.settled;
  return res;
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => `rec_${i}`);

describe('bulkDismissRecommendations', () => {
  beforeEach(() => jest.clearAllMocks());

  it('dismisses the rows one at a time, never in parallel', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const order: string[] = [];

    dismissProposalMock.mockImplementation(
      async (_actor: unknown, recommendationId: string) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(recommendationId);
        // Yield the event loop. Under a Promise.all this is exactly where the
        // other thirty-nine would pile in behind it.
        await new Promise((r) => setImmediate(r));
        inFlight -= 1;
      }
    );

    const res = await run(ids(12));

    expect(maxInFlight).toBe(1);
    expect(order).toEqual(ids(12));
    expect(res.body.data.dismissed).toBe(12);
    expect(res.body.data.failed).toBe(0);
  });

  it('reports a verdict per row and still returns 200 when some fail', async () => {
    dismissProposalMock.mockImplementation(
      async (_actor: unknown, recommendationId: string) => {
        if (recommendationId === 'rec_1') {
          throw new AppError(
            'Recommendation not found or already resolved',
            404
          );
        }
      }
    );

    const res = await run(ids(3));

    expect(res.statusCode).toBe(200);
    expect(res.body.data.dismissed).toBe(2);
    expect(res.body.data.failed).toBe(1);
    expect(res.body.data.results).toEqual([
      { ok: true, recommendationId: 'rec_0' },
      {
        ok: false,
        recommendationId: 'rec_1',
        status: 404,
        error: 'Recommendation not found or already resolved',
      },
      { ok: true, recommendationId: 'rec_2' },
    ]);
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it('fails only the row the caller may not triage, and keeps going', async () => {
    dismissProposalMock.mockImplementation(
      async (_actor: unknown, recommendationId: string) => {
        if (recommendationId === 'rec_1') {
          throw new AppError('Insufficient permissions', 403);
        }
      }
    );

    const res = await run(ids(3));

    // Permission stays PER ROW: `dismissProposal` runs `assertMayTriage` against
    // each row's own scope, so one row someone who manages the Space may not touch must not cost
    // them the other two.
    expect(res.body.data.dismissed).toBe(2);
    expect(res.body.data.results[1]).toEqual({
      ok: false,
      recommendationId: 'rec_1',
      status: 403,
      error: 'Insufficient permissions',
    });
    expect(dismissProposalMock).toHaveBeenCalledTimes(3);
  });

  it('never puts an unexpected error message on the wire', async () => {
    dismissProposalMock.mockRejectedValue(
      new Error(
        'Transaction API error: Transaction already closed: A query cannot be executed on an expired transaction.'
      )
    );

    const res = await run(ids(1));

    expect(res.body.data.results[0]).toEqual({
      ok: false,
      recommendationId: 'rec_0',
      status: 500,
      error: 'Dismiss failed',
    });
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it('passes the review surface’s own origin guard, exactly as the single row does', async () => {
    dismissProposalMock.mockResolvedValue(undefined);

    await run(['rec_0']);

    expect(dismissProposalMock).toHaveBeenCalledWith(
      { workspaceId: 'ws_1', userId: 'user_a' },
      'rec_0',
      null,
      null
    );
  });
});
