// Capture hints (`hooks/_capture-hints.mjs`): up to three pointers read off the leg's own
// transcript and appended to the capture trigger, and the shared readers that tell the
// person's typing from the host's.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CORRECTION_MAX_CHARS,
  CORRECTION_RE,
  MAX_CAPTURE_HINTS,
  captureHints,
  isHostLine,
  isHostNotice,
  renderCaptureTrigger,
  typedText,
} from '../hooks/_capture-hints.mjs';
import { CAPTURE_TRIGGER, CAPTURE_TRIGGER_SHORT } from '../hooks/_session-work.mjs';

let dir: string;
let repo: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harbor-hints-'));
  repo = join(dir, 'repo');
  mkdirSync(repo);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function transcript(records: unknown[]): string {
  const path = join(dir, `t-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n'));
  return path;
}

const user = (content: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'user',
  message: { role: 'user', content },
  ...extra,
});
const shell = (id: string, command: string): Record<string, unknown> => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
});
const shellResult = (id: string, isError: boolean, content = isError ? 'exit 1' : 'ok'): Record<string, unknown> =>
  user([{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }]);
const edit = (path: string): Record<string, unknown> => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id: 'e', name: 'Edit', input: { file_path: path } }] },
});

describe('typedText', () => {
  it("joins text blocks, unwraps Cursor's query and flattens whitespace", () => {
    expect(typedText([{ type: 'text', text: 'a\n b' }, { type: 'input_text', text: 'c' }, { type: 'image' }, null])).toBe('a b c');
    expect(typedText([{ type: 'text', text: '<timestamp>t</timestamp>\n<user_query>\n fix it \n</user_query>' }])).toBe('fix it');
  });
});

describe('isHostLine and isHostNotice', () => {
  it.each([
    '<command-name>/x</command-name>',
    '# AGENTS.md instructions',
    '[Request interrupted by user]',
    'Stop hook feedback: x',
    'Another Claude session sent a message: hi',
    CAPTURE_TRIGGER,
  ])('reads %s as the host', (said) => {
    expect(isHostLine(said)).toBe(true);
  });

  it('reads a pasted image marker and plain words as the person', () => {
    expect(isHostLine('[Image #1] look at this')).toBe(false);
    expect(isHostLine('we never push to master')).toBe(false);
  });

  it("knows the host's own notices and nothing a person might open with", () => {
    expect(isHostNotice('  <task-notification>done</task-notification>')).toBe(true);
    expect(isHostNotice('<agent-message from="x">')).toBe(true);
    expect(isHostNotice('Another Claude session sent a message')).toBe(true);
    expect(isHostNotice('<div> why is this red')).toBe(false);
    expect(isHostNotice(undefined)).toBe(false);
  });
});

describe('CORRECTION_RE', () => {
  it.each(['we always squash', 'never push to master', 'from now on use pnpm', "don't use enums", 'use vitest instead of jest', 'i prefer tabs'])(
    'matches %s',
    (line) => {
      expect(CORRECTION_RE.test(line)).toBe(true);
    },
  );

  it.each(['fix the build', 'i do not like this colour'])('does not match %s', (line) => {
    expect(CORRECTION_RE.test(line)).toBe(false);
  });
});

describe('captureHints', () => {
  it('quotes the last rule line the person typed, never a question, a long paste or a host line', () => {
    const path = transcript([
      user('we always rebase before merge'),
      user('should we never push on friday?'),
      user(`never use enums ${'x'.repeat(CORRECTION_MAX_CHARS)}`),
      user('never push "straight" to `master`'),
      user('never push to prod', { isMeta: true }),
      user('never push to prod', { isSidechain: true }),
      user('never push to prod', { isCompactSummary: true }),
      user('<x>never push to prod</x>'),
      user([{ type: 'tool_result', tool_use_id: 'z', content: 'never push' }]),
    ]);
    expect(captureHints(path, repo, repo)).toEqual(["you said \"never push 'straight' to master\""]);
  });

  it('cuts a long quote with an ellipsis', () => {
    const line = `we never ship without ${'a'.repeat(100)}`;
    const [hint] = captureHints(transcript([user(line)]), repo, repo);
    expect(hint.endsWith('…"')).toBe(true);
    expect(hint.length).toBeLessThan(100);
  });

  it('names the live systems changed, newest first', () => {
    const path = transcript([
      shell('a', 'aws ssm put-parameter --name x'),
      shell('b', 'vercel env add KEY'),
      shell('c', 'aws ssm put-parameter --name y'),
    ]);
    const [hint] = captureHints(path, repo, repo);
    expect(hint.startsWith('changed outside the repo: `')).toBe(true);
    expect(hint.indexOf('aws')).toBeLessThan(hint.indexOf('vercel'));
  });

  it('names a task command that failed, then passed after a change', () => {
    const file = join(repo, 'a.ts');
    const path = transcript([
      shell('1', 'cd x && npx vitest run a.test.ts'),
      shellResult('1', true),
      edit(file),
      shell('2', 'npx vitest run b.test.ts'),
      shellResult('2', false),
    ]);
    expect(captureHints(path, repo, repo)).toEqual(['`npx vitest run` failed, then passed']);
  });

  it('does not count a retry with nothing changed, a refusal, or a non-task command', () => {
    const noChange = transcript([shell('1', 'npm test'), shellResult('1', true), shell('2', 'npm test'), shellResult('2', false)]);
    expect(captureHints(noChange, repo, repo)).toEqual([]);
    const refused = transcript([
      shell('1', 'npm test'),
      shellResult('1', true, "The user doesn't want to proceed with this tool use."),
      edit(join(repo, 'a.ts')),
      shell('2', 'npm test'),
      shellResult('2', false),
    ]);
    expect(captureHints(refused, repo, repo)).toEqual([]);
    const denied = transcript([shell('1', 'npm test'), shellResult('1', true, 'Permission to use Bash has been denied.')]);
    expect(captureHints(denied, repo, repo)).toEqual([]);
    const grep = transcript([shell('1', 'grep x f'), shellResult('1', true), edit(join(repo, 'a.ts')), shell('2', 'grep x f'), shellResult('2', false)]);
    expect(captureHints(grep, repo, repo)).toEqual([]);
  });

  it('counts a writing shell command as the change in between, and reads git and interpreter keys', () => {
    const git = transcript([
      shell('1', 'git push origin main'),
      shellResult('1', true),
      shell('w', 'echo fix > a.ts'),
      shell('2', 'git push origin main'),
      shellResult('2', false),
    ]);
    expect(captureHints(git, repo, repo)).toEqual(['`git push` failed, then passed']);
    const script = transcript([
      shell('1', 'FOO=1 node scripts/build.mjs --x'),
      shellResult('1', true),
      edit(join(repo, 'b.ts')),
      shell('2', 'node scripts/build.mjs'),
      shellResult('2', false),
    ]);
    expect(captureHints(script, repo, repo)).toEqual(['`node scripts/build.mjs` failed, then passed']);
    const local = transcript([shell('1', './run.sh'), shellResult('1', true), edit(join(repo, 'b.ts')), shell('2', './run.sh'), shellResult('2', false)]);
    expect(captureHints(local, repo, repo)).toEqual(['`./run.sh` failed, then passed']);
  });

  it('never reads routine failures or scratch scripts as a fix', () => {
    for (const command of ['npx prettier --check .', 'docker exec pg psql', 'gh api repos/x', 'python3 /tmp/probe.py', 'git status', 'cd only']) {
      const path = transcript([shell('1', command), shellResult('1', true), edit(join(repo, 'a.ts')), shell('2', command), shellResult('2', false)]);
      expect(captureHints(path, repo, repo)).toEqual([]);
    }
  });

  it('names the file edited most, at five edits or more, and never prose or files outside the repo', () => {
    const hot = join(repo, 'src', 'hot.ts');
    const path = transcript([
      ...Array.from({ length: 5 }, () => edit(hot)),
      ...Array.from({ length: 6 }, () => edit(join(repo, 'README.md'))),
      ...Array.from({ length: 6 }, () => edit(join(dir, 'outside.ts'))),
      ...Array.from({ length: 6 }, () => edit(join(repo, 'node_modules', 'x.js'))),
    ]);
    expect(captureHints(path, repo, repo)).toEqual(['`src/hot.ts` edited 5 times']);
  });

  it('cuts a long path from the left so the file name survives', () => {
    const deep = join(repo, ...Array.from({ length: 12 }, (_, i) => `folder${i}`), 'file.ts');
    const [hint] = captureHints(transcript(Array.from({ length: 5 }, () => edit(deep))), repo, repo);
    expect(hint).toMatch(/^`….*file\.ts` edited 5 times$/);
  });

  it(`gives at most ${MAX_CAPTURE_HINTS} hints, in order`, () => {
    const file = join(repo, 'a.ts');
    const path = transcript([
      user('we always squash'),
      shell('l', 'aws ssm put-parameter --name x'),
      shell('1', 'npm test'),
      shellResult('1', true),
      ...Array.from({ length: 5 }, () => edit(file)),
      shell('2', 'npm test'),
      shellResult('2', false),
    ]);
    const hints = captureHints(path, repo, repo);
    expect(hints).toHaveLength(MAX_CAPTURE_HINTS);
    expect(hints[0]).toMatch(/^you said/);
    expect(hints[1]).toMatch(/^changed outside the repo/);
    expect(hints[2]).toBe('`npm test` failed, then passed');
  });

  it('reads only the window, and nothing from a missing transcript', () => {
    const path = transcript([{ ...user('we always squash'), timestamp: '2026-11-01T00:00:00Z' }]);
    expect(captureHints(path, repo, repo, Date.parse('2026-12-01T00:00:00Z'))).toEqual([]);
    expect(captureHints(join(dir, 'missing'), repo, repo)).toEqual([]);
  });
});

describe('renderCaptureTrigger', () => {
  it('is the trigger byte for byte with no hints', () => {
    expect(renderCaptureTrigger([])).toBe(CAPTURE_TRIGGER);
    expect(renderCaptureTrigger(null)).toBe(CAPTURE_TRIGGER);
    expect(renderCaptureTrigger([], { short: true })).toBe(CAPTURE_TRIGGER_SHORT);
  });

  it('puts the hints before the reply line, which stays last', () => {
    const out = renderCaptureTrigger(['a', 'b', 'c', 'd'], { short: true });
    expect(out.startsWith('Harbor capture pass: call harbor_record_learning')).toBe(true);
    expect(out).toContain(' Worth a look: a; b; c. Reply only ');
    expect(out.endsWith('Reply only Done., or Harbor: saved "<title>".')).toBe(true);
  });
});
