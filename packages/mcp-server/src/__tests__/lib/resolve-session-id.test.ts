import { describe, expect, it } from 'vitest';

import { resolveAgentSessionId } from '../../lib/resolve-session-id.js';

describe('resolveAgentSessionId', () => {
  it('keeps the JWT-derived sessionId when present (chat precedence)', () => {
    expect(resolveAgentSessionId('chat-abc#1-xyz', 'mcp-sess-1', 'jti-123')).toBe(
      'chat-abc#1-xyz',
    );
  });

  it('prefers the transport session over jti (WK: the pull-path key)', () => {
    expect(resolveAgentSessionId(undefined, 'mcp-sess-1', 'jti-123')).toBe('mcp-sess-1');
  });

  it('falls back to jti when the client echoes no session header', () => {
    expect(resolveAgentSessionId(undefined, undefined, 'jti-123')).toBe('jti-123');
  });

  it('treats an empty-string sessionId as absent and falls back in order', () => {
    expect(resolveAgentSessionId('', 'mcp-sess-1', 'jti-123')).toBe('mcp-sess-1');
    expect(resolveAgentSessionId('', '', 'jti-123')).toBe('jti-123');
  });

  it('returns undefined only when no id of any kind is available', () => {
    expect(resolveAgentSessionId(undefined, undefined, undefined)).toBeUndefined();
    expect(resolveAgentSessionId('', '', '')).toBeUndefined();
  });
});
