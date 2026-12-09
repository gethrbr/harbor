// The trailing-comma check in `parseJsonc` is a plain scan now, not a regex CodeQL
// flagged for catastrophic backtracking (js/redos); and `mcpServerOf`'s suffix check.
import { describe, expect, it } from 'vitest';

import { mcpServerOf } from '../knowledge/mcp-sent.js';
import { parseJsonc } from '../providers/jsonc-edit.js';

describe('parseJsonc trailing commas', () => {
  it('drops a trailing comma before } or ], past whitespace and comments', () => {
    expect(parseJsonc('{"a": [1, 2,\n], "b": 1, // last\n /* note */ }')).toEqual({
      a: [1, 2],
      b: 1,
    });
  });

  it('keeps a comma that a value follows, even after a comment', () => {
    expect(parseJsonc('{"a": 1, /* then */ "b": 2}')).toEqual({ a: 1, b: 2 });
  });

  it('keeps a comma inside a string', () => {
    expect(parseJsonc('{"a": "x, }"}')).toEqual({ a: 'x, }' });
  });

  it('is fast on many unclosed block comments after a comma', () => {
    const text = `{"a": 1,${'/*'.repeat(50_000)}`;
    const started = Date.now();
    expect(() => parseJsonc(text)).toThrow();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('mcpServerOf', () => {
  it('names the server of an MCP tool', () => {
    expect(mcpServerOf('mcp__acme__search')).toBe('acme');
    expect(mcpServerOf('mcp__a_b__c__d')).toBe('a_b');
  });

  it('is null when it is not an MCP tool', () => {
    expect(mcpServerOf('Read')).toBeNull();
    expect(mcpServerOf('mcp__acme')).toBeNull();
    expect(mcpServerOf('mcp____search')).toBeNull();
    expect(mcpServerOf('mcp__acme__')).toBeNull();
    expect(mcpServerOf('mcp__a')).toBeNull();
  });
});
