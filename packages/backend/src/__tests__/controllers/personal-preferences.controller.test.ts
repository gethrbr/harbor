/**
 * "Your preferences" on the web (call 2). The
 * list and the delete are keyed on the signed-in person and nothing else, so
 * even a caller with manage rights reaches only their own rows, and a different user's id is a 404
 * indistinguishable from nobody's.
 */
import { NextFunction, Response } from 'express';

import {
  deleteMyPreference,
  listMyPreferences,
} from '@/controllers/personal-preferences.controller';
import { AuthRequest } from '@/lib/types/auth';
import {
  deletePreference,
  listPreferences,
} from '@/services/personal-preferences.service';

jest.mock('@/services/personal-preferences.service', () => ({
  listPreferences: jest.fn(),
  deletePreference: jest.fn(),
}));

const list = listPreferences as jest.Mock;
const remove = deletePreference as jest.Mock;

interface Captured {
  statusCode: number;
  body: unknown;
}

async function call(
  handler: typeof listMyPreferences,
  params: Record<string, string>
): Promise<Captured> {
  const captured: Captured = { statusCode: 200, body: undefined };
  const res = {
    status: jest.fn((code: number) => {
      captured.statusCode = code;
      return res;
    }),
    json: jest.fn((data: unknown) => {
      captured.body = data;
      return res;
    }),
  } as unknown as Response;
  const req = { params, user: { id: 'u_me' } } as unknown as AuthRequest;
  await new Promise<void>((resolve, reject) => {
    const next: NextFunction = (err?: unknown) =>
      err ? reject(err) : resolve();
    const ret = handler(req, res, next) as unknown;
    if (ret && typeof (ret as Promise<unknown>).then === 'function') {
      (ret as Promise<unknown>).then(() => resolve(), reject);
    } else {
      setImmediate(() => resolve());
    }
  });
  return captured;
}

beforeEach(() => {
  jest.clearAllMocks();
});

it("lists the signed-in person's own preferences, and nobody else's", async () => {
  const at = new Date('2026-09-30T10:00:00.000Z');
  list.mockResolvedValue([
    { id: 'pp_1', content: 'I prefer pnpm.', createdAt: at, updatedAt: at },
  ]);

  const out = await call(listMyPreferences, { workspaceId: 'ws_1' });

  expect(list).toHaveBeenCalledWith({ workspaceId: 'ws_1', userId: 'u_me' });
  expect(out.body).toEqual({
    success: true,
    data: [
      {
        id: 'pp_1',
        content: 'I prefer pnpm.',
        createdAt: at.toISOString(),
        updatedAt: at.toISOString(),
      },
    ],
  });
});

it('deletes one of their own', async () => {
  remove.mockResolvedValue(true);

  const out = await call(deleteMyPreference, {
    workspaceId: 'ws_1',
    id: 'pp_1',
  });

  expect(remove).toHaveBeenCalledWith(
    { workspaceId: 'ws_1', userId: 'u_me' },
    'pp_1'
  );
  expect(out.body).toEqual({ success: true });
});

it("answers 404 for a different user's id, as for nobody's", async () => {
  remove.mockResolvedValue(false);

  const out = await call(deleteMyPreference, {
    workspaceId: 'ws_1',
    id: 'pp_theirs',
  });

  expect(remove).toHaveBeenCalledWith(
    { workspaceId: 'ws_1', userId: 'u_me' },
    'pp_theirs'
  );
  expect(out.statusCode).toBe(404);
});
