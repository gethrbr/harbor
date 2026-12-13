// "Send now and steer" and "Fork from here" as the desktop app runs them: a
// stop and a new turn, and a new chat whose first message carries the earlier
// chat, in a new worktree. `claude` is a fake on a scratch PATH and the repo a
// scratch one, so no real agent, session or ~/.claude is ever touched.

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ThreadRunEvent, ThreadSendRequest } from '../bridge.js';
import { STOPPED, ThreadRuns } from '../thread-runs.js';
import { createWorktree } from '../thread-worktrees.js';
import { fakeClaude } from './_fake-claude.js';

/** Answers with its argv and folder, or works until stopped when the message ends in "hang". */
const FAKE_CLAUDE = fakeClaude(`
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
if (text.endsWith('hang')) {
  say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Working.' }] } });
  setInterval(() => undefined, 1000);
} else {
  say({ type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), text }) }] } });
  say({ type: 'result', subtype: 'success', is_error: false, result: '' });
}
`);

let root = '';
let bin = '';
let repo = '';

const gitEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
});

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-steer-fork-')));
  bin = join(root, 'bin');
  repo = join(root, 'shop');
  mkdirSync(bin);
  mkdirSync(repo);
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}\n${FAKE_CLAUDE}`);
  chmodSync(join(bin, 'claude'), 0o755);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env: gitEnv() });
  writeFileSync(join(repo, 'README.md'), 'hi\n');
  execFileSync('git', ['add', '.'], { cwd: repo, env: gitEnv() });
  execFileSync('git', ['commit', '-q', '-m', 'first'], { cwd: repo, env: gitEnv() });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = (): NodeJS.ProcessEnv => ({ PATH: bin });

const request = (text: string, more: Partial<ThreadSendRequest> = {}): ThreadSendRequest => ({
  id: 's1',
  vendor: 'claude',
  cwd: repo,
  text,
  mode: 'ask',
  newChat: false,
  model: null,
  ...more,
});

function runToEnd(runs: ThreadRuns, send: ThreadSendRequest): Promise<ThreadRunEvent[]> {
  return new Promise((resolve, reject) => {
    const events: ThreadRunEvent[] = [];
    const reply = runs.send(send, (event) => {
      events.push(event);
      if (event.kind === 'done') resolve(events);
    });
    if (!reply.ok) reject(new Error(reply.error));
  });
}

/** The argv, folder and message words (read from its stdin line) the fake printed. */
function argsSeen(events: ThreadRunEvent[]): { argv: string[]; cwd: string; text: string } {
  const first = events.find((event) => event.kind === 'text');
  if (first?.kind !== 'text') throw new Error(`no text in ${JSON.stringify(events)}`);
  return JSON.parse(first.text) as { argv: string[]; cwd: string; text: string };
}

describe('steer: stop, then the new words as the next turn', () => {
  it('stops the running turn and resumes the same chat with the note and the words', async () => {
    const runs = new ThreadRuns({ env: env(), killGraceMs: 200 });
    const first: ThreadRunEvent[] = [];
    expect(runs.send(request('build it hang'), (event) => first.push(event)).ok).toBe(true);
    await expect.poll(() => first.length).toBe(1);
    // What the page does for "Send now and steer": Stop, wait for the exit, send.
    expect(runs.stop('s1')).toEqual({ ok: true });
    expect(first.at(-1)).toMatchObject({ kind: 'done', ok: false, error: STOPPED });
    await runs.waitForExit('s1');
    const note = '(Harbor stopped your previous answer before it finished so I could send this. Carry on with this in mind.)';
    const events = await runToEnd(runs, request(`${note}\n\nuse the grid`));
    const seen = argsSeen(events);
    expect(seen.argv.slice(0, 3)).toEqual(['-p', '--resume', 's1']);
    expect(seen.text).toBe(`${note}\n\nuse the grid`);
    expect(events.at(-1)).toMatchObject({ kind: 'done', ok: true });
  });
});

describe('fork: a new chat carrying the earlier one, in a new worktree', () => {
  it('starts a fresh session in the worktree with the carried chat before the words', async () => {
    const made = await createWorktree({ cwd: repo, prompt: 'carry on with tax' }, gitEnv(), () => 'frk001');
    if (!made.ok) throw new Error(made.error);
    const runs = new ThreadRuns({ env: env() });
    const id = '3f2b8c1e-9a4d-4e7f-8b6a-1c2d3e4f5a6b';
    const text = 'This chat carries on from an earlier chat with you, "Cart". ...\n\ncarry on with tax';
    const events = await runToEnd(runs, request(text, { id, newChat: true, cwd: made.path }));
    const { argv, cwd, text: words } = argsSeen(events);
    expect(argv.slice(0, 3)).toEqual(['-p', '--session-id', id]);
    // A fresh session, never Claude Code's whole-chat --fork-session.
    expect(argv).not.toContain('--fork-session');
    expect(words).toBe(text);
    expect(realpathSync(cwd)).toBe(made.path);
    expect(events).toContainEqual(expect.objectContaining({ kind: 'session', sessionId: id }));
  });
});
