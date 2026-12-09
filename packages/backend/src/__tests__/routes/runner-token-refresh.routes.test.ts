import express, { type Express } from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

jest.mock('@/lib/utils/db', () => {
  const client = {
    user: { findUnique: jest.fn(), updateMany: jest.fn() },
    revokedRunnerToken: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(),
  };
  client.$transaction.mockImplementation(
    (fn: (tx: typeof client) => Promise<unknown>) => fn(client)
  );
  return { prisma: client };
});

// loginLimiter → pass-through so per-IP limits don't flake the suite.
jest.mock('@/middleware/security', () => ({
  loginLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
  runnerTokenRefreshLimiter: (_req: unknown, _res: unknown, next: () => void) =>
    next(),
}));

import { prisma } from '@/lib/utils/db';
import { runnerAuthMiddleware } from '@/middleware/runner-auth.middleware';
import runnerTokenRouter from '@/routes/runner-token.routes';
import { loopbackServers } from '../helpers/loopback';

/** Each test's app on 127.0.0.1, closed after the test: see the helper. */
const serve = loopbackServers();

type MockedPrisma = typeof prisma & {
  user: { findUnique: jest.Mock; updateMany: jest.Mock };
  revokedRunnerToken: {
    findUnique: jest.Mock;
    upsert: jest.Mock;
    updateMany: jest.Mock;
  };
  $transaction: jest.Mock;
};

const mockedPrisma = prisma as MockedPrisma;

const TEST_JWT_SECRET = 'test-jwt-secret';
const SEVEN_DAYS_S = 7 * 24 * 60 * 60;
const NINETY_DAYS_S = 90 * 24 * 60 * 60;

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/auth/runner-token', runnerTokenRouter);
  return app;
}

function mintRunnerToken(
  payload: Record<string, unknown> = {},
  options: jwt.SignOptions = {}
): string {
  return jwt.sign(
    {
      sub: 'user-123',
      email: 'test@example.com',
      type: 'runner',
      jti: 'old-jti',
      ...payload,
    },
    TEST_JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '7d', ...options }
  );
}

