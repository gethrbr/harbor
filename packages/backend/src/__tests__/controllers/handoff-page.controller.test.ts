// The /handoffs page's list: each row carries the session that wrote it, so the
// Threads page can show the handoff in that chat.
import type { Response } from 'express';

const handoffsForPage = jest.fn();
jest.mock('@/services/handoff.service', () => ({
  ...jest.requireActual('@/services/handoff.service'),
  handoffsForPage: (...args: unknown[]) => handoffsForPage(...args),
}));
jest.mock('@/lib/utils/db', () => ({ prisma: {} }));

import { listHandoffs } from '@/controllers/handoff-page.controller';
import type { AuthRequest } from '@/lib/types/auth';

type TestResponse = Response & {
  statusCode: number;
  body: Record<string, unknown>;
};

function response(): TestResponse {
  const res = {
    statusCode: 200,
    body: {} as Record<string, unknown>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: Record<string, unknown>) {
      this.body = body;
      return this;
    },
  };
  return res as unknown as TestResponse;
}

const person = { id: 'u1', name: 'Roei', email: 'r@example.invalid' };

const row = {
  id: 'h1',
  workspaceId: 'w1',
  userId: 'u1',
  toUserId: null,
  repo: 'github.com/acme/shop',
  branch: 'main',
  headSha: null,
  vendor: 'claude',
  sessionId: 'claude-session-1',
  goal: 'Fix checkout',
  note: 'Goal: Fix checkout',
  gitState: null,
  createdAt: new Date('2026-12-11T10:00:00Z'),
  offerUntil: new Date('2026-12-14T10:00:00Z'),
  pickedAt: null,
  pickedByUserId: null,
  pickedVendor: null,
  cancelledAt: null,
  user: person,
  toUser: null,
};

describe('GET /workspaces/:id/handoffs', () => {
  it('sends the session that wrote each handoff', async () => {
    handoffsForPage.mockResolvedValue([
      row,
      { ...row, id: 'h2', sessionId: null },
    ]);
    const res = response();
    const req = {
      params: { workspaceId: 'w1' },
      query: { box: 'mine' },
      user: { id: 'u1' },
    } as unknown as AuthRequest;
    await listHandoffs(req, res, jest.fn());
    expect(res.statusCode).toBe(200);
    const data = res.body.data as Array<Record<string, unknown>>;
    expect(data.map((r) => r.sessionId)).toEqual(['claude-session-1', null]);
  });
});
