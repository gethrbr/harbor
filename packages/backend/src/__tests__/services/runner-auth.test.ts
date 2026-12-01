import jwt from 'jsonwebtoken';

// Mock prisma BEFORE the middleware import so the SUT picks up the mock.
// `runner-auth.middleware` now does a `prisma.user.findUnique` to enforce
// the account-deletion gate; tests must mock both the user table and
// the revoked-runner-token table.
jest.mock('@/lib/utils/db', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(),
    },
    revokedRunnerToken: {
      findUnique: jest.fn(),
    },
  },
}));

import { prisma } from '@/lib/utils/db';
import { runnerAuthMiddleware } from '@/middleware/runner-auth.middleware';
import { isRunnerTokenRevoked } from '@/routes/runner-token.routes';

const mockedPrisma = prisma as unknown as {
  user: { findUnique: jest.Mock };
  revokedRunnerToken: { findUnique: jest.Mock };
};

const mockRequest = (headers: Record<string, string | undefined> = {}) => ({
  headers,
});

const mockResponse = () => {
  const res: {
    status: jest.Mock;
    json: jest.Mock;
    statusCode?: number;
    body?: unknown;
  } = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  res.status.mockImplementation((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json.mockImplementation((body: unknown) => {
    res.body = body;
    return res;
  });
  return res;
};

const mockNext = jest.fn();

describe('Runner Auth Middleware', () => {
  const TEST_SECRET = 'test-jwt-secret';
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv, JWT_SECRET: TEST_SECRET };
    // Default: no revoked JTI; subject user exists and is not blocked.
    // Individual tests override via mockedPrisma.user.findUnique.mockResolvedValueOnce(...).
    mockedPrisma.revokedRunnerToken.findUnique.mockResolvedValue(null);
    mockedPrisma.user.findUnique.mockResolvedValue({ isBlocked: false });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  function createRunnerToken(
    payload: Record<string, unknown> = {},
    options: jwt.SignOptions = {}
  ): string {
    return jwt.sign(
      {
        sub: 'test-user-id',
        email: 'test@example.com',
        type: 'runner',
        jti: 'test-jti-123',
        ...payload,
      },
      TEST_SECRET,
      { algorithm: 'HS256', expiresIn: '7d', ...options }
    );
  }

  describe('token validation', () => {
    it('should reject requests without Authorization header', async () => {
      const req = mockRequest();
      const res = mockResponse();

      await runnerAuthMiddleware(req as never, res as never, mockNext);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: 'Bearer token required' });
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should reject requests without Bearer prefix', async () => {
      const token = createRunnerToken();
      const req = mockRequest({ authorization: token });
      const res = mockResponse();

      await runnerAuthMiddleware(req as never, res as never, mockNext);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: 'Bearer token required' });
    });

    it('should accept valid Bearer token', async () => {
      const token = createRunnerToken();
      const req = mockRequest({ authorization: `Bearer ${token}` });
      const res = mockResponse();

      await runnerAuthMiddleware(req as never, res as never, mockNext);

      expect(mockNext).toHaveBeenCalled();
      expect((req as { runnerUserId?: string }).runnerUserId).toBe(
        'test-user-id'
      );
      expect((req as { runnerJti?: string }).runnerJti).toBe('test-jti-123');
    });

    it('should reject expired token', async () => {
      const token = createRunnerToken({}, { expiresIn: '-1s' });
      const req = mockRequest({ authorization: `Bearer ${token}` });
      const res = mockResponse();

      await runnerAuthMiddleware(req as never, res as never, mockNext);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Invalid or expired runner token',
      });
    });

    it('should reject token with invalid signature', async () => {
      const token = createRunnerToken();
      const [header, payload] = token.split('.');
      const tamperedToken = `${header}.${payload}.invalidsignature`;
      const req = mockRequest({ authorization: `Bearer ${tamperedToken}` });
      const res = mockResponse();

      await runnerAuthMiddleware(req as never, res as never, mockNext);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Invalid or expired runner token',
      });
    });

    it('should reject token with wrong type', async () => {
      const token = jwt.sign(
        { sub: 'test-user-id', type: 'session', jti: 'test-jti' },
        TEST_SECRET,
        { algorithm: 'HS256' }
      );
      const req = mockRequest({ authorization: `Bearer ${token}` });
      const res = mockResponse();

      await runnerAuthMiddleware(req as never, res as never, mockNext);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: 'Invalid runner token' });
    });

    it('should reject token without sub claim', async () => {
      const token = jwt.sign({ type: 'runner', jti: 'test-jti' }, TEST_SECRET, {
        algorithm: 'HS256',
      });
      const req = mockRequest({ authorization: `Bearer ${token}` });
      const res = mockResponse();

      await runnerAuthMiddleware(req as never, res as never, mockNext);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: 'Invalid runner token' });
    });
  });

  describe('server configuration', () => {
    it('should return 500 when JWT_SECRET is not configured', async () => {
      delete process.env.JWT_SECRET;
      delete process.env.CLERK_SECRET_KEY;

      const token = createRunnerToken();
      const req = mockRequest({ authorization: `Bearer ${token}` });
      const res = mockResponse();

      await runnerAuthMiddleware(req as never, res as never, mockNext);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Server configuration error',
      });
    });
  });

  describe('account-deletion gate', () => {
    it('rejects when the subject user has been hard-deleted (findUnique=null)', async () => {
      mockedPrisma.user.findUnique.mockResolvedValueOnce(null);

      const token = createRunnerToken();
      const req = mockRequest({ authorization: `Bearer ${token}` });
      const res = mockResponse();

      await runnerAuthMiddleware(req as never, res as never, mockNext);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: 'Runner token revoked' });
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('rejects when the subject user is soft-deleted (isBlocked=true)', async () => {
      mockedPrisma.user.findUnique.mockResolvedValueOnce({ isBlocked: true });

      const token = createRunnerToken();
      const req = mockRequest({ authorization: `Bearer ${token}` });
      const res = mockResponse();

      await runnerAuthMiddleware(req as never, res as never, mockNext);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ error: 'Runner token revoked' });
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('looks up by the JWT sub claim (not a hardcoded id)', async () => {
      const token = createRunnerToken({ sub: 'other-user-id' });
      const req = mockRequest({ authorization: `Bearer ${token}` });
      const res = mockResponse();

      await runnerAuthMiddleware(req as never, res as never, mockNext);

      expect(mockedPrisma.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'other-user-id' },
        select: { isBlocked: true },
      });
    });
  });
});

describe('isRunnerTokenRevoked', () => {
  it('should return false for non-revoked JTI', async () => {
    mockedPrisma.revokedRunnerToken.findUnique.mockResolvedValueOnce(null);
    await expect(isRunnerTokenRevoked('non-existent-jti')).resolves.toBe(false);
  });

  // #162: a refresh writes its row with `createdAt` 30 s ahead: the rotated
  // token keeps working through the grace, then stops on its own.
  it('treats a row as revoked from its createdAt, not before', async () => {
    mockedPrisma.revokedRunnerToken.findUnique.mockResolvedValueOnce({
      jti: 'rotated',
      createdAt: new Date(Date.now() + 20_000),
    });
    await expect(isRunnerTokenRevoked('rotated')).resolves.toBe(false);

    mockedPrisma.revokedRunnerToken.findUnique.mockResolvedValueOnce({
      jti: 'rotated',
      createdAt: new Date(Date.now() - 1),
    });
    await expect(isRunnerTokenRevoked('rotated')).resolves.toBe(true);
  });
});
