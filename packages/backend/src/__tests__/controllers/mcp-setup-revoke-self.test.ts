import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { loopbackServers } from '../helpers/loopback';

/** Each test's app on 127.0.0.1, closed after the test: see the helper. */
const serve = loopbackServers();

const revokeOwnToken = jest.fn();

jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getMcpSetupService: () => ({ revokeOwnToken }),
  },
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

const SECRET = 'revoke-self-test-secret';

function key(claims: Record<string, unknown>, secret = SECRET): string {
  return jwt.sign(claims, secret, { algorithm: 'HS256', expiresIn: '1h' });
}

const MCP_KEY = {
  sub: 'user_1',
  workspaceId: 'ws_1',
  type: 'mcp',
  jti: 'jti_claude',
};

async function app(): Promise<express.Express> {
  const { default: mcpProxyRouter } = await import('@/routes/mcp-proxy.routes');
  const server = express();
  server.use(express.json());
  server.use('/v1/mcp-proxy', mcpProxyRouter);
  return server;
}

beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  revokeOwnToken.mockReset();
  revokeOwnToken.mockResolvedValue({ revoked: true });
});

afterAll(() => {
  delete process.env.JWT_SECRET;
});

describe('DELETE /v1/mcp-proxy/setup/token', () => {
  it('revokes the presented key by its jti', async () => {
    const res = await request(await serve(await app()))
      .delete('/v1/mcp-proxy/setup/token')
      .set('Authorization', `Bearer ${key(MCP_KEY)}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { revoked: true } });
    expect(revokeOwnToken).toHaveBeenCalledWith('jti_claude');
  });

  it('refuses with no key', async () => {
    const res = await request(await serve(await app())).delete(
      '/v1/mcp-proxy/setup/token'
    );
    expect(res.status).toBe(401);
    expect(revokeOwnToken).not.toHaveBeenCalled();
  });

  it('refuses a key signed with another secret', async () => {
    const res = await request(await serve(await app()))
      .delete('/v1/mcp-proxy/setup/token')
      .set('Authorization', `Bearer ${key(MCP_KEY, 'guess')}`);
    expect(res.status).toBe(401);
    expect(revokeOwnToken).not.toHaveBeenCalled();
  });

  it('refuses a runner token: it is not an MCP key', async () => {
    const res = await request(await serve(await app()))
      .delete('/v1/mcp-proxy/setup/token')
      .set('Authorization', `Bearer ${key({ ...MCP_KEY, type: 'runner' })}`);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Not an MCP token');
    expect(revokeOwnToken).not.toHaveBeenCalled();
  });

  it('answers revoked: false when there was nothing left to revoke', async () => {
    revokeOwnToken.mockResolvedValueOnce({ revoked: false });
    const res = await request(await serve(await app()))
      .delete('/v1/mcp-proxy/setup/token')
      .set('Authorization', `Bearer ${key(MCP_KEY)}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ revoked: false });
  });
});
