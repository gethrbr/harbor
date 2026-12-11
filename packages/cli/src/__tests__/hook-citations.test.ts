// The citation reader (`hooks/_citations.mjs`): the `harbor-applied:` sign-off an agent
// writes, the noise and wrong verdicts beside it, which served block each number belongs
// to, and the three hosts' transcript shapes. Imported in process from the source file.

import { describe, expect, it } from 'vitest';

import {
  attributeCitations,
  citedOrdinalsIn,
  codexMcpRefText,
  hookAttachmentText,
  normalizeEntry,
  renderedOrdinals,
  SERVED_LINE,
  toolResultText,
  verdictsIn,
} from '../hooks/_citations.mjs';

describe('citedOrdinalsIn', () => {
  it('reads every number on every sign-off line, in order', () => {
    expect(citedOrdinalsIn('Done.\nharbor-applied: #3 #7, 9\nmore\nHarbor-Applied: #2')).toEqual([3, 7, 9, 2]);
  });

  it('ignores zero, bare issue numbers and empty input', () => {
    expect(citedOrdinalsIn('Fixed #12 and PR #40.')).toEqual([]);
    expect(citedOrdinalsIn('harbor-applied: #0')).toEqual([]);
    expect(citedOrdinalsIn('')).toEqual([]);
    expect(citedOrdinalsIn(undefined)).toEqual([]);
  });

  it('does not scrape a marker quoted in code, but keeps other code spans', () => {
    expect(citedOrdinalsIn('Write `harbor-applied: #4` at the end.')).toEqual([]);
    expect(citedOrdinalsIn('```\nharbor-applied: #5\n```\nharbor-applied: #6')).toEqual([6]);
    expect(citedOrdinalsIn('Ran `npm test`.\nharbor-applied: #1')).toEqual([1]);
  });
});

describe('verdictsIn', () => {
  it('reads noise and wrong on the applied line, with reasons', () => {
    expect(verdictsIn('harbor-applied: #3 #7 · noise: #1, #2 · wrong: #5 (logo changed)')).toEqual({
      noise: [1, 2],
      wrong: [{ ordinal: 5, reason: 'logo changed' }],
    });
  });

  it('gives each wrong piece its own reason, and several numbers share one', () => {
    expect(verdictsIn('harbor-wrong: #5 #6 (moved); #8 renamed in 2026 ·').wrong).toEqual([
      { ordinal: 5, reason: 'moved' },
      { ordinal: 6, reason: 'moved' },
      { ordinal: 8, reason: 'renamed in 2026' },
    ]);
  });

  it('reads prefixed verdicts on their own lines, and ignores bare ones there', () => {
    expect(verdictsIn('harbor-noise: #4\nnoise: #9 was loud\nwrong: #2 x')).toEqual({ noise: [4], wrong: [] });
  });

  it('skips a wrong piece with no number, and empty input', () => {
    expect(verdictsIn('harbor-wrong: none of them').wrong).toEqual([]);
    expect(verdictsIn('')).toEqual({ noise: [], wrong: [] });
    expect(verdictsIn(42)).toEqual({ noise: [], wrong: [] });
  });

  it('cuts a long reason to 160 characters', () => {
    const { wrong } = verdictsIn(`harbor-wrong: #1 ${'x'.repeat(300)}`);
    expect(wrong[0]?.reason).toHaveLength(160);
  });
});

describe('served blocks and attribution', () => {
  it('collects the [#n] numbers a block rendered', () => {
    expect([...renderedOrdinals('[#1] a [#3] b [#1] c [#0]')]).toEqual([1, 3]);
  });

  it('reads the served key line', () => {
    expect(SERVED_LINE.exec('harbor-served: kg_abc.1')?.[1]).toBe('kg_abc.1');
  });

  it('gives a number to the latest block that rendered it, else the hook session', () => {
    const { hookOrdinals, byKey } = attributeCitations([
      { kind: 'hook', ordinals: new Set([1, 2]) },
      { kind: 'mcp', key: 'k1', ordinals: new Set([2, 3]) },
      { kind: 'cite', ordinals: [1, 2, 3, 9] },
      { kind: 'mcp', key: 'k2', ordinals: new Set([1]) },
      { kind: 'cite', ordinals: [1], noise: [3] },
    ]);
    expect([...hookOrdinals].sort()).toEqual([1, 9]);
    expect([...(byKey.get('k1') ?? [])].sort()).toEqual([2, 3]);
    expect([...(byKey.get('k2') ?? [])]).toEqual([1]);
  });

  it('attributes another list when asked', () => {
    const { byKey } = attributeCitations(
      [
        { kind: 'mcp', key: 'k', ordinals: new Set([4]) },
        { kind: 'cite', ordinals: [], noise: [4] },
      ],
      (cite) => cite.noise ?? [],
    );
    expect([...(byKey.get('k') ?? [])]).toEqual([4]);
  });
});

