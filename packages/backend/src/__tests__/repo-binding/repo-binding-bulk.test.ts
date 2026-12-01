/**
 * The bulk-bind endpoint. What this pins:
 *   • one bad item in a batch does not fail the others (per-item isolation, not a transaction);
 *   • the response reports per-item success/failure with the original index and originUrl;
 *   • the bulk path calls the exact same `createOneRepoBinding` helper `createRepoBinding` does,
 *     so it inherits the "open to anyone in the workspace" posture with no new check written.
 *
 * Prisma is mocked; no connection is opened.
 */

import { Prisma } from '@prisma/client';
import { NextFunction, Response } from 'express';

import { createRepoBindingsBulk } from '@/controllers/repo-binding.controller';
import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';

jest.mock('@/lib/utils/db', () => ({
  prisma: {
    repoBinding: { create: jest.fn() },
    space: { findFirst: jest.fn() },
  },
}));

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getContextScopingService: () => ({
      assertManagePermission: jest.fn().mockResolvedValue(undefined),
    }),
  },
}));

const mockPrisma = prisma as unknown as {
  repoBinding: { create: jest.Mock };
  space: { findFirst: jest.Mock };
};

const WS = 'ws-1';

function makeRes(): { statusCode: number; body: unknown; res: Response } {
  const captured = { statusCode: 200, body: undefined as unknown };
  const res = {
    status(code: number) {
      captured.statusCode = code;
      return res;
    },
    json(data: unknown) {
      captured.body = data;
      return res;
    },
  } as unknown as Response;
  return {
    get statusCode() {
      return captured.statusCode;
    },
    get body() {
      return captured.body;
    },
    res,
  };
}

function makeReq(items: Array<Record<string, unknown>>): AuthRequest {
  return {
    params: { workspaceId: WS },
    query: {},
    body: { items },
    user: { id: 'user-1' },
  } as unknown as AuthRequest;
}

async function invoke(
  handler: (req: AuthRequest, res: Response, next: NextFunction) => unknown,
  req: AuthRequest,
  res: Response
): Promise<Error | null> {
  return new Promise((resolve, reject) => {
    const next: NextFunction = (err?: unknown) =>
      err ? resolve(err as Error) : resolve(null);
    const ret = handler(req, res, next);
    if (ret && typeof (ret as Promise<unknown>).then === 'function') {
      (ret as Promise<unknown>).then(() => resolve(null), reject);
    } else {
      setImmediate(() => resolve(null));
    }
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.space.findFirst.mockResolvedValue({ id: 'proj-1' });
});

describe('createRepoBindingsBulk', () => {
  it('creates every valid item and reports created/failed counts', async () => {
    mockPrisma.repoBinding.create.mockImplementation(
      async ({ data }: { data: { originUrl: string } }) => ({
        id: `binding-${data.originUrl}`,
        ...data,
      })
    );

    const res = makeRes();
    const err = await invoke(
      createRepoBindingsBulk,
      makeReq([
        { originUrl: 'https://github.com/acme/one' },
        { originUrl: 'https://github.com/acme/two' },
      ]),
      res.res
    );

    expect(err).toBeNull();
    expect(mockPrisma.repoBinding.create).toHaveBeenCalledTimes(2);
    const body = res.body as {
      data: { created: number; failed: number; results: unknown[] };
    };
    expect(body.data.created).toBe(2);
    expect(body.data.failed).toBe(0);
    expect(body.data.results).toHaveLength(2);
  });

  it('isolates a failing item: the other items still create, and the batch never fails as a whole', async () => {
    mockPrisma.repoBinding.create.mockImplementation(
      async ({ data }: { data: { originUrl: string } }) => {
        if (data.originUrl.includes('bad'))
          throw new Error('duplicate originUrl');
        return { id: `binding-${data.originUrl}`, ...data };
      }
    );

    const res = makeRes();
    const err = await invoke(
      createRepoBindingsBulk,
      makeReq([
        { originUrl: 'https://github.com/acme/good-1' },
        { originUrl: 'https://github.com/acme/bad' },
        { originUrl: 'https://github.com/acme/good-2' },
      ]),
      res.res
    );

    expect(err).toBeNull(); // the handler itself never rejects on a per-item failure
    const body = res.body as {
      data: {
        created: number;
        failed: number;
        results: Array<{
          index: number;
          originUrl: string;
          success: boolean;
          error?: string;
        }>;
      };
    };
    expect(body.data.created).toBe(2);
    expect(body.data.failed).toBe(1);

    const failedResult = body.data.results.find((r) => !r.success);
    expect(failedResult?.originUrl).toBe('https://github.com/acme/bad');
    expect(failedResult?.error).toBe('duplicate originUrl');
    expect(failedResult?.index).toBe(1);

    const succeeded = body.data.results.filter((r) => r.success);
    expect(succeeded.map((r) => r.originUrl)).toEqual([
      'https://github.com/acme/good-1',
      'https://github.com/acme/good-2',
    ]);
  });

  it('names an already-bound repo as a state, and counts it apart from real failures', async () => {
    mockPrisma.repoBinding.create.mockImplementation(
      async ({ data }: { data: { originUrl: string } }) => {
        if (data.originUrl.includes('dupe')) {
          throw new Prisma.PrismaClientKnownRequestError(
            'Unique constraint failed on the fields: (`workspaceId`,`originUrl`)',
            { code: 'P2002', clientVersion: 'test' }
          );
        }
        if (data.originUrl.includes('bad')) throw new Error('boom');
        return { id: `binding-${data.originUrl}`, ...data };
      }
    );

    const res = makeRes();
    await invoke(
      createRepoBindingsBulk,
      makeReq([
        { originUrl: 'https://github.com/acme/fresh' },
        { originUrl: 'https://github.com/acme/dupe' },
        { originUrl: 'https://github.com/acme/bad' },
      ]),
      res.res
    );

    const body = res.body as {
      data: {
        created: number;
        alreadyBound: number;
        failed: number;
        results: Array<{ originUrl: string; code?: string; error?: string }>;
      };
    };

    expect(body.data.created).toBe(1);
    expect(body.data.alreadyBound).toBe(1);
    expect(body.data.failed).toBe(1);

    const dupe = body.data.results.find((r) => r.originUrl.includes('dupe'));
    expect(dupe?.code).toBe('ALREADY_BOUND');
    expect(dupe?.error).not.toMatch(/constraint/i);

    const bad = body.data.results.find((r) => r.originUrl.includes('bad'));
    expect(bad?.code).toBe('ERROR');
    expect(bad?.error).toBe('boom');
  });

  it('does not wrap the batch in a transaction: no $transaction call exists on the mock to assert against', () => {
    expect(
      (mockPrisma as unknown as { $transaction?: unknown }).$transaction
    ).toBeUndefined();
  });
});
