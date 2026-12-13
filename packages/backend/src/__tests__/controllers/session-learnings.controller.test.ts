/**
 * `GET /context/session-learnings`: the read is keyed on the signed-in person
 * and the validated session ids, never on a user named in the request.
 */
import { NextFunction, Response } from 'express';

import { getSessionLearnings } from '@/controllers/session-learnings.controller';
import { AuthRequest } from '@/lib/types/auth';
import { listSessionLearnings } from '@/services/session-learnings.service';

jest.mock('@/lib/utils/db', () => ({ prisma: {} }));
jest.mock('@/services/session-learnings.service', () => ({
  listSessionLearnings: jest.fn(),
}));

const list = listSessionLearnings as jest.Mock;

async function call(req: Partial<AuthRequest>): Promise<unknown> {
  let body: unknown;
  const res = {
    status: jest.fn(() => res),
    json: jest.fn((data: unknown) => {
      body = data;
      return res;
    }),
  } as unknown as Response;
  await new Promise<void>((resolve, reject) => {
    const next: NextFunction = (err?: unknown) =>
      err ? reject(err) : resolve();
    getSessionLearnings(req as AuthRequest, res, next);
    setImmediate(resolve);
  });
  return body;
}

it("answers the signed-in person's own learnings from the named sessions", async () => {
  list.mockResolvedValue([{ id: 'c1' }]);
  const body = await call({
    params: { workspaceId: 'ws_1' },
    query: { sessionIds: ['s1', 's2'] } as unknown as AuthRequest['query'],
    user: { id: 'u_me' } as AuthRequest['user'],
    body: { userId: 'u_other' },
  });
  expect(list).toHaveBeenCalledWith(
    {},
    { workspaceId: 'ws_1', userId: 'u_me' },
    ['s1', 's2']
  );
  expect(body).toEqual({ success: true, data: [{ id: 'c1' }] });
});
