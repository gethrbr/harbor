// Set before `@/middleware/security` is loaded (the module reads CSRF_SECRET at
// load time). `.env` provides one via dotenv, but force it here for determinism
// in environments without that file.
process.env.CSRF_SECRET = 'test-csrf-secret-with-at-least-32-characters';
// The Bearer bypass reads JWT_SECRET at REQUEST time, but pin it here beside
// CSRF_SECRET so the runner-token cases below sign against a known key.
process.env.JWT_SECRET =
  process.env.JWT_SECRET ?? 'test-jwt-secret-for-csrf-suite';

import express, { type Express, type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { loopbackServers } from '../helpers/loopback';

/** Each test's app on 127.0.0.1, closed after the test: see the helper. */
const serve = loopbackServers();

describe('CSRF skip-list (setupSecurity)', () => {
  let app: Express;

  beforeAll(async () => {
    // Dynamic import (not a hoisted top-level import) so CSRF_SECRET above is
    // already set when the module evaluates.
    const { setupSecurity } = await import('@/middleware/security');

    app = express();
    app.use(express.json());
    setupSecurity(app);

    // Dummy handlers registered AFTER setupSecurity, so they sit behind the
    // CSRF middleware that setupSecurity installs.
    const ok = (_req: Request, res: Response): void => {
      res.status(200).json({ ok: true });
    };
    app.post('/v1/context/session-bundle', ok);
    app.post('/v1/context/session-report', ok);
    app.post('/v1/protected-control', ok);
  });

  it('exempts POST /v1/context/session-bundle from CSRF (forwarded MCP Bearer, no cookies)', async () => {
    const res = await request(await serve(app))
      .post('/v1/context/session-bundle')
      .send({ sessionId: 'sid', taskContext: 'x' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('exempts POST /v1/context/session-report from CSRF (forwarded MCP Bearer, no cookies)', async () => {
    const res = await request(await serve(app))
      .post('/v1/context/session-report')
      .send({ sessionId: 'sid' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('still enforces CSRF on a non-exempt /v1 route (control)', async () => {
    const res = await request(await serve(app))
      .post('/v1/protected-control')
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EBADCSRFTOKEN');
  });

  describe('an expired runner token gets an honest 401, not a CSRF 403', () => {
    const sign = (claims: Record<string, unknown>, expiresIn: string): string =>
      jwt.sign(
        claims,
        process.env.JWT_SECRET as string,
        {
          algorithm: 'HS256',
          expiresIn,
        } as jwt.SignOptions
      );

    it('answers 401 RUNNER_TOKEN_EXPIRED for a runner token past its exp', async () => {
      const res = await request(await serve(app))
        .post('/v1/protected-control')
        .set(
          'authorization',
          `Bearer ${sign({ sub: 'u1', type: 'runner' }, '-1h')}`
        )
        .send({});

      expect(res.status).toBe(401);
      expect(res.body.code).toBe('RUNNER_TOKEN_EXPIRED');
    });

    it('control: a LIVE runner token still bypasses CSRF entirely', async () => {
      const res = await request(await serve(app))
        .post('/v1/protected-control')
        .set(
          'authorization',
          `Bearer ${sign({ sub: 'u1', type: 'runner' }, '1h')}`
        )
        .send({});

      expect(res.status).toBe(200);
    });

    it('control: an expired NON-runner token still gets the CSRF answer', async () => {
      const res = await request(await serve(app))
        .post('/v1/protected-control')
        .set(
          'authorization',
          `Bearer ${sign({ sub: 'u1', type: 'access' }, '-1h')}`
        )
        .send({});

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('EBADCSRFTOKEN');
    });

    it('control: a forged token claiming `runner` cannot pick its own error', async () => {
      // Signed with the WRONG key: `verify` throws `JsonWebTokenError`, not
      // `TokenExpiredError`, so it never reaches the 401 branch. This is what
      // stops the unverified `jwt.decode` in the guard from being an oracle.
      const forged = jwt.sign(
        { sub: 'u1', type: 'runner' },
        'not-the-real-secret',
        {
          algorithm: 'HS256',
          expiresIn: '-1h',
        } as jwt.SignOptions
      );
      const res = await request(await serve(app))
        .post('/v1/protected-control')
        .set('authorization', `Bearer ${forged}`)
        .send({});

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('EBADCSRFTOKEN');
    });
  });
});
