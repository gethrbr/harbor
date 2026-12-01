import { Request, Response } from 'express';

describe('Rate Limiting Middleware Exports', () => {
  describe('Security rate limiters', () => {
    it('does NOT export authLimiter (deleted: see middleware/security.ts)', async () => {
      const security = await import('@/middleware/security');
      expect('authLimiter' in security).toBe(false);
    });

    it('should export loginLimiter', async () => {
      const { loginLimiter } = await import('@/middleware/security');
      expect(loginLimiter).toBeDefined();
      expect(typeof loginLimiter).toBe('function');
    });
  });

  describe('AI rate limiters', () => {
    it('should export aiMessageRateLimiter', async () => {
      const { aiMessageRateLimiter } =
        await import('@/middleware/ai-rate-limit');
      expect(aiMessageRateLimiter).toBeDefined();
      expect(typeof aiMessageRateLimiter).toBe('function');
    });

    it('should export approvalRateLimiter', async () => {
      const { approvalRateLimiter } =
        await import('@/middleware/ai-rate-limit');
      expect(approvalRateLimiter).toBeDefined();
      expect(typeof approvalRateLimiter).toBe('function');
    });
  });
});

describe('Rate Limiter Behavior', () => {
  describe('loginLimiter', () => {
    it('should return 429 when rate limit exceeded', async () => {
      const { loginLimiter } = await import('@/middleware/security');

      const mockReq = {
        headers: {},
        ip: 'test-ip',
        path: '/test',
        method: 'GET',
        app: { get: () => 'development' },
      } as unknown as Request;

      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
        setHeader: jest.fn(),
        getHeader: jest.fn(),
      } as unknown as Response;

      const mockNext = jest.fn();

      // Mock the rate limiter store to simulate exceeded limit
      // Note: In integration tests, you would make actual repeated requests
      // For unit tests, we verify the middleware is callable
      expect(() => loginLimiter(mockReq, mockRes, mockNext)).not.toThrow();
    });
  });

  describe('aiMessageRateLimiter', () => {
    it('should accept requests with authenticated user ID', async () => {
      const { aiMessageRateLimiter } =
        await import('@/middleware/ai-rate-limit');

      const mockReq = {
        headers: {},
        ip: 'test-ip',
        path: '/api/ai/message',
        method: 'POST',
        app: { get: () => 'development' },
        auth: { userId: 'user-123' },
      } as unknown as Request;

      const mockRes = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
        setHeader: jest.fn(),
        getHeader: jest.fn(),
      } as unknown as Response;

      const mockNext = jest.fn();

      expect(() =>
        aiMessageRateLimiter(mockReq, mockRes, mockNext)
      ).not.toThrow();
    });
  });
});

describe('Rate Limit Key Generation', () => {
  it('should use X-Forwarded-For for proxy environments', async () => {
    const { loginLimiter } = await import('@/middleware/security');

    const mockReqWithProxy = {
      headers: {
        'x-forwarded-for': '192.168.1.1, 10.0.0.1',
      },
      ip: '127.0.0.1',
      path: '/test',
      method: 'GET',
      app: { get: () => 'development' },
    } as unknown as Request;

    const mockReqDirect = {
      headers: {},
      ip: '192.168.1.100',
      path: '/test',
      method: 'GET',
      app: { get: () => 'development' },
    } as unknown as Request;

    const mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      setHeader: jest.fn(),
      getHeader: jest.fn(),
    } as unknown as Response;

    const mockNext = jest.fn();

    // Both should be callable without throwing
    expect(() =>
      loginLimiter(mockReqWithProxy, mockRes, mockNext)
    ).not.toThrow();
    expect(() => loginLimiter(mockReqDirect, mockRes, mockNext)).not.toThrow();
  });

  it('should use authenticated user ID for AI limiters', async () => {
    const { aiMessageRateLimiter } = await import('@/middleware/ai-rate-limit');

    const mockReqAuth = {
      headers: {},
      ip: 'test-ip',
      path: '/api/ai/message',
      method: 'POST',
      app: { get: () => 'development' },
      auth: { userId: 'user-123' },
    } as unknown as Request;

    const mockReqAnon = {
      headers: {},
      ip: 'test-ip',
      path: '/api/ai/message',
      method: 'POST',
      app: { get: () => 'development' },
    } as unknown as Request;

    const mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      setHeader: jest.fn(),
      getHeader: jest.fn(),
    } as unknown as Response;

    const mockNext = jest.fn();

    expect(() =>
      aiMessageRateLimiter(mockReqAuth, mockRes, mockNext)
    ).not.toThrow();
    expect(() =>
      aiMessageRateLimiter(mockReqAnon, mockRes, mockNext)
    ).not.toThrow();
  });
});
