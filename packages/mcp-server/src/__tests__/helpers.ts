import { createHmac, randomUUID } from 'node:crypto';
import type { AgentContext } from '../types/index.js';

function base64UrlEncode(data: Buffer | string): string {
  const str = typeof data === 'string' ? Buffer.from(data) : data;
  return str.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

interface CreateTokenOptions {
  expiresIn?: number;
  jti?: string;
}

interface TokenPayload {
  sub: string;
  workspaceId: string;
  agentName: string;
  userId?: string;
  type: string;
  exp: number;
  iat: number;
  jti: string;
}

export function createTestMcpToken(
  payload: Partial<TokenPayload> & { sub: string; workspaceId: string; agentName: string },
  options: CreateTokenOptions = {}
): string {
  const secret = process.env.JWT_SECRET || 'test-secret';
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = options.expiresIn ?? 3600;

  const fullPayload: TokenPayload = {
    sub: payload.sub,
    workspaceId: payload.workspaceId,
    agentName: payload.agentName,
    userId: payload.userId ?? 'test-user',
    type: 'mcp',
    exp: now + expiresIn,
    iat: now,
    jti: options.jti ?? randomUUID(),
  };

  const header = { alg: 'HS256', typ: 'JWT' };
  const headerB64 = base64UrlEncode(JSON.stringify(header));
  const payloadB64 = base64UrlEncode(JSON.stringify(fullPayload));

  const signature = createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest();
  const signatureB64 = base64UrlEncode(signature);

  return `${headerB64}.${payloadB64}.${signatureB64}`;
}

export function createTestContext(overrides: Partial<AgentContext> = {}): AgentContext {
  return {
    agentId: `test-agent-${Date.now()}`,
    workspaceId: 'test-workspace',
    agentName: 'Test Agent',
    profile: 'LOCAL',
    userId: 'test-user',
    ...overrides,
  };
}

export const TEST_JWT_SECRET = 'test-secret-key-for-mcp-server-tests';
