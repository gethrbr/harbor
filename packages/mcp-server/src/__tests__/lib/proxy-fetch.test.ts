import { describe, it, expect } from 'vitest';
import { buildProxyHeaders } from '../../lib/proxy-fetch.js';
import { createTestContext } from '../helpers.js';

describe('buildProxyHeaders', () => {
  it('always sends JSON content type and the service secret', () => {
    const headers = buildProxyHeaders({
      ctx: createTestContext(),
      mcpSecret: 'shh',
    });
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['x-mcp-secret']).toBe('shh');
  });

  it('sends an empty secret rather than omitting the header on the soft arm', () => {
    const headers = buildProxyHeaders({ ctx: createTestContext(), mcpSecret: '' });
    expect(headers['x-mcp-secret']).toBe('');
  });

  it('forwards the caller bearer verbatim for backend re-verification', () => {
    const headers = buildProxyHeaders({
      ctx: createTestContext({ rawToken: 'header.payload.sig' }),
      mcpSecret: 'shh',
    });
    expect(headers['Authorization']).toBe('Bearer header.payload.sig');
  });

  it('omits Authorization on stdio, where there is no bearer', () => {
    const headers = buildProxyHeaders({
      ctx: createTestContext({ rawToken: undefined }),
      mcpSecret: 'shh',
    });
    expect(headers).not.toHaveProperty('Authorization');
  });

  it('forwards x-mcp-session-id from mcpSessionId', () => {
    const headers = buildProxyHeaders({
      ctx: createTestContext({ mcpSessionId: 'transport-session-1' }),
      mcpSecret: 'shh',
    });
    expect(headers['x-mcp-session-id']).toBe('transport-session-1');
  });

  it('NEVER forwards sessionId as the attribution key', () => {
    const headers = buildProxyHeaders({
      ctx: createTestContext({
        sessionId: 'jti-derived-and-reused',
        mcpSessionId: undefined,
      }),
      mcpSecret: 'shh',
    });
    expect(headers).not.toHaveProperty('x-mcp-session-id');
    expect(Object.values(headers)).not.toContain('jti-derived-and-reused');
  });

  it('prefers the transport session even when both are set', () => {
    const headers = buildProxyHeaders({
      ctx: createTestContext({
        sessionId: 'jti-derived',
        mcpSessionId: 'transport-session-1',
      }),
      mcpSecret: 'shh',
    });
    expect(headers['x-mcp-session-id']).toBe('transport-session-1');
  });

  it('forwards the self-reported client name as a label', () => {
    const headers = buildProxyHeaders({
      ctx: createTestContext({ clientName: 'cursor' }),
      mcpSecret: 'shh',
    });
    expect(headers['x-mcp-client']).toBe('cursor');
  });

  it('omits the client header when the client did not name itself', () => {
    const headers = buildProxyHeaders({
      ctx: createTestContext({ clientName: undefined }),
      mcpSecret: 'shh',
    });
    expect(headers).not.toHaveProperty('x-mcp-client');
  });

  it('never leaks workspace or agent identity into headers', () => {
    // Identity travels in the token and the body; the backend ignores
    // body-supplied identity and re-verifies the JWT.
    const headers = buildProxyHeaders({
      ctx: createTestContext({ workspaceId: 'ws-secret', agentId: 'agent-secret' }),
      mcpSecret: 'shh',
    });
    const joined = JSON.stringify(headers);
    expect(joined).not.toContain('ws-secret');
    expect(joined).not.toContain('agent-secret');
  });
});