describe('POST /auth/runner-token/refresh', () => {
  const originalEnv = process.env;
  let app: Express;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
    process.env = { ...originalEnv, JWT_SECRET: TEST_JWT_SECRET };
    app = buildApp();
    // Default: user exists + not blocked; token not revoked.
    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
      name: 'Test User',
      isBlocked: false,
    });
    mockedPrisma.revokedRunnerToken.findUnique.mockResolvedValue(null);
    mockedPrisma.revokedRunnerToken.upsert.mockResolvedValue({});
    mockedPrisma.user.updateMany.mockResolvedValue({ count: 1 });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('rotates a valid runner token: new jti, same sub, preserved auth_time', async () => {
    const authTime = Math.floor(Date.now() / 1000) - SEVEN_DAYS_S; // 7d into a 90d window
    const token = mintRunnerToken({ jti: 'old-jti', auth_time: authTime });

    const res = await request(await serve(app))
      .post('/auth/runner-token/refresh')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.expiresIn).toBe('7d');

    const decoded = jwt.verify(
      res.body.token,
      TEST_JWT_SECRET
    ) as jwt.JwtPayload;
    expect(decoded.sub).toBe('user-123');
    expect(decoded.type).toBe('runner');
    expect(decoded.jti).not.toBe('old-jti'); // fresh jti
    expect(decoded.auth_time).toBe(authTime); // anchor preserved across rotation
  });

  it('falls back to iat as the anchor for legacy tokens without auth_time', async () => {
    const token = mintRunnerToken({ jti: 'old-jti' }); // no auth_time

    const res = await request(await serve(app))
      .post('/auth/runner-token/refresh')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const decoded = jwt.verify(
      res.body.token,
      TEST_JWT_SECRET
    ) as jwt.JwtPayload;
    // New token carries an auth_time (seeded from the old token's iat).
    expect(typeof decoded.auth_time).toBe('number');
  });

  it('mints a child with no key binding', async () => {
    const res = await request(await serve(app))
      .post('/auth/runner-token/refresh')
      .set('Authorization', `Bearer ${mintRunnerToken()}`);

    expect(res.status).toBe(200);
    const decoded = jwt.verify(
      res.body.token,
      TEST_JWT_SECRET
    ) as jwt.JwtPayload;
    expect(decoded.cnf).toBeUndefined();
  });

  it('refuses to refresh past the 90-day absolute cap', async () => {
    const authTime = Math.floor(Date.now() / 1000) - (NINETY_DAYS_S + 60);
    const token = mintRunnerToken({ auth_time: authTime });

    const res = await request(await serve(app))
      .post('/auth/runner-token/refresh')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Re-authentication required');
  });

  it('rejects a request with no Bearer token (middleware)', async () => {
    const res = await request(await serve(app)).post(
      '/auth/runner-token/refresh'
    );
    expect(res.status).toBe(401);
  });

  it('rejects a revoked runner token (middleware jti check)', async () => {
    mockedPrisma.revokedRunnerToken.findUnique.mockResolvedValue({
      jti: 'old-jti',
      createdAt: new Date(Date.now() - 1000),
    });
    // Revoked before the owner's cutoff: a plain refusal, nothing signed out.
    mockedPrisma.user.findUnique.mockResolvedValue({
      isBlocked: false,
      agentTokensValidAfter: new Date(),
    });
    const token = mintRunnerToken({}, {});

    const res = await request(await serve(app))
      .post('/auth/runner-token/refresh')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(401);
    expect(mockedPrisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('rejects a blocked user (middleware block gate)', async () => {
    mockedPrisma.user.findUnique.mockResolvedValue({ isBlocked: true });
    const token = mintRunnerToken();

    const res = await request(await serve(app))
      .post('/auth/runner-token/refresh')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(401);
  });

  it('rejects a non-runner token type', async () => {
    const token = jwt.sign(
      { sub: 'user-123', type: 'session' },
      TEST_JWT_SECRET,
      {
        algorithm: 'HS256',
      }
    );

    const res = await request(await serve(app))
      .post('/auth/runner-token/refresh')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(401);
  });

  // ── #162: the rotation's revocation is persisted, and a reuse ends the chain ──

  /** The revocation row as `isRunnerTokenRevoked` reads it back. */
  function rowFrom(upsert: jest.Mock): { jti: string; createdAt: Date } {
    const { create } = upsert.mock.calls[0][0] as {
      create: { jti: string; createdAt: Date };
    };
    return create;
  }

  it("writes the old jti's revocation in the mint's transaction, effective 30 s later", async () => {
    const timers = jest.spyOn(global, 'setTimeout');
    const before = Date.now();
    const res = await request(await serve(app))
      .post('/auth/runner-token/refresh')
      .set('Authorization', `Bearer ${mintRunnerToken()}`);

    expect(res.status).toBe(200);
    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(1);
    const row = rowFrom(mockedPrisma.revokedRunnerToken.upsert);
    expect(row.jti).toBe('old-jti');
    // The child it minted is recorded on the row, so the chain can be walked.
    const child = jwt.decode(res.body.token) as jwt.JwtPayload;
    expect((row as { childJti?: string }).childJti).toBe(child.jti);
    const delay = row.createdAt.getTime() - before;
    expect(delay).toBeGreaterThanOrEqual(29_000);
    expect(delay).toBeLessThanOrEqual(31_000);
    // No in-memory timer left for a restart to lose (it was 60 s).
    const graceTimers = timers.mock.calls.filter(
      ([, ms]) => typeof ms === 'number' && ms >= 30_000
    );
    expect(graceTimers).toEqual([]);
    timers.mockRestore();
  });

  it('returns no token when the revocation cannot be written', async () => {
    mockedPrisma.revokedRunnerToken.upsert.mockRejectedValue(
      new Error('db down')
    );
    const res = await request(await serve(app))
      .post('/auth/runner-token/refresh')
      .set('Authorization', `Bearer ${mintRunnerToken()}`);

    expect(res.status).toBe(401);
    expect(res.body.token).toBeUndefined();
  });
});

/**
 * #162 against an in-memory `revoked_runner_tokens` table and a moving clock, so
 * the rotation rows, the grace and the chain walk are the route's own.
 */
describe('#162: renewing a consumed token ends that sign-in alone', () => {
  interface Row {
    jti: string;
    createdAt: Date;
    expiresAt: Date;
    childJti: string | null;
  }
  const table = new Map<string, Row>();
  const T0 = new Date('2026-11-01T10:00:00.000Z').getTime();
  const originalEnv = process.env;
  let app: Express;

  beforeEach(() => {
    jest.clearAllMocks();
    // Only the clock is faked; supertest's sockets keep real timers.
    jest.useFakeTimers({
      doNotFake: [
        'nextTick',
        'setImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'queueMicrotask',
      ],
    });
    jest.setSystemTime(T0);
    process.env = { ...originalEnv, JWT_SECRET: TEST_JWT_SECRET };
    table.clear();

    mockedPrisma.user.findUnique.mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
      name: 'Test User',
      isBlocked: false,
      agentTokensValidAfter: null,
    });
    mockedPrisma.revokedRunnerToken.findUnique.mockImplementation(
      async ({ where }: { where: { jti: string } }) =>
        table.get(where.jti) ?? null
    );
    mockedPrisma.revokedRunnerToken.upsert.mockImplementation(
      async ({
        where,
        update,
        create,
      }: {
        where: { jti: string };
        update: Partial<Row>;
        create: Omit<Row, 'childJti'> & { childJti?: string };
      }) => {
        const row = table.get(where.jti);
        if (row) return Object.assign(row, update);
        const created: Row = { childJti: null, ...create };
        table.set(where.jti, created);
        return created;
      }
    );
    mockedPrisma.revokedRunnerToken.updateMany.mockImplementation(
      async ({
        where,
        data,
      }: {
        where: { jti: { in: string[] }; createdAt: { gt: Date } };
        data: Partial<Row>;
      }) => {
        let count = 0;
        for (const jti of where.jti.in) {
          const row = table.get(jti);
          if (row && row.createdAt > where.createdAt.gt) {
            Object.assign(row, data);
            count += 1;
          }
        }
        return { count };
      }
    );

    app = express();
    app.use(express.json());
    app.use('/auth/runner-token', runnerTokenRouter);
    // Any runner-authenticated call: does this token still work?
    app.get('/runner/probe', runnerAuthMiddleware, (_req, res) => {
      res.json({ ok: true });
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const later = (ms: number): void => {
    jest.setSystemTime(Date.now() + ms);
  };
  const HOUR = 60 * 60 * 1000;

  function signIn(jti: string, extra: Record<string, unknown> = {}): string {
    return mintRunnerToken({ jti, auth_time: Math.floor(T0 / 1000), ...extra });
  }

  // Return type left to inference: `request.Response` does not resolve under
  // this tsconfig, and a bare `Response` is the DOM's.
  async function refresh(token: string) {
    return request(await serve(app))
      .post('/auth/runner-token/refresh')
      .set('Authorization', `Bearer ${token}`);
  }

  async function works(token: string): Promise<boolean> {
    const res = await request(await serve(app))
      .get('/runner/probe')
      .set('Authorization', `Bearer ${token}`);
    return res.status === 200;
  }

  /** Refresh and return the child token, asserting it was minted. */
  async function renew(token: string): Promise<string> {
    const res = await refresh(token);
    expect(res.status).toBe(200);
    return res.body.token as string;
  }

  it("a thief's late reuse ends the person's live token on that chain, and nothing else", async () => {
    // Laptop: A renewed to B, a day later B renewed to C. C is in use.
    const a = signIn('laptop-a');
    const b = await renew(a);
    later(24 * HOUR);
    const c = await renew(b);
    // Another machine of the same person, its own chain: X renewed to Y.
    const y = await renew(signIn('laptop-x'));
    later(HOUR);

    // A thief who copied A before the first renewal tries it now.
    const reuse = await refresh(a);

    expect(reuse.status).toBe(401);
    expect(reuse.body.code).toBe('runner_refresh_reused');
    expect(reuse.body.error).toContain('harbor login');
    expect(reuse.body.error).toContain('on this machine');
    expect(reuse.body.token).toBeUndefined();
    // The chain's live token is ended; the other machine's chain still works.
    expect(await works(c)).toBe(false);
    expect(await works(y)).toBe(true);
    expect(await renew(y)).toEqual(expect.any(String));
    // And nobody was signed out everywhere: the account cutoff is untouched.
    expect(mockedPrisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('a lost response (A renewed, B never used, A renewed again) ends only that chain', async () => {
    const a = signIn('laptop-a');
    // The server minted B, but the hook gave up at 4 s and kept A.
    const b = await renew(a);
    const other = signIn('laptop-x');
    later(10 * 60 * 1000);

    const retry = await refresh(a);

    expect(retry.status).toBe(401);
    expect(retry.body.code).toBe('runner_refresh_reused');
    expect(await works(b)).toBe(false);
    expect(await works(other)).toBe(true);
    expect(mockedPrisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('a row written before the column (no childJti) gets a plain 401 for that token alone', async () => {
    table.set('old-row', {
      jti: 'old-row',
      createdAt: new Date(T0 - HOUR),
      expiresAt: new Date(T0 + 6 * 24 * HOUR),
      childJti: null,
    });
    const before = table.size;

    const res = await refresh(signIn('old-row'));

    expect(res.status).toBe(401);
    expect(res.body.code).toBeUndefined();
    expect(res.body.error).toBe('Runner token revoked');
    expect(table.size).toBe(before);
    expect(mockedPrisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('two hooks racing a renewal inside the grace stay one chain, and a reuse ends both', async () => {
    const a = signIn('laptop-a');
    const first = await renew(a);
    later(5_000);
    const second = await renew(a);
    // Same child jti: one chain, not a fork.
    expect((jwt.decode(second) as jwt.JwtPayload).jti).toBe(
      (jwt.decode(first) as jwt.JwtPayload).jti
    );
    expect(await works(first)).toBe(true);

    later(60_000);
    expect((await refresh(a)).body.code).toBe('runner_refresh_reused');
    expect(await works(first)).toBe(false);
    expect(await works(second)).toBe(false);
  });

  const jtiOf = (token: string): string =>
    (jwt.decode(token) as jwt.JwtPayload).jti as string;

  it('two refreshes in the same few ms: the one whose insert loses gets the same child, not a 401', async () => {
    const a = signIn('laptop-a');
    const first = await renew(a);
    // The second read no row before the first inserted, so its insert hits the
    // unique jti, as Prisma's read-then-insert upsert does under a race.
    // Prisma's error by its code alone: importing `@prisma/client` here would
    // load the backend's .env (and its REDIS_HOST) into this suite.
    mockedPrisma.revokedRunnerToken.upsert.mockImplementationOnce(async () => {
      throw Object.assign(
        new Error('Unique constraint failed on the fields: (`jti`)'),
        { code: 'P2002' }
      );
    });
    mockedPrisma.$transaction.mockClear();

    const res = await refresh(a);

    expect(res.status).toBe(200);
    expect(jtiOf(res.body.token)).toBe(jtiOf(first));
    // One retry, in a fresh transaction.
    expect(mockedPrisma.$transaction).toHaveBeenCalledTimes(2);
    expect(await works(res.body.token)).toBe(true);
    // Still one chain: a reuse after the grace ends both copies.
    later(60_000);
    expect((await refresh(a)).body.code).toBe('runner_refresh_reused');
    expect(await works(first)).toBe(false);
    expect(await works(res.body.token)).toBe(false);
  });

  it('a hook that read T late gets the newest renewal (T to X to Y hands out Y, not X)', async () => {
    const t = signIn('laptop-t');
    // H1 renews T to X, H2 renews X to Y, then H3, which read T before either
    // wrote, refreshes T inside its grace.
    const x = await renew(t);
    later(2_000);
    const y = await renew(x);
    later(2_000);
    const third = await renew(t);

    expect(jtiOf(third)).toBe(jtiOf(y));
    expect(jtiOf(third)).not.toBe(jtiOf(x));

    // Past every grace, what H3 wrote to disk renews as a plain renewal.
    later(60_000);
    expect(await works(third)).toBe(true);
    const next = await renew(third);
    expect(await works(next)).toBe(true);

    // And a reuse after the grace still ends the chain at its live end.
    later(60_000);
    expect((await refresh(x)).body.code).toBe('runner_refresh_reused');
    expect(await works(next)).toBe(false);
  });

  it('the walk inside the grace is bounded, so a corrupt loop cannot spin', async () => {
    const t = signIn('laptop-t');
    await renew(t);
    const child = table.get('laptop-t')!.childJti!;
    // A corrupt row: the child's renewal points back at the child.
    table.set(child, {
      jti: child,
      createdAt: new Date(T0 + HOUR),
      expiresAt: new Date(T0 + HOUR),
      childJti: child,
    });
    mockedPrisma.revokedRunnerToken.findUnique.mockClear();

    const res = await refresh(t);

    expect(res.status).toBe(200);
    expect(
      mockedPrisma.revokedRunnerToken.findUnique.mock.calls.length
    ).toBeLessThan(10);
  });

  it('a renewal still in its grace on the chain ends at once, not 30 s later', async () => {
    const a = signIn('laptop-a');
    const b = await renew(a);
    later(HOUR);
    // B is renewed to C, and B is inside its grace when A is reused.
    const c = await renew(b);
    later(1_000);
    expect(await works(b)).toBe(true);

    expect((await refresh(a)).body.code).toBe('runner_refresh_reused');
    expect(await works(b)).toBe(false);
    expect(await works(c)).toBe(false);
  });

  it('a corrupt row pointing back into its own chain cannot hang the walk', async () => {
    for (const [jti, childJti] of [
      ['loop-a', 'loop-b'],
      ['loop-b', 'loop-a'],
    ]) {
      table.set(jti, {
        jti,
        createdAt: new Date(T0 - HOUR),
        expiresAt: new Date(T0 + HOUR),
        childJti,
      });
    }

    const res = await refresh(signIn('loop-a'));

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('runner_refresh_reused');
    expect(
      mockedPrisma.revokedRunnerToken.findUnique.mock.calls.length
    ).toBeLessThan(520);
  });
});

describe('#163: the legacy session-to-runner mint is gone', () => {
  it('POST /auth/runner-token answers 404', async () => {
    const app = buildApp();
    const res = await request(await serve(app))
      .post('/auth/runner-token')
      .set('Authorization', 'Bearer cloud-session-jwt');
    expect(res.status).toBe(404);
  });
});
