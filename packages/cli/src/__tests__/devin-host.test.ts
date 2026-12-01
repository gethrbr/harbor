import { afterEach, describe, expect, it } from 'vitest';

// @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the hook's own file.
import { canonicalTool, hostIsDevin } from '../../hooks/_shared.mjs';
// @ts-expect-error: as above.
import { sessionVendor } from '../../hooks/_session-row.mjs';

const CLAUDE_TRANSCRIPT = '/Users/a/.claude/projects/-Users-a-repo/0f8fad5b-d9cb-469f-a165-70867728950e.jsonl';

afterEach(() => {
  delete process.env.DEVIN_PROJECT_DIR;
});

describe('the vendor a session row names', () => {
  it('is devin when Devin spawned the hook, even with a turn id Codex also sends', () => {
    process.env.DEVIN_PROJECT_DIR = '/repo';
    expect(hostIsDevin()).toBe(true);
    expect(sessionVendor({ session_id: 's', turn_id: 't' })).toBe('devin');
  });

  it('stays claude for a Claude Code transcript started inside a Devin shell', () => {
    process.env.DEVIN_PROJECT_DIR = '/repo';
    expect(sessionVendor({ session_id: 's', transcript_path: CLAUDE_TRANSCRIPT })).toBe('claude');
  });

  it('stays codex for a Codex transcript started inside a Devin shell, turn id and all', () => {
    process.env.DEVIN_PROJECT_DIR = '/repo';
    const rollout = '/Users/a/.codex/sessions/2026/10/19/rollout-2026-10-19T10-00-00-0f8fad5b.jsonl';
    expect(sessionVendor({ session_id: 's', turn_id: 't', transcript_path: rollout })).toBe('codex');
  });

  it('stays cursor when Cursor stamps its payload', () => {
    process.env.DEVIN_PROJECT_DIR = '/repo';
    expect(sessionVendor({ session_id: 's', cursor_version: '2026.10.01' })).toBe('cursor');
  });

  it('is unchanged without the variable', () => {
    expect(hostIsDevin()).toBe(false);
    expect(sessionVendor({ session_id: 's', turn_id: 't' })).toBe('codex');
    expect(sessionVendor({ session_id: 's' })).toBe('claude');
  });
});

describe('the tool name the arms see', () => {
  it("maps Devin's names to Claude's under Devin", () => {
    process.env.DEVIN_PROJECT_DIR = '/repo';
    expect(['exec', 'edit', 'write', 'read', 'grep'].map(canonicalTool)).toEqual([
      'Bash',
      'Edit',
      'Write',
      'Read',
      'Grep',
    ]);
    expect(canonicalTool('mcp__github__merge_pull_request')).toBe('mcp__github__merge_pull_request');
  });

  it('maps nothing of Devin\'s anywhere else, and keeps Cursor\'s Shell', () => {
    expect(canonicalTool('exec')).toBe('exec');
    expect(canonicalTool('edit')).toBe('edit');
    expect(canonicalTool('Shell')).toBe('Bash');
  });
});
