// What a session changed in the repo (`hooks/_session-work.mjs`): the substance gate that
// decides whether a Stop may ask for a capture pass. Read off transcripts in each host's shape.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  BASH_WRITE,
  CAPTURE_TRIGGER,
  CAPTURE_TRIGGER_SHORT,
  captureBar,
  entryEditedPaths,
  entryWithinWindow,
  sessionEditedRepoFiles,
  sessionRanWritingCommand,
  shellCommands,
  transcriptEntries,
} from '../hooks/_session-work.mjs';

let dir: string;
let repo: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-work-'));
  repo = join(dir, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Writes records as JSONL and returns the path. Strings go in as raw lines. */
function transcript(records: unknown[]): string {
  const path = join(dir, 't.jsonl');
  writeFileSync(path, records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n'));
  return path;
}

const toolUse = (name: string, input: unknown, timestamp?: string): Record<string, unknown> => ({
  ...(timestamp ? { timestamp } : {}),
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name, input }] },
});

describe('the capture texts', () => {
  it('open with the words the CLI and the server find the pass by, and end on the reply line', () => {
    for (const trigger of [CAPTURE_TRIGGER, CAPTURE_TRIGGER_SHORT]) {
      expect(trigger.startsWith('Harbor capture pass: call harbor_record_learning')).toBe(true);
      expect(trigger.endsWith('Reply only Done., or Harbor: saved "<title>".')).toBe(true);
    }
    expect(CAPTURE_TRIGGER.length).toBeLessThan(250);
    expect(captureBar()).toMatch(/^<capture_bar>\n[\s\S]+\n<\/capture_bar>$/);
    expect(captureBar()).toContain('harbor_save_how_to');
  });
});

describe('BASH_WRITE', () => {
  it.each([
    'echo hi > notes.txt',
    "cat > f <<'EOF'",
    "sed -i '' s/a/b/ f",
    'cd x && rm -rf build',
    'npm install left-pad',
    'git commit -m x',
    'sudo mkdir /opt/x',
  ])('reads %s as a write', (command) => {
    expect(BASH_WRITE.test(command)).toBe(true);
  });

  it.each([
    'ls > /dev/null',
    'npm test 2>&1',
    "sed -n '100,140p' packages/cli/e2e/install.e2e.mjs",
    'git status',
    'cat src/rm.ts',
  ])('reads %s as read-only', (command) => {
    expect(BASH_WRITE.test(command)).toBe(false);
  });
});

describe('entryEditedPaths', () => {
  it("reads Claude's and Cursor's edit tools by their own keys", () => {
    expect(entryEditedPaths(toolUse('Edit', { file_path: '/r/a.ts' }))).toEqual(['/r/a.ts']);
    expect(entryEditedPaths(toolUse('NotebookEdit', { notebook_path: '/r/n.ipynb' }))).toEqual(['/r/n.ipynb']);
    expect(entryEditedPaths(toolUse('StrReplace', { path: '/r/c.ts' }))).toEqual(['/r/c.ts']);
    expect(entryEditedPaths(toolUse('ApplyPatch', '*** Add File: a.ts\n*** Delete File: b.ts\n*** Update File:  \n'))).toEqual([
      'a.ts',
      'b.ts',
    ]);
  });

  it('ignores reads, inputs without a path, and non-messages', () => {
    expect(entryEditedPaths(toolUse('Read', { path: '/r/a.ts' }))).toEqual([]);
    expect(entryEditedPaths(toolUse('Edit', { file_path: '' }))).toEqual([]);
    expect(entryEditedPaths(toolUse('Edit', 7))).toEqual([]);
    expect(entryEditedPaths({ message: { content: [null, 'x'] } })).toEqual([]);
    expect(entryEditedPaths(null)).toEqual([]);
  });

  it("reads Codex's applied patches only when they succeeded", () => {
    expect(entryEditedPaths({ payload: { type: 'patch_apply_end', success: true, changes: { '/r/a.ts': {}, '/r/b.ts': {} } } })).toEqual([
      '/r/a.ts',
      '/r/b.ts',
    ]);
    expect(entryEditedPaths({ payload: { type: 'patch_apply_end', success: false, changes: { '/r/a.ts': {} } } })).toEqual([]);
    expect(entryEditedPaths({ payload: { type: 'patch_apply_end', success: true, changes: null } })).toEqual([]);
    expect(
      entryEditedPaths({ payload: { type: 'item_completed', item: { type: 'FileChange', status: 'completed', changes: { '/r/c.ts': {} } } } }),
    ).toEqual(['/r/c.ts']);
    expect(
      entryEditedPaths({ payload: { type: 'item_completed', item: { type: 'FileChange', status: 'failed', changes: { '/r/c.ts': {} } } } }),
    ).toEqual([]);
    expect(entryEditedPaths({ payload: { type: 'item_completed', item: { type: 'McpToolCall' } } })).toEqual([]);
  });
});

