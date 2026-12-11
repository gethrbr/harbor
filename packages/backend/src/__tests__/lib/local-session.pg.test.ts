/**
 * The local web app's session: a cookie token bound to a key the page holds,
 * checked against the test database. A token is only good with its own key,
 * for a real user who is not blocked, and of the session type.
 */
import { randomUUID } from 'node:crypto';

import jwt from 'jsonwebtoken';

import {
  newLocalSessionKey,
  readCookie,
  signLocalSession,
  verifyLocalSession,
} from '@/lib/auth/local-session';
import { prisma } from '@/lib/utils/db';

const SECRET = 'local-session-test-secret';
let savedSecret: string | undefined;
let userId: string;

beforeAll(async () => {
  savedSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = SECRET;
  const user = await prisma.user.create({
    data: {
      email: `local-session-${randomUUID()}@example.test`,
      name: 'Local Session',
    },
  });
  userId = user.id;
});

afterAll(async () => {
  await prisma.user.delete({ where: { id: userId } });
  if (savedSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = savedSecret;
});

describe('local web sessions', () => {
  it('verifies a token with its own key, and answers the user', async () => {
    const key = newLocalSessionKey();
    const token = signLocalSession(userId, key);

    expect(await verifyLocalSession(token, key)).toEqual({
      id: userId,
      email: expect.stringContaining('@example.test'),
      name: 'Local Session',
    });
  });

  it('refuses the token with another key, or with none', async () => {
    const token = signLocalSession(userId, newLocalSessionKey());

    expect(await verifyLocalSession(token, newLocalSessionKey())).toBeNull();
    expect(await verifyLocalSession(token, undefined)).toBeNull();
  });

  it('refuses a token of another type, a forged one, and a garbled one', async () => {
    const key = newLocalSessionKey();
    const runner = jwt.sign({ sub: userId, type: 'runner' }, SECRET, {
      algorithm: 'HS256',
    });
    const forged = jwt.sign(
      { sub: userId, type: 'local-session' },
      'another-secret',
      { algorithm: 'HS256' }
    );

    expect(await verifyLocalSession(runner, key)).toBeNull();
    expect(await verifyLocalSession(forged, key)).toBeNull();
    expect(await verifyLocalSession('not.a.token', key)).toBeNull();
  });

  it('refuses a session for a user who was blocked or no longer exists', async () => {
    const key = newLocalSessionKey();
    await prisma.user.update({
      where: { id: userId },
      data: { isBlocked: true },
    });
    try {
      expect(
        await verifyLocalSession(signLocalSession(userId, key), key)
      ).toBeNull();
    } finally {
      await prisma.user.update({
        where: { id: userId },
        data: { isBlocked: false },
      });
    }
    expect(
      await verifyLocalSession(signLocalSession(randomUUID(), key), key)
    ).toBeNull();
  });

  it('will not sign without a configured secret', () => {
    delete process.env.JWT_SECRET;
    try {
      expect(() => signLocalSession(userId, 'key')).toThrow(
        'JWT_SECRET not configured'
      );
    } finally {
      process.env.JWT_SECRET = SECRET;
    }
  });

  it('makes a fresh key each time', () => {
    expect(newLocalSessionKey()).not.toBe(newLocalSessionKey());
    expect(newLocalSessionKey()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('readCookie', () => {
  it('finds a named cookie among others and decodes it', () => {
    expect(
      readCookie('a=1; harbor_local_session=x%20y; b=2', 'harbor_local_session')
    ).toBe('x y');
  });

  it('answers undefined for no header, no such cookie, a part with no value sign, or bad encoding', () => {
    expect(readCookie(undefined, 'a')).toBeUndefined();
    expect(readCookie('a=1', 'b')).toBeUndefined();
    expect(readCookie('flag; a=1', 'a')).toBe('1');
    expect(readCookie('a=%E0%A4%A', 'a')).toBeUndefined();
  });
});
