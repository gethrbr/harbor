import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import { authenticateMcpToken, isJtiRevoked, revokeJti, revokeJtis } from '../../auth/mcp-token.js';

const TEST_SECRET = 'test-secret-key-for-mcp-tests';

function base64UrlEncode(data: Buffer | string): string {
  const str = typeof data === 'string' ? Buffer.from(data) : data;
  return str.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

interface TokenPayload {
  sub: string;
  workspaceId: string;
  agentName: string;
  userId?: string;
  type: string;
  exp: number;
  iat: number;
  jti?: string;
}

function createToken(payload: Partial<TokenPayload>, secret = TEST_SECRET): string {
  const now = Math.floor(Date.now() / 1000);
  const fullPayload: TokenPayload = {
    sub: payload.sub ?? 'agent-123',
    workspaceId: payload.workspaceId ?? 'ws-456',
    agentName: payload.agentName ?? 'Test Agent',
    userId: payload.userId ?? 'user-789',
    type: payload.type ?? 'mcp',
    exp: payload.exp ?? now + 3600,
    iat: payload.iat ?? now,
    jti: payload.jti,
  };

  const header = { alg: 'HS256', typ: 'JWT' };
  const headerB64 = base64UrlEncode(JSON.stringify(header));
  const payloadB64 = base64UrlEncode(JSON.stringify(fullPayload));

  const signature = createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest();
  const signatureB64 = base64UrlEncode(signature);

  return `${headerB64}.${payloadB64}.${signatureB64}`;
}

describe('MCP Token Verification', () => {
  const originalEnv = process.env.JWT_SECRET;

  beforeEach(() => {
    process.env.JWT_SECRET = TEST_SECRET;
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env.JWT_SECRET = originalEnv;
    } else {
      delete process.env.JWT_SECRET;
    }
  });

  describe('authenticateMcpToken', () => {
    it('should verify a valid token and return AgentContext', async () => {
      const token = createToken({
        sub: 'agent-123',
        workspaceId: 'ws-456',
        agentName: 'Test Agent',
      });

      const result = await authenticateMcpToken(`Bearer ${token}`);

      expect(result.agentId).toBe('agent-123');
      expect(result.workspaceId).toBe('ws-456');
      expect(result.agentName).toBe('Test Agent');
    });

    it('should reject expired token', async () => {
      const token = createToken({
        exp: Math.floor(Date.now() / 1000) - 100,
      });

      await expect(authenticateMcpToken(`Bearer ${token}`)).rejects.toThrow('Token expired');
    });

    it('should reject invalid signature', async () => {
      const token = createToken({});
      const [header, payload] = token.split('.');
      const tamperedToken = `${header}.${payload}.invalidsignature`;

      await expect(authenticateMcpToken(`Bearer ${tamperedToken}`)).rejects.toThrow('Invalid token signature');
    });

    it('should reject token signed with wrong secret', async () => {
      const token = createToken({}, 'wrong-secret');

      await expect(authenticateMcpToken(`Bearer ${token}`)).rejects.toThrow('Invalid token signature');
    });

    it('should reject missing Bearer prefix', async () => {
      const token = createToken({});

      await expect(authenticateMcpToken(token)).rejects.toThrow('Missing or invalid Authorization header');
    });

    it('should reject missing authorization header', async () => {
      await expect(authenticateMcpToken(undefined)).rejects.toThrow('Missing or invalid Authorization header');
    });

    it('should reject empty authorization header', async () => {
      await expect(authenticateMcpToken('')).rejects.toThrow('Missing or invalid Authorization header');
    });

    it('should reject token with invalid format (not 3 parts)', async () => {
      await expect(authenticateMcpToken('Bearer header.payload')).rejects.toThrow('Invalid token format');
      await expect(authenticateMcpToken('Bearer just-one-part')).rejects.toThrow('Invalid token format');
    });

    it('should reject token with wrong type claim', async () => {
      const token = createToken({ type: 'access' });

      await expect(authenticateMcpToken(`Bearer ${token}`)).rejects.toThrow('Invalid token type');
    });

    it('should reject token missing required claims', async () => {
      const header = { alg: 'HS256', typ: 'JWT' };
      const headerB64 = base64UrlEncode(JSON.stringify(header));
      const payloadB64 = base64UrlEncode(JSON.stringify({
        sub: 'agent-123',
        type: 'mcp',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
      }));
      const signature = createHmac('sha256', TEST_SECRET)
        .update(`${headerB64}.${payloadB64}`)
        .digest();
      const signatureB64 = base64UrlEncode(signature);
      const token = `${headerB64}.${payloadB64}.${signatureB64}`;

      await expect(authenticateMcpToken(`Bearer ${token}`)).rejects.toThrow('Incomplete token claims');
    });

    it('should reject blacklisted JTI', async () => {
      const jti = randomUUID();
      const token = createToken({ jti });

      revokeJti(jti);

      await expect(authenticateMcpToken(`Bearer ${token}`)).rejects.toThrow('Token has been revoked');
    });

    it('should allow token without JTI when not blacklisted', async () => {
      const token = createToken({});

      const result = await authenticateMcpToken(`Bearer ${token}`);
      expect(result.agentId).toBeDefined();
    });

    it('should accept long-lived tokens without backend validation', async () => {
      const now = Math.floor(Date.now() / 1000);
      const token = createToken({
        jti: randomUUID(),
        iat: now,
        exp: now + 90 * 24 * 60 * 60,
      });

      const result = await authenticateMcpToken(`Bearer ${token}`);
      expect(result.agentId).toBe('agent-123');
    });

    it('should use default values for optional claims', async () => {
      const header = { alg: 'HS256', typ: 'JWT' };
      const headerB64 = base64UrlEncode(JSON.stringify(header));
      const payloadB64 = base64UrlEncode(JSON.stringify({
        sub: 'agent-123',
        workspaceId: 'ws-456',
        agentName: 'Test Agent',
        type: 'mcp',
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
      }));
      const signature = createHmac('sha256', TEST_SECRET)
        .update(`${headerB64}.${payloadB64}`)
        .digest();
      const signatureB64 = base64UrlEncode(signature);
      const token = `${headerB64}.${payloadB64}.${signatureB64}`;

      const result = await authenticateMcpToken(`Bearer ${token}`);
      expect(result.userId).toBeUndefined();
    });

    it('should use timing-safe comparison for signature verification', async () => {
      const token = createToken({});
      const [header, payload, sig] = token.split('.');

      const times: number[] = [];
      for (let i = 0; i < 10; i++) {
        const wrongSig = 'a'.repeat(sig.length);
        const start = performance.now();
        try {
          await authenticateMcpToken(`Bearer ${header}.${payload}.${wrongSig}`);
        } catch {
          // expected
        }
        times.push(performance.now() - start);
      }

      const avgTime = times.reduce((a, b) => a + b, 0) / times.length;
      const variance = times.reduce((acc, t) => acc + Math.pow(t - avgTime, 2), 0) / times.length;
      expect(variance).toBeLessThan(1);
    });
  });

  describe('revokeJti', () => {
    it('should blacklist a single JTI', async () => {
      const jti = randomUUID();
      const token = createToken({ jti });

      await expect(authenticateMcpToken(`Bearer ${token}`)).resolves.toBeDefined();

      revokeJti(jti);

      await expect(authenticateMcpToken(`Bearer ${token}`)).rejects.toThrow('Token has been revoked');
    });
  });

  describe('revokeJtis', () => {
    it('should blacklist multiple JTIs at once', async () => {
      const jtis = [randomUUID(), randomUUID(), randomUUID()];
      const tokens = jtis.map(jti => createToken({ jti }));

      for (const token of tokens) {
        await expect(authenticateMcpToken(`Bearer ${token}`)).resolves.toBeDefined();
      }

      revokeJtis(jtis);

      for (const token of tokens) {
        await expect(authenticateMcpToken(`Bearer ${token}`)).rejects.toThrow('Token has been revoked');
      }
    });
  });

  // The SSE sweep and the per-request gate in `index.ts` short-circuit on this
  // boolean instead of re-parsing the JWT. Keep it as a separate exported
  // helper: callers shouldn't reach into the private `jtiBlacklist` Map.
  describe('isJtiRevoked', () => {
    it('returns false for unrevoked jtis', () => {
      const jti = randomUUID();
      expect(isJtiRevoked(jti)).toBe(false);
    });

    it('returns true after revokeJti', () => {
      const jti = randomUUID();
      expect(isJtiRevoked(jti)).toBe(false);
      revokeJti(jti);
      expect(isJtiRevoked(jti)).toBe(true);
    });

    it('returns true for each jti after revokeJtis', () => {
      const jtis = [randomUUID(), randomUUID(), randomUUID()];
      for (const jti of jtis) expect(isJtiRevoked(jti)).toBe(false);
      revokeJtis(jtis);
      for (const jti of jtis) expect(isJtiRevoked(jti)).toBe(true);
    });

    it('agrees with authenticateMcpToken on revocation status', async () => {
      const jti = randomUUID();
      const token = createToken({ jti });
      await expect(authenticateMcpToken(`Bearer ${token}`)).resolves.toBeDefined();
      expect(isJtiRevoked(jti)).toBe(false);
      revokeJti(jti);
      expect(isJtiRevoked(jti)).toBe(true);
      await expect(authenticateMcpToken(`Bearer ${token}`)).rejects.toThrow('Token has been revoked');
    });
  });
});