describe('shellCommands', () => {
  it("reads Bash and Cursor's Shell, and lifts cmd out of a Codex exec program", () => {
    expect(shellCommands(toolUse('Bash', { command: 'ls' }))).toEqual(['ls']);
    expect(shellCommands(toolUse('Shell', { command: 'pwd' }))).toEqual(['pwd']);
    expect(shellCommands(toolUse('Bash', { cmd: 'x' }))).toEqual([]);
    expect(shellCommands(toolUse('Read', { command: 'x' }))).toEqual([]);
    const program = 'const r = await tools.exec_command({cmd: "git commit -m \\"x\\""}); r.out | 1 => 2';
    expect(shellCommands({ payload: { type: 'custom_tool_call', input: program } })).toEqual(['git commit -m \\"x\\"']);
    expect(shellCommands({ payload: { type: 'custom_tool_call', input: 7 } })).toEqual([]);
  });
});

describe('entryWithinWindow', () => {
  it('counts everything without a window, and only dated records at or after one', () => {
    expect(entryWithinWindow({}, undefined)).toBe(true);
    expect(entryWithinWindow({}, Number.NaN)).toBe(true);
    const since = Date.parse('2026-12-01T00:00:00Z');
    expect(entryWithinWindow({ timestamp: '2026-12-01T00:00:00Z' }, since)).toBe(true);
    expect(entryWithinWindow({ timestamp: '2026-11-30T23:59:59Z' }, since)).toBe(false);
    expect(entryWithinWindow({ timestamp: 'garbage' }, since)).toBe(false);
    expect(entryWithinWindow({}, since)).toBe(false);
  });
});

describe('transcriptEntries', () => {
  it('skips blank, partial and non-JSON lines, and Copilot records that say nothing', () => {
    const path = transcript([{ a: 1 }, '', '{"partial":', { type: 'hook.start', data: {} }, { b: 2 }]);
    expect([...transcriptEntries(path)]).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('yields nothing for a missing file or no path', () => {
    expect([...transcriptEntries(join(dir, 'missing'))]).toEqual([]);
    expect([...transcriptEntries('')]).toEqual([]);
    expect([...transcriptEntries(null)]).toEqual([]);
  });
});

describe('sessionEditedRepoFiles', () => {
  it('is true for an edit inside the repo and false for one outside or in node_modules', () => {
    const outside = transcript([toolUse('Edit', { file_path: join(dir, 'elsewhere.ts') })]);
    expect(sessionEditedRepoFiles(outside, repo, repo)).toBe(false);
    const deps = transcript([toolUse('Write', { file_path: join(repo, 'node_modules', 'x', 'a.js') })]);
    expect(sessionEditedRepoFiles(deps, repo, repo)).toBe(false);
    const inside = transcript([toolUse('Edit', { file_path: 'src/a.ts' })]);
    expect(sessionEditedRepoFiles(inside, repo, repo)).toBe(true);
  });

  it('counts only edits inside the window', () => {
    const path = transcript([toolUse('Edit', { file_path: join(repo, 'a.ts') }, '2026-12-01T00:00:00Z')]);
    expect(sessionEditedRepoFiles(path, repo, repo, Date.parse('2026-12-02T00:00:00Z'))).toBe(false);
    expect(sessionEditedRepoFiles(path, repo, repo, Date.parse('2026-11-30T00:00:00Z'))).toBe(true);
  });
});

describe('sessionRanWritingCommand', () => {
  it('is true only for a writing command inside the window', () => {
    const path = transcript([
      toolUse('Bash', { command: 'git status' }, '2026-12-01T00:00:00Z'),
      toolUse('Bash', { command: 'git commit -m x' }, '2026-12-01T00:00:00Z'),
    ]);
    expect(sessionRanWritingCommand(path)).toBe(true);
    expect(sessionRanWritingCommand(path, Date.parse('2026-12-02T00:00:00Z'))).toBe(false);
    expect(sessionRanWritingCommand(transcript([toolUse('Bash', { command: 'ls' })]))).toBe(false);
  });
});
