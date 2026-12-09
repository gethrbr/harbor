/**
 * The general /v1 limiter never limits this Mac's own callers.
 *
 * The local edition answers loopback alone, so the app, every agent hook and
 * the MCP server share 127.0.0.1. One shared bucket of 1000 per 15 minutes ran
 * out in normal use and the app showed a raw 429 (2026-12-07). A caller from
 * another address is still limited.
 */
import express from 'express';
import request from 'supertest';

import { setupSecurityMiddleware } from '@/lib/utils/middleware';
import { securityConfig } from '../../config/security.config';
import { loopbackServers } from '../helpers/loopback';

const serve = loopbackServers();
const savedEnv = process.env.NODE_ENV;
const savedMax = securityConfig.rateLimiter.general.max;

beforeAll(() => {
  process.env.NODE_ENV = 'production';
  securityConfig.rateLimiter.general.max = 3;
});

afterAll(() => {
  process.env.NODE_ENV = savedEnv;
  securityConfig.rateLimiter.general.max = savedMax;
});

function makeApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  setupSecurityMiddleware(app);
  app.get('/v1/context/ping', (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

async function ping(
  base: Awaited<ReturnType<typeof serve>>,
  forwardedFor?: string
): Promise<number> {
  const req = request(base).get('/v1/context/ping');
  const res = forwardedFor
    ? await req.set('X-Forwarded-For', forwardedFor)
    : await req;
  return res.status;
}

describe('general /v1 limiter and loopback callers', () => {
  it('never answers 429 to this Mac, in production', async () => {
    const base = await serve(makeApp());
    const statuses: number[] = [];
    for (let i = 0; i < 10; i += 1) statuses.push(await ping(base));
    expect(statuses).not.toContain(429);
  });

  it('still limits a caller from another address (the control)', async () => {
    const base = await serve(makeApp());
    for (let i = 0; i < 3; i += 1) await ping(base, '10.0.7.30');
    expect(await ping(base, '10.0.7.30')).toBe(429);
  });

  it('counts one IPv6 network as one caller, so a new address in it gets no new limit', async () => {
    const base = await serve(makeApp());
    for (let i = 1; i <= 3; i += 1) await ping(base, `2001:db8:0:1::${i}`);
    expect(await ping(base, '2001:db8:0:1::99')).toBe(429);
    expect(await ping(base, '2001:db8:0:200::1')).not.toBe(429);
  });
});
