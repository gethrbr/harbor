/**
 * The sign-in routes under `/v1/auth` refuse a malformed request with the
 * usual 400 before any handler logic runs: the local edition's
 * (`local-auth.routes.ts`) and the runner token's (`runner-token.routes.ts`).
 */
import express, { type Express } from 'express';
import request from 'supertest';

import { loopbackServers } from '../helpers/loopback';

jest.mock('@/middleware/security', () => ({
  tokenExchangeLimiter: (_req: unknown, _res: unknown, next: () => void) =>
    next(),
  loginLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
  runnerTokenRefreshLimiter: (_req: unknown, _res: unknown, next: () => void) =>
    next(),
}));
jest.mock('@/services/local-edition/local-identity', () => ({
  findLocalUser: jest.fn(async () => null),
}));
jest.mock('@/middleware/local-web-app', () => ({
  turnOnLocalWebPage: jest.fn(),
}));

import { errorHandler } from '@/middleware/error-handler';
import localAuthRouter, {
  resetLocalBrowserCodes,
} from '@/routes/local-auth.routes';
import runnerTokenRouter from '@/routes/runner-token.routes';

const serve = loopbackServers();
const INSTALL_SECRET = 'a'.repeat(64);

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/v1/auth/runner-token', runnerTokenRouter);
  app.use('/v1/auth', localAuthRouter);
  app.use(errorHandler);
  return app;
}

function expectRefused(res: request.Response, type: string): void {
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({
    status: 'fail',
    message: 'Validation failed',
    details: { status: 'error', type: `Invalid ${type}` },
  });
}

describe('/v1/auth request schemas', () => {
  const originalEnv = process.env;
  beforeEach(() => {
    process.env = { ...originalEnv, HARBOR_INSTALL_SECRET: INSTALL_SECRET };
    resetLocalBrowserCodes();
  });
  afterAll(() => {
    process.env = originalEnv;
  });

  describe('POST /local-token', () => {
    it('lets a well-formed secret reach the check, which answers 401 when wrong', async () => {
      const res = await request(await serve(buildApp()))
        .post('/v1/auth/local-token')
        .send({ secret: 'b'.repeat(64) });
      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/Wrong install secret/);
    });

    it('lets the right secret through to the user lookup', async () => {
      // The local user is mocked away, so the route's own 500 proves the body passed.
      const res = await request(await serve(buildApp()))
        .post('/v1/auth/local-token')
        .send({ secret: INSTALL_SECRET });
      expect(res.status).toBe(500);
      expect(res.body.error).toBe('The local user is missing');
    });

    it.each([
      ['no secret', {}],
      ['a numeric secret', { secret: 42 }],
      ['an oversized secret', { secret: 's'.repeat(1_025) }],
      ['an extra field', { secret: INSTALL_SECRET, userId: 'someone' }],
    ])('refuses %s', async (_name, body) => {
      expectRefused(
        await request(await serve(buildApp()))
          .post('/v1/auth/local-token')
          .send(body),
        'body'
      );
    });
  });

  describe('POST /local-browser-link and /local-sign-out', () => {
    it('refuses any field in the body', async () => {
      const app = await serve(buildApp());
      expectRefused(
        await request(app)
          .post('/v1/auth/local-browser-link')
          .send({ userId: 'someone' }),
        'body'
      );
      expectRefused(
        await request(app).post('/v1/auth/local-sign-out').send({ all: true }),
        'body'
      );
    });

    it('passes the empty body the CLI and the web app send', async () => {
      const app = await serve(buildApp());
      // Not signed in by a gate here, so the route's own 401 proves the body passed.
      expect(
        (await request(app).post('/v1/auth/local-browser-link').send({})).status
      ).toBe(401);
      expect(
        (await request(app).post('/v1/auth/local-sign-out').send({})).status
      ).toBe(204);
    });
  });

  describe('GET /local-session', () => {
    it('lets a well-formed code reach the check, which answers 401 when unknown', async () => {
      const res = await request(await serve(buildApp())).get(
        '/v1/auth/local-session?code=' + 'A'.repeat(43)
      );
      expect(res.status).toBe(401);
    });

    it.each([
      [''],
      ['?code='],
      ['?code=not%20base64url'],
      [`?code=${'A'.repeat(129)}`],
      [`?code=${'A'.repeat(43)}&next=https://evil.example`],
    ])('refuses the query %s', async (query) => {
      expectRefused(
        await request(await serve(buildApp())).get(
          `/v1/auth/local-session${query}`
        ),
        'query'
      );
    });
  });

  describe('POST /runner-token/revoke', () => {
    it('passes no body to the token check, and refuses a field', async () => {
      const app = await serve(buildApp());
      expect(
        (await request(app).post('/v1/auth/runner-token/revoke')).status
      ).toBe(401);
      expectRefused(
        await request(app)
          .post('/v1/auth/runner-token/revoke')
          .set('Authorization', 'Bearer x')
          .send({ jti: 'someone-elses' }),
        'body'
      );
    });
  });
});
