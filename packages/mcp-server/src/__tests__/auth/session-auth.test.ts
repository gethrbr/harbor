import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { evaluateSessionAuth } from '../../auth/session-auth.js';
import { revokeJti } from '../../auth/mcp-token.js';

describe('evaluateSessionAuth', () => {
  it("returns 'ok' for a session with no jti and no tokenExp (legacy dev path)", () => {
    expect(evaluateSessionAuth({}, Date.now())).toBe('ok');
  });

  it("returns 'ok' for a fresh, non-revoked token", () => {
    const now = Date.now();
    expect(
      evaluateSessionAuth(
        { jti: randomUUID(), tokenExp: Math.floor(now / 1000) + 3600 },
        now,
      ),
    ).toBe('ok');
  });

  it("returns 'revoked' once the jti is blacklisted", () => {
    const jti = randomUUID();
    const now = Date.now();
    const tokenExp = Math.floor(now / 1000) + 3600;
    expect(evaluateSessionAuth({ jti, tokenExp }, now)).toBe('ok');
    revokeJti(jti);
    expect(evaluateSessionAuth({ jti, tokenExp }, now)).toBe('revoked');
  });

  it("returns 'expired' once tokenExp is in the past", () => {
    const nowMs = Date.now();
    const tokenExp = Math.floor(nowMs / 1000) - 10;
    expect(evaluateSessionAuth({ jti: randomUUID(), tokenExp }, nowMs)).toBe(
      'expired',
    );
  });

  it("returns 'expired' when tokenExp equals the current second (no off-by-one grace)", () => {
    const tokenExpSec = 1_700_000_000;
    const nowMsEqual = tokenExpSec * 1000;
    expect(evaluateSessionAuth({ tokenExp: tokenExpSec }, nowMsEqual)).toBe(
      'expired',
    );
  });

  it("prefers 'revoked' over 'expired' when both apply", () => {
    const jti = randomUUID();
    revokeJti(jti);
    const nowMs = Date.now();
    const tokenExp = Math.floor(nowMs / 1000) - 10;
    // Both checks fire; the revoked branch comes first so the sweeper logs
    // 'revoked' (the more actionable reason) rather than 'expired'.
    expect(evaluateSessionAuth({ jti, tokenExp }, nowMs)).toBe('revoked');
  });

  it("ignores a known jti when tokenExp alone is fine", () => {
    // Unrevoked jti + future exp = no signal to close.
    const jti = randomUUID();
    const now = Date.now();
    expect(
      evaluateSessionAuth({ jti, tokenExp: Math.floor(now / 1000) + 60 }, now),
    ).toBe('ok');
  });
});
