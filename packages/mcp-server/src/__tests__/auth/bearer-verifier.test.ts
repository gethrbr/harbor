import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { setEnv } from '../harness.js';

const { findConnection, findConnections, findUser, findWorkspaces } = vi.hoisted(() => ({
  findConnection: vi.fn(),
  findConnections: vi.fn(),
  findUser: vi.fn(),
  findWorkspaces: vi.fn(),
}));

vi.mock('../../lib/prisma.js', () => ({
  prisma: {
    mcpConnection: { findUnique: findConnection, findMany: findConnections },
    user: { findUnique: findUser },
    workspace: { findMany: findWorkspaces },
  },
}));

vi.mock('../../lib/logger.js', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { describeRejectedToken, harborBearerVerifier } from '../../auth/bearer-verifier.js';
import { clearActiveWorkspaceCache } from '../../auth/active-workspace.js';
import {
  authenticateMcpToken,
  isJtiRevoked,
  loadRevokedJtisFromDb,
  startBlacklistSync,
  stopBlacklistSync,
} from '../../auth/mcp-token.js';

const SECRET = 'bearer-verifier-test-secret';

function b64url(text: string): string {
  return Buffer.from(text).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function sign(payload: Record<string, unknown>): string {
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64')
    .replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${head}.${body}.${sig}`;
}

function decode(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;
}

const NOW = Math.floor(Date.now() / 1000);

function claims(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sub: 'agent-1',
    workspaceId: 'ws-token',
    agentName: 'Claude',
    userId: 'user-1',
    type: 'mcp',
    iat: NOW,
    exp: NOW + 3600,
    jti: 'jti-1',
    ...extra,
  };
}

describe('verifyHarborBearer', () => {
  let restoreEnv: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    clearActiveWorkspaceCache();
    restoreEnv = setEnv({ JWT_SECRET: SECRET });
  });

  afterEach(() => restoreEnv());

  it('returns the bearer as AuthInfo for a LOCAL token, with no workspace lookup', async () => {
    const token = sign(claims({ provider: 'claude_code', sessionId: 'ignored' }));

    const info = await harborBearerVerifier.verifyAccessToken(token);

    expect(info.token).toBe(token);
    expect(info.clientId).toBe('agent-1');
    expect(info.expiresAt).toBe(NOW + 3600);
    expect(info.extra).toMatchObject({
      agentId: 'agent-1',
      workspaceId: 'ws-token',
      profile: 'LOCAL',
      userId: 'user-1',
      jti: 'jti-1',
      effectiveToken: undefined,
    });
    expect(findUser).not.toHaveBeenCalled();
  });

  it('follows a PUBLIC connector to the selected workspace and re-signs the bearer for it', async () => {
    findUser.mockResolvedValue({ preferences: { lastWorkspaceId: 'ws-picked' } });
    findWorkspaces.mockResolvedValue([
      { id: 'ws-token', name: 'Minted' },
      { id: 'ws-picked', name: 'Picked' },
    ]);
    const token = sign(claims({ provider: 'claude_ai' }));

    const info = await harborBearerVerifier.verifyAccessToken(token);

    expect(info.extra?.workspaceId).toBe('ws-picked');
    expect(info.extra?.workspaceName).toBe('Picked');
    const effective = info.extra?.effectiveToken as string;
    // Every claim but the workspace survives, and the new bearer verifies.
    expect(decode(effective)).toEqual({ ...decode(token), workspaceId: 'ws-picked' });
    await expect(authenticateMcpToken(`Bearer ${effective}`)).resolves.toMatchObject({
      workspaceId: 'ws-picked',
    });
  });

  it('turns an auth refusal into InvalidTokenError with the reason', async () => {
    const token = sign(claims({ exp: NOW - 10 }));

    await expect(harborBearerVerifier.verifyAccessToken(token)).rejects.toBeInstanceOf(InvalidTokenError);
    await expect(harborBearerVerifier.verifyAccessToken(token)).rejects.toThrow('Token expired');
  });
});

describe('describeRejectedToken', () => {
  it('reports the shape of a token that is not a JWT, never its bytes', () => {
    expect(describeRejectedToken('abc.def')).toEqual({ shape: '2 segment(s)', length: 7 });
  });

  it('reports an undecodable payload', () => {
    expect(describeRejectedToken('a.!!!!.c')).toEqual({ shape: 'jwt', payload: 'undecodable' });
  });

  it('reports the non-secret claims and how long ago it expired', () => {
    const out = describeRejectedToken(sign(claims({ exp: NOW - 100, provider: 'cursor', workspaceId: '' })));

    expect(out).toMatchObject({
      shape: 'jwt',
      type: 'mcp',
      provider: 'cursor',
      jti: 'jti-1',
      hasSub: true,
      hasWorkspaceId: false,
      exp: NOW - 100,
    });
    expect(out.expiredBySeconds).toBeGreaterThanOrEqual(100);
  });

  it('leaves expiry out when the token has none', () => {
    const out = describeRejectedToken(sign({ type: 'mcp' }));

    expect(out.exp).toBeUndefined();
    expect(out.expiredBySeconds).toBeUndefined();
  });
});

describe('MCP profile from the connection row', () => {
  let restoreEnv: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    restoreEnv = setEnv({ JWT_SECRET: SECRET });
  });

  afterEach(() => restoreEnv());

  it('reads the provider from the connection when the token has no claim', async () => {
    findConnection.mockResolvedValue({ provider: 'claude_code' });

    const ctx = await authenticateMcpToken(`Bearer ${sign(claims({ jti: 'jti-row' }))}`);

    expect(ctx).toMatchObject({ profile: 'LOCAL', provider: 'claude_code' });
    expect(findConnection).toHaveBeenCalledWith({ where: { tokenJti: 'jti-row' }, select: { provider: true } });
  });

  it('is PUBLIC when the connection row is missing', async () => {
    findConnection.mockResolvedValue(null);

    const ctx = await authenticateMcpToken(`Bearer ${sign(claims({ jti: 'jti-gone' }))}`);

    expect(ctx.profile).toBe('PUBLIC');
    expect(ctx.provider).toBeUndefined();
  });

  it('is PUBLIC when the lookup fails', async () => {
    findConnection.mockRejectedValue(new Error('db down'));

    const ctx = await authenticateMcpToken(`Bearer ${sign(claims({ jti: 'jti-err' }))}`);

    expect(ctx.profile).toBe('PUBLIC');
  });

  it('is PUBLIC with no DB read when the token has neither provider nor jti', async () => {
    const ctx = await authenticateMcpToken(`Bearer ${sign(claims({ jti: undefined }))}`);

    expect(ctx.profile).toBe('PUBLIC');
    expect(findConnection).not.toHaveBeenCalled();
  });
});

describe('revocation list from the DB', () => {
  beforeEach(() => vi.clearAllMocks());

  it('loads every revoked connection jti, so its token is refused', async () => {
    findConnections.mockResolvedValue([{ tokenJti: 'jti-revoked-db', createdAt: new Date() }]);
    const restoreEnv = setEnv({ JWT_SECRET: SECRET });

    try {
      await loadRevokedJtisFromDb();

      expect(isJtiRevoked('jti-revoked-db')).toBe(true);
      await expect(
        authenticateMcpToken(`Bearer ${sign(claims({ jti: 'jti-revoked-db', provider: 'claude_code' }))}`),
      ).rejects.toThrow('Token has been revoked');
    } finally {
      restoreEnv();
    }
  });

  it('survives a DB failure without throwing', async () => {
    findConnections.mockRejectedValue(new Error('db down'));

    await expect(loadRevokedJtisFromDb()).resolves.toBeUndefined();
  });

  it('re-syncs on an interval until stopped, and start and stop are idempotent', async () => {
    vi.useFakeTimers();
    try {
      findConnections.mockResolvedValue([]);
      startBlacklistSync(1_000);
      startBlacklistSync(1_000);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(findConnections).toHaveBeenCalledTimes(2);

      stopBlacklistSync();
      stopBlacklistSync();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(findConnections).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
