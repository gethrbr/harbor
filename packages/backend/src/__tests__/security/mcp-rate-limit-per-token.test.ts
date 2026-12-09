jest.mock('@/config/security.config', () => {
  const limiter = {
    windowMs: 60_000,
    max: 3,
    message: { status: 'error', message: 'Too many requests' },
    standardHeaders: true,
    legacyHeaders: false,
  };
  return {
    securityConfig: {
      rateLimiter: { general: limiter, expensive: limiter, auth: limiter },
      session: {},
    },
  };
});

import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

import { setupSecurityMiddleware } from '@/lib/utils/middleware';
import { loopbackServers } from '../helpers/loopback';

/** Each test's app on 127.0.0.1, closed after the test: see the helper. */
const serve = loopbackServers();

// Assembled at run time: these are test values, never real secrets.
const JWT_TEST_SECRET = ['limiter', 'probe', 'jwt'].join('-');
const MCP_TEST_SECRET = ['limiter', 'probe', 'mcp'].join('-');
const MCP_SERVER_IP = '10.0.7.21';

const saved = {
  nodeEnv: process.env.NODE_ENV,
  jwt: process.env.JWT_SECRET,
  mcp: process.env.MCP_SECRET,
};

function mcpToken(jti: string, secret = JWT_TEST_SECRET): string {
  return jwt.sign(
    { type: 'mcp', sub: `user_${jti}`, workspaceId: `ws_${jti}`, jti },
    secret,
    { algorithm: 'HS256' }
  );
}

/** A fresh app per test, so every bucket starts empty. */
function makeApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  setupSecurityMiddleware(app);
  app.get('/v1/mcp-proxy/get-knowledge', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/v1/context/ping', (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

async function call(
  app: express.Express,
  path: string,
  headers: Record<string, string>
): Promise<number> {
  const res = await request(await serve(app))
    .get(path)
    .set('X-Forwarded-For', MCP_SERVER_IP)
    .set(headers);
  return res.status;
}

function proxied(token: string, secret = MCP_TEST_SECRET) {
  return { Authorization: `Bearer ${token}`, 'x-mcp-secret': secret };
}

beforeAll(() => {
  process.env.NODE_ENV = 'production';
  process.env.JWT_SECRET = JWT_TEST_SECRET;
  process.env.MCP_SECRET = MCP_TEST_SECRET;
});

afterAll(() => {
  process.env.NODE_ENV = saved.nodeEnv;
  process.env.JWT_SECRET = saved.jwt;
  process.env.MCP_SECRET = saved.mcp;
});

const PROXY = '/v1/mcp-proxy/get-knowledge';

describe("#52: one tenant's MCP calls do not spend another tenant's limit", () => {
  it("answers tenant B's first call after tenant A filled its bucket", async () => {
    const app = makeApp();
    for (let i = 0; i < 3; i += 1) {
      expect(await call(app, PROXY, proxied(mcpToken('tenant_a')))).toBe(200);
    }

    expect(await call(app, PROXY, proxied(mcpToken('tenant_b')))).toBe(200);
  });

  it('still limits each token on its own (the control)', async () => {
    const app = makeApp();
    for (let i = 0; i < 3; i += 1) {
      await call(app, PROXY, proxied(mcpToken('tenant_a')));
    }

    expect(await call(app, PROXY, proxied(mcpToken('tenant_a')))).toBe(429);
  });

  it('keys on the IP when the MCP secret is wrong', async () => {
    const app = makeApp();
    for (let i = 0; i < 3; i += 1) {
      await call(app, PROXY, proxied(mcpToken(`a${i}`), 'not-the-secret'));
    }

    expect(
      await call(app, PROXY, proxied(mcpToken('fresh'), 'not-the-secret'))
    ).toBe(429);
  });

  it('gives a bearer that does not verify no bucket of its own', async () => {
    const app = makeApp();
    for (let i = 0; i < 3; i += 1) {
      await call(app, PROXY, proxied(mcpToken(`forged${i}`, 'wrong-key')));
    }

    expect(
      await call(app, PROXY, proxied(mcpToken('forged_next', 'wrong-key')))
    ).toBe(429);
  });

  it('keys on the IP outside the MCP proxy, token or not', async () => {
    const app = makeApp();
    for (let i = 0; i < 3; i += 1) {
      await call(app, '/v1/context/ping', proxied(mcpToken(`c${i}`)));
    }

    expect(
      await call(app, '/v1/context/ping', proxied(mcpToken('c_next')))
    ).toBe(429);
  });
});
