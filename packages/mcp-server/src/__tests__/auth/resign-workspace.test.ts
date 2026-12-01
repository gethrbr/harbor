import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/prisma.js', () => ({
  prisma: { mcpConnection: { findUnique: vi.fn() } },
}));
vi.mock('../../lib/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { resignMcpTokenForWorkspace } from '../../auth/mcp-token.js';

const SECRET = 'test-secret-for-resigning';

function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function decodePayload(token: string): Record<string, unknown> {
  const part = token.split('.')[1];
  const padded = part + '='.repeat((4 - (part.length % 4)) % 4);
  return JSON.parse(
    Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'),
  ) as Record<string, unknown>;
}

/** A token shaped like the real thing, including the claims that get dropped. */
function makeToken(overrides: Record<string, unknown> = {}): string {
  const payload = {
    sub: 'agent-1',
    workspaceId: 'ws-minted',
    agentName: 'Dana Levi',
    userId: 'user-1',
    type: 'mcp',
    iat: 1_787_500_000,
    exp: 1_787_503_600,
    jti: 'jti-original-and-load-bearing',
    provider: 'unknown',
    ...overrides,
  };
  const h = b64url(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8'));
  const p = b64url(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = b64url(createHmac('sha256', SECRET).update(`${h}.${p}`).digest());
  return `${h}.${p}.${sig}`;
}

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
});

describe('resignMcpTokenForWorkspace', () => {
  it('swaps the workspace: the one thing it is allowed to change', async () => {
    const out = resignMcpTokenForWorkspace(makeToken(), 'ws-active');

    expect(decodePayload(out).workspaceId).toBe('ws-active');
  });

  it('preserves jti, so the token stays revocable', async () => {
    const out = resignMcpTokenForWorkspace(makeToken(), 'ws-active');

    // A fresh jti here would outlive its own kill switch.
    expect(decodePayload(out).jti).toBe('jti-original-and-load-bearing');
  });

  it('preserves provider, so the tool surface does not change', async () => {
    const out = resignMcpTokenForWorkspace(makeToken(), 'ws-active');

    expect(decodePayload(out).provider).toBe('unknown');
  });


  it('does NOT extend the lifetime', async () => {
    const out = resignMcpTokenForWorkspace(makeToken(), 'ws-active');

    // Carried verbatim: this must never become a way to mint a longer token.
    expect(decodePayload(out).exp).toBe(1_787_503_600);
  });

  it('preserves an unknown future claim', async () => {
    // The property that makes decode-and-swap the right shape: a claim added
    // next month survives without anyone remembering to update this function.
    const out = resignMcpTokenForWorkspace(
      makeToken({ someClaimAddedLater: 'still-here' }),
      'ws-active',
    );

    expect(decodePayload(out).someClaimAddedLater).toBe('still-here');
  });

  it('signs with JWT_SECRET, so the backend proxy can verify it', async () => {
    const out = resignMcpTokenForWorkspace(makeToken(), 'ws-active');

    const [h, p, sig] = out.split('.');
    const expected = b64url(createHmac('sha256', SECRET).update(`${h}.${p}`).digest());
    // If this drifts, every proxy call 401s the moment a user switches.
    expect(sig).toBe(expected);
  });

  it('refuses anything that is not JWT-shaped', async () => {
    expect(() => resignMcpTokenForWorkspace('not-a-jwt', 'ws-active')).toThrow(
      /verified JWT/,
    );
  });
});
