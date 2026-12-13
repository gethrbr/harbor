import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { editedFromCodexLines, editedFromLines, runThread, THREAD_EDITED_MAX } from '../commands/thread.js';

const AT = '2026-12-11T10:00:00.000Z';

function claudeTool(name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: AT,
    ...extra,
    message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${name}`, name, input }] },
  });
}

describe('editedFromLines (Claude Code)', () => {
  it('names the files of Edit, MultiEdit, Write and NotebookEdit calls, first touch first, once each', async () => {
    const files = await editedFromLines([
      claudeTool('Read', { file_path: '/repo/README.md' }),
      claudeTool('Edit', { file_path: '/repo/src/a.ts', old_string: 'x', new_string: 'y' }),
      claudeTool('Bash', { command: 'echo hi > /repo/b.txt' }),
      claudeTool('Write', { file_path: '/repo/src/new.ts', content: '' }),
      claudeTool('MultiEdit', { file_path: '/repo/src/a.ts', edits: [] }),
      claudeTool('NotebookEdit', { notebook_path: '/repo/nb.ipynb', new_source: '' }),
    ]);
    expect(files).toEqual(['/repo/src/a.ts', '/repo/src/new.ts', '/repo/nb.ipynb']);
  });

  it("counts a subagent's edits as the chat's own, and skips lines that are not JSON", async () => {
    const files = await editedFromLines([
      'not json "tool_use"',
      claudeTool('Edit', { file_path: '/repo/sub.ts' }, { isSidechain: true }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: '"tool_use"' }] } }),
    ]);
    expect(files).toEqual(['/repo/sub.ts']);
  });

  it('ignores a call with no path, or a path that is not a string', async () => {
    const files = await editedFromLines([claudeTool('Edit', {}), claudeTool('Write', { file_path: 3 }), claudeTool('Edit', { file_path: '  ' })]);
    expect(files).toEqual([]);
  });

  it(`stops at ${THREAD_EDITED_MAX} files`, async () => {
    const rows = Array.from({ length: THREAD_EDITED_MAX + 5 }, (_, at) => claudeTool('Write', { file_path: `/repo/f${at}.ts` }));
    expect(await editedFromLines(rows)).toHaveLength(THREAD_EDITED_MAX);
  });
});

const PATCH = [
  '*** Begin Patch',
  '*** Update File: src/cart.ts',
  '@@',
  '-old',
  '+new',
  '*** Add File: src/coupon.ts',
  '+export {};',
  '*** Delete File: src/old.ts',
  '*** Update File: src/name.ts',
  '*** Move to: src/renamed.ts',
  '*** End Patch',
].join('\n');

describe('editedFromCodexLines (Codex)', () => {
  it('reads the file headers of an apply_patch sent as its own tool', async () => {
    const files = await editedFromCodexLines([
      JSON.stringify({ timestamp: AT, type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', input: PATCH } }),
    ]);
    expect(files).toEqual(['src/cart.ts', 'src/coupon.ts', 'src/old.ts', 'src/name.ts', 'src/renamed.ts']);
  });

  it('reads an apply_patch sent through the shell, nested in the arguments JSON', async () => {
    const args = JSON.stringify({ command: ['apply_patch', PATCH], workdir: '/repo' });
    const files = await editedFromCodexLines([
      JSON.stringify({ timestamp: AT, type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: args } }),
    ]);
    expect(files).toContain('src/cart.ts');
    expect(files).toContain('src/renamed.ts');
  });

  it("takes the paths of a patch Codex says it applied, and reads an older rollout's bare items", async () => {
    const files = await editedFromCodexLines([
      JSON.stringify({ type: 'event_msg', payload: { type: 'patch_apply_end', success: true, changes: { '/repo/a.ts': { update: {} } } } }),
      JSON.stringify({ type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Add File: b.ts\n+x\n*** End Patch' }),
    ]);
    expect(files).toEqual(['/repo/a.ts', 'b.ts']);
  });

  it('never reads a patch out of a message: the instructions quote one', async () => {
    const files = await editedFromCodexLines([
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: PATCH }] } }),
    ]);
    expect(files).toEqual([]);
  });
});

describe('runThread edited', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'harbor-thread-edited-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const options = (): Parameters<typeof runThread>[1] => ({
    dir: join(root, 'handoffs'),
    recallLog: join(root, 'recall.jsonl'),
    claudeProjects: join(root, 'projects'),
    codexSessions: join(root, 'sessions'),
    guardStops: [],
  });

  it("carries the files the transcript's tool calls changed", async () => {
    mkdirSync(join(root, 'projects', '-repo'), { recursive: true });
    writeFileSync(
      join(root, 'projects', '-repo', 'sess-1.jsonl'),
      [
        JSON.stringify({ type: 'user', timestamp: AT, message: { role: 'user', content: 'fix the cart' } }),
        claudeTool('Edit', { file_path: '/repo/src/cart.ts' }),
      ].join('\n') + '\n'
    );
    const { thread } = await runThread('sess-1', options());
    expect(thread.source).toBe('transcript');
    expect(thread.edited).toEqual(['/repo/src/cart.ts']);
  });
});