describe('hookAttachmentText', () => {
  it("reads Claude Code's injected block as a string or a list of strings", () => {
    expect(hookAttachmentText({ attachment: { type: 'hook_additional_context', content: 'abc' } })).toBe('abc');
    expect(hookAttachmentText({ attachment: { type: 'hook_additional_context', content: ['a', 3, 'b'] } })).toBe('a\nb');
  });

  it('is null for any other record', () => {
    expect(hookAttachmentText({ attachment: { type: 'file', content: 'x' } })).toBeNull();
    expect(hookAttachmentText({ attachment: { type: 'hook_additional_context', content: 5 } })).toBeNull();
    expect(hookAttachmentText({ attachment: 'x' })).toBeNull();
    expect(hookAttachmentText(null)).toBeNull();
  });
});

describe('toolResultText', () => {
  it('joins a block array, keeps a string, blanks anything else', () => {
    expect(toolResultText('plain')).toBe('plain');
    expect(toolResultText([{ text: 'a' }, { type: 'image' }, null, { text: 'b' }])).toBe('a\n\n\nb');
    expect(toolResultText({ text: 'x' })).toBe('');
  });
});

describe('normalizeEntry', () => {
  it("reads Claude's and Cursor's messages", () => {
    expect(normalizeEntry({ message: { role: 'assistant', content: 'hi' } })).toEqual({
      role: 'assistant',
      blocks: [{ type: 'text', text: 'hi' }],
    });
    expect(normalizeEntry({ role: 'assistant', message: { content: [{ type: 'text', text: 'x' }] } })).toEqual({
      role: 'assistant',
      blocks: [{ type: 'text', text: 'x' }],
    });
    expect(normalizeEntry({ message: { role: 'user', content: 7 } })).toEqual({ role: 'user', blocks: [] });
  });

  it("reads Codex's message and agent_message records", () => {
    expect(normalizeEntry({ payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a' }] } })).toEqual({
      role: 'assistant',
      blocks: [{ type: 'output_text', text: 'a' }],
    });
    expect(normalizeEntry({ payload: { type: 'agent_message', message: 'final' } })).toEqual({
      role: 'assistant',
      blocks: [{ type: 'text', text: 'final' }],
    });
  });

  it('is null for records that are not messages', () => {
    expect(normalizeEntry({ payload: { type: 'token_count' } })).toBeNull();
    expect(normalizeEntry({ type: 'summary' })).toBeNull();
    expect(normalizeEntry('x')).toBeNull();
    expect(normalizeEntry(null)).toBeNull();
  });
});

describe('codexMcpRefText', () => {
  it("reads a record_learning call's Ok answer", () => {
    expect(
      codexMcpRefText({
        payload: {
          type: 'mcp_tool_call_end',
          invocation: { tool: 'harbor_record_learning' },
          result: { Ok: { content: [{ text: 'Saved lrn_abc123' }] } },
        },
      }),
    ).toBe('Saved lrn_abc123');
  });

  it('is empty for another tool or a failed call, and null for a non-MCP record', () => {
    expect(codexMcpRefText({ payload: { type: 'mcp_tool_call_end', invocation: { tool: 'harbor_get_knowledge' } } })).toBe('');
    expect(codexMcpRefText({ payload: { type: 'mcp_tool_call_end', invocation: { tool: 'x_record_learning' }, result: { Err: 'no' } } })).toBe('');
    expect(codexMcpRefText({ payload: { type: 'message' } })).toBeNull();
    expect(codexMcpRefText({})).toBeNull();
  });

  it("reads code mode's McpToolCall item", () => {
    const item = (extra: Record<string, unknown>): unknown => ({
      payload: { type: 'item_completed', item: { type: 'McpToolCall', tool: 'harbor_record_learning', ...extra } },
    });
    expect(codexMcpRefText(item({ status: 'completed', result: { content: [{ text: 'lrn_x1' }] } }))).toBe('lrn_x1');
    expect(codexMcpRefText(item({ status: 'failed', result: { content: [{ text: 'lrn_x1' }] } }))).toBe('');
    expect(
      codexMcpRefText({ payload: { type: 'item_completed', item: { type: 'McpToolCall', tool: 'other', status: 'completed' } } }),
    ).toBe('');
  });
});
