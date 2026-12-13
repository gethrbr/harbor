/**
 * `record_learning` with kind PREFERENCE: the preference is kept privately and
 * linked to the session the agent saved it in, under the same key a staged
 * capture keeps as its `sourceSessionId`, so that session's chat can show it.
 */
import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';

const user = { findUnique: jest.fn() };
jest.mock('@/lib/utils/db', () => ({ prisma: { user } }));
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getMcpSetupService: () => ({
      isTokenRevoked: jest.fn().mockResolvedValue(false),
      resolveConnectionProfile: jest.fn().mockResolvedValue('LOCAL'),
    }),
  },
}));
jest.mock('@/services/personal-preferences.service', () => ({
  ...jest.requireActual('@/services/personal-preferences.service'),
  keepPreference: jest.fn(),
  linkPreferenceToSession: jest.fn(),
}));

import { recordLearningProxy } from '@/controllers/staging.controller';
import {
  keepPreference,
  linkPreferenceToSession,
} from '@/services/personal-preferences.service';

const keep = keepPreference as jest.Mock;
const link = linkPreferenceToSession as jest.Mock;
const SECRET = 'test-secret-for-record-preference';

function token(): string {
  return jwt.sign(
    { sub: 'u_me', workspaceId: 'ws_1', type: 'mcp', provider: 'claude_code' },
    SECRET,
    { algorithm: 'HS256' }
  );
}

async function record(
  body: Record<string, unknown>
): Promise<{ status: number; body: unknown }> {
  let status = 200;
  let sent: unknown;
  const res = {
    status: jest.fn((code: number) => {
      status = code;
      return res;
    }),
    json: jest.fn((data: unknown) => {
      sent = data;
      return res;
    }),
  } as unknown as Response;
  const req = {
    headers: { authorization: `Bearer ${token()}` },
    body,
  } as unknown as Request;
  await recordLearningProxy(req, res);
  return { status, body: sent };
}

const preferenceRow = {
  id: 'pp_1',
  workspaceId: 'ws_1',
  userId: 'u_me',
  content: 'Put each item on its own bullet.',
  contentHash: 'h',
  createdAt: new Date(),
  updatedAt: new Date(),
  sourceSessionId: null,
};

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  user.findUnique.mockReset().mockResolvedValue({ id: 'u_me' });
  keep.mockReset();
  link.mockReset().mockResolvedValue(undefined);
});

it('links a new preference to the session it was saved in', async () => {
  keep.mockResolvedValue({ status: 'kept', preference: preferenceRow });

  const out = await record({
    sessionId: 'mcp_9',
    kind: 'PREFERENCE',
    content: 'Put each item on its own bullet.',
  });

  expect(out).toEqual({
    status: 200,
    body: { success: true, preference: { id: 'pp_1' } },
  });
  expect(link).toHaveBeenCalledWith(
    { workspaceId: 'ws_1', userId: 'u_me' },
    'pp_1',
    'mcp_9'
  );
});

it('asks to link a preference said again too, which fills only an empty link', async () => {
  keep.mockResolvedValue({ status: 'already_kept', preference: preferenceRow });

  const out = await record({
    sessionId: 'mcp_10',
    kind: 'PREFERENCE',
    content: 'Put each item on its own bullet.',
  });

  expect(out.body).toEqual({
    success: true,
    preference: { id: 'pp_1' },
    alreadyKept: true,
  });
  expect(link).toHaveBeenCalledWith(
    { workspaceId: 'ws_1', userId: 'u_me' },
    'pp_1',
    'mcp_10'
  );
});

it('still answers the save when the link fails', async () => {
  keep.mockResolvedValue({ status: 'kept', preference: preferenceRow });
  link.mockRejectedValue(new Error('db hiccup'));

  const out = await record({
    sessionId: 'mcp_9',
    kind: 'PREFERENCE',
    content: 'Put each item on its own bullet.',
  });

  expect(out).toEqual({
    status: 200,
    body: { success: true, preference: { id: 'pp_1' } },
  });
});

it('links nothing when the preference was not kept', async () => {
  keep.mockResolvedValue({ status: 'full', max: 50 });

  const out = await record({
    sessionId: 'mcp_9',
    kind: 'PREFERENCE',
    content: 'One more.',
  });

  expect(out.status).toBe(409);
  expect(link).not.toHaveBeenCalled();
});
