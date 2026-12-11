/**
 * The CSRF signing secret when `CSRF_SECRET` is unset.
 *
 * Production refuses to load. Anywhere else each process makes its own random
 * secret, so there is no fixed fallback a reader of this repository could sign
 * a token with: a token one load of the module issued is refused by another.
 */
import express, { type Express, type Request, type Response } from 'express';
import request from 'supertest';

import { loopbackServers } from '../helpers/loopback';

type SecurityModule = typeof import('@/middleware/security');

const serve = loopbackServers();

/** A fresh copy of the module, as a new process would load it. */
function loadSecurity(): SecurityModule {
  let loaded: SecurityModule | undefined;
  jest.isolateModules(() => {
    loaded = jest.requireActual<SecurityModule>('@/middleware/security');
  });
  if (!loaded) throw new Error('security module did not load');
  return loaded;
}

function appWith(security: SecurityModule): Express {
  const app = express();
  app.use(express.json());
  security.setupSecurity(app);
  app.post('/v1/protected', (_req: Request, res: Response) => {
    res.status(200).json({ ok: true });
  });
  return app;
}

describe('CSRF secret without CSRF_SECRET', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.CSRF_SECRET;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('refuses to load in production', () => {
    process.env.NODE_ENV = 'production';
    expect(() => loadSecurity()).toThrow(
      'CSRF_SECRET must be set in production'
    );
  });

  it('signs with a secret of its own outside production', async () => {
    process.env.NODE_ENV = 'test';
    const first = await serve(appWith(loadSecurity()));
    const second = await serve(appWith(loadSecurity()));

    const issued = await request(first).get('/v1/csrf-token');
    expect(issued.status).toBe(200);
    const token: string = issued.body.csrfToken;
    const cookie = issued.headers['set-cookie'];
    expect(token).toEqual(expect.any(String));

    const sameProcess = await request(first)
      .post('/v1/protected')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', token)
      .send({});
    expect(sameProcess.status).toBe(200);

    const otherProcess = await request(second)
      .post('/v1/protected')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', token)
      .send({});
    expect(otherProcess.status).toBe(403);
  });
});
