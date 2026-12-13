// The e2e rig's fake `claude` (e2e/rig/fake-claude.mjs), checked against the app's own
// run parser and the CLI's own thread readers, so the Threads end-to-end test stands on
// a fake that the real code reads as a Claude Code chat. Everything here is in a scratch
// folder: the fake's HOME, HARBOR_HOME and repo.

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runThread } from '../../../cli/src/commands/thread.js';
import { runThreads } from '../../../cli/src/commands/threads.js';
import type { ThreadRunEvent, ThreadSendRequest } from '../bridge.js';
import { ThreadRuns } from '../thread-runs.js';

const FAKE = resolve(__dirname, '..', '..', 'e2e', 'rig', 'fake-claude.mjs');

let root = '';
let home = '';
let harborHome = '';
let repo = '';
let bin = '';

/** The rig's wrapper, as setup.sh writes it: only a `-p` call reaches the fake. */
function wrapper(rigHome: string): string {
  return [
    '#!/bin/sh',
    'for arg in "$@"; do',
    `  if [ "$arg" = "-p" ]; then FAKE_CLAUDE_HOME="${rigHome}" exec "${process.execPath}" "${FAKE}" "$@"; fi`,
    'done',
    'exit 0',
    '',
  ].join('\n');
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-e2e-fake-claude-')));
  home = join(root, 'home');
  harborHome = join(home, '.harbor');
  repo = join(home, 'code', 'shop-api');
  bin = join(root, 'bin');
  mkdirSync(repo, { recursive: true });
  mkdirSync(bin);
  execFileSync('git', ['-C', repo, 'init', '-q']);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/shop-api.git']);
  writeFileSync(join(bin, 'claude'), wrapper(home));
  chmodSync(join(bin, 'claude'), 0o755);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The env the app runs agents with in the rig: the scratch account, the fake first on PATH. */
const env = (): NodeJS.ProcessEnv => ({ PATH: `${bin}:${process.env['PATH'] ?? ''}`, HOME: home, HARBOR_HOME: harborHome });

/** A first message to a new Claude Code chat, as the page sends it. */
const newChat = (id: string, text: string): ThreadSendRequest => ({
  id,
  vendor: 'claude',
  cwd: repo,
  text,
  mode: 'ask',
  newChat: true,
  model: null,
});

function runToEnd(runs: ThreadRuns, request: ThreadSendRequest): Promise<ThreadRunEvent[]> {
  return new Promise((resolveRun, reject) => {
    const events: ThreadRunEvent[] = [];
    const reply = runs.send(request, (event) => {
      events.push(event);
      if (event.kind === 'done') resolveRun(events);
    });
    if (!reply.ok) reject(new Error(reply.error));
  });
}

describe("the e2e rig's fake claude", () => {
  it('answers a new chat the way the app reads a Claude Code run: its id, one reply, then done', async () => {
    const id = '5a1d7c2e-3b4f-4a6d-8e9f-0b1c2d3e4f5a';
    const runs = new ThreadRuns({ env: env(), newRunId: () => 'run-1' });
    const events = await runToEnd(runs, newChat(id, 'Why does the cart total round down?'));
    const at = { runId: 'run-1', threadId: id };
    expect(events).toEqual([
      { ...at, kind: 'session', sessionId: id },
      { ...at, kind: 'text', text: expect.stringMatching(/^Fake Claude Code read your message/) },
      { ...at, kind: 'done', ok: true },
    ]);
    // The app closes its stdin at the result, and the fake exits.
    await expect.poll(() => runs.isRunning(id)).toBe(false);
  }, 20_000);

  it('leaves a transcript and a snapshot that harbor threads lists and harbor thread reads', async () => {
    const id = '6b2e8d3f-4c5a-4b7e-9f0a-1c2d3e4f5a6b';
    const runs = new ThreadRuns({ env: env(), newRunId: () => 'run-2' });
    await runToEnd(runs, newChat(id, 'Add a test for the coupon code.'));

    const folder = join(home, '.claude', 'projects', repo.replace(/[^A-Za-z0-9]/g, '-'));
    expect(existsSync(join(folder, `${id}.jsonl`))).toBe(true);
    const options = {
      dir: join(harborHome, 'handoff'),
      recallLog: join(harborHome, 'none.jsonl'),
      claudeProjects: join(home, '.claude', 'projects'),
      claudeSessions: join(home, '.claude', 'sessions'),
    };
    const { threads } = await runThreads(options);
    const listed = threads.find((thread) => thread.id === id);
    expect(listed).toMatchObject({ vendor: 'claude', cwd: repo, repo: 'shop-api', reply: expect.stringMatching(/^Fake Claude Code/) });
    expect(listed?.prompts.map((prompt) => prompt.text)).toEqual(['Add a test for the coupon code.']);

    const read = await runThread(id, { ...options, guardStops: [join(harborHome, 'no-stops.jsonl')], learnedGraceMs: 0 });
    expect(read.ok).toBe(true);
    expect(read.thread.source).toBe('transcript');
    expect(read.thread.messages.map((message) => [message.role, message.text.slice(0, 24)])).toEqual([
      ['user', 'Add a test for the coupo'],
      ['agent', 'Fake Claude Code read yo'],
    ]);
  }, 20_000);

  it('does nothing, as the old shim did, for a call that is not a chat run', () => {
    for (const args of [['--version'], ['-p', '--output-format', 'text', '--no-session-persistence'], ['-p', '/context', '--output-format', 'stream-json', '--verbose']]) {
      const out = spawnSync(join(bin, 'claude'), args, { env: env(), input: 'a title, please\n', encoding: 'utf8', timeout: 10_000 });
      expect(out.status).toBe(0);
      expect(out.stdout).toBe('');
    }
    expect(existsSync(join(harborHome, 'handoff', 'snap-claude-x.json'))).toBe(false);
  });

  it('refuses to write anywhere but the scratch account it was set up for', () => {
    const elsewhere = join(root, 'other-home');
    mkdirSync(elsewhere);
    const args = ['-p', '--session-id', 'x', '--output-format', 'stream-json', '--input-format', 'stream-json'];
    const line = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' }, uuid: 'u1' })}\n`;
    const wrongHome = spawnSync(join(bin, 'claude'), args, { env: { ...env(), HOME: elsewhere }, input: line, encoding: 'utf8', cwd: repo, timeout: 10_000 });
    expect(wrongHome.status).toBe(2);
    expect(wrongHome.stderr).toMatch(/refusing to write/);
    const wrongHarbor = spawnSync(join(bin, 'claude'), args, { env: { ...env(), HARBOR_HOME: join(elsewhere, '.harbor') }, input: line, encoding: 'utf8', cwd: repo, timeout: 10_000 });
    expect(wrongHarbor.status).toBe(2);
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});
