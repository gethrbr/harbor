// Switching agents in the middle of a chat (frontend `switches.ts`): the new
// agent's own chat starts with what Harbor carried, the person's words after
// it, and every later message resumes that agent's session. Switching back
// resumes the first agent's own session. `claude` and `codex` are fakes on a
// scratch PATH that print what they were run with, so no real agent runs and
// the real ~/.claude and ~/.codex are never read.

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ThreadRunEvent, ThreadSendRequest } from '../bridge.js';
import { MAX_SEND_TEXT, ThreadRuns } from '../thread-runs.js';
import { fakeClaude } from './_fake-claude.js';

/**
 * Claude Code: says it started, then prints its argv as its answer, followed by
 * `stdin` and the words of the stream-json line it read there (`fakeClaude`).
 */
const FAKE_CLAUDE = fakeClaude(`
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
say({ type: 'system', subtype: 'init', session_id: 'ignored' });
say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify([...process.argv.slice(2), 'stdin', text]) }] } });
say({ type: 'result', subtype: 'success', is_error: false, result: '' });
`);

/** Codex: gives the chat its own id, then prints its argv as its answer. */
const FAKE_CODEX = `
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
say({ type: 'thread.started', thread_id: '0199b000-0000-7000-8000-00000000c0de' });
say({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: JSON.stringify(process.argv.slice(2)) } });
say({ type: 'turn.completed', usage: {} });
`;

const CODEX_SESSION = '0199b000-0000-7000-8000-00000000c0de';
/** The id the page gives a new chat before it is sent. */
const NEW_ID = '7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5';

/** What a switch to Codex sends: the carried chat, then the person's words. */
const CARRIED = [
  'Harbor moved this chat to you from Claude Code. You were not in it, so this is what Harbor carried: the chat as text and the rules Harbor keeps here.',
  '<earlier-chat>',
  'Me: fix the cart total, and keep "quotes" and $HOME as they are',
  '--resume should never be read as a flag',
  'Claude Code: The total skips tax. Fixed in cart.ts.',
  '</earlier-chat>',
  '<carried-rules>\nHarbor learned these in this chat:\n- Run the cart tests before saying done.\n</carried-rules>',
  'That is all Harbor carried. My next message:',
  'add a test for it',
].join('\n\n');

let root = '';
let bin = '';
let cwd = '';

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-thread-switch-')));
  bin = join(root, 'bin');
  cwd = join(root, 'shop');
  mkdirSync(bin);
  mkdirSync(cwd);
  for (const [name, source] of [
    ['claude', FAKE_CLAUDE],
    ['codex', FAKE_CODEX],
  ] as const) {
    const script = join(bin, name);
    writeFileSync(script, `#!${process.execPath}\n${source}`);
    chmodSync(script, 0o755);
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** One send to its end: the events, the session it says, and the argv the fake printed. */
function runToEnd(runs: ThreadRuns, request: ThreadSendRequest): Promise<{ events: ThreadRunEvent[]; session: string | null; argv: string[] }> {
  return new Promise((resolve, reject) => {
    const events: ThreadRunEvent[] = [];
    const reply = runs.send(request, (event) => {
      events.push(event);
      if (event.kind !== 'done') return;
      const text = events.find((each) => each.kind === 'text');
      const session = events.find((each) => each.kind === 'session');
      resolve({
        events,
        session: session?.kind === 'session' ? session.sessionId : null,
        argv: text?.kind === 'text' ? (JSON.parse(text.text) as string[]) : [],
      });
    });
    if (!reply.ok) reject(new Error(reply.error));
  });
}

const send = (more: Partial<ThreadSendRequest>): ThreadSendRequest => ({
  id: 'claude-1',
  vendor: 'claude',
  cwd,
  text: 'hello',
  mode: 'ask',
  newChat: false,
  model: null,
  ...more,
});

describe('switching a chat from Claude Code to Codex and back', () => {
  it("starts Codex's own chat with the carried text, then resumes Codex's session, then Claude Code's", async () => {
    const runs = new ThreadRuns({ env: { PATH: bin } });

    // The switch: a new Codex chat in the same folder, the carried text word for word.
    const first = await runToEnd(runs, send({ id: NEW_ID, vendor: 'codex', newChat: true, text: CARRIED, model: 'gpt-6.2-sol' }));
    expect(first.session).toBe(CODEX_SESSION);
    expect(first.argv).toEqual(['exec', '--json', '-C', cwd, '-c', 'sandbox_mode="read-only"', '-m', 'gpt-6.2-sol', '--', CARRIED]);
    expect(first.argv.at(-1)?.endsWith('My next message:\n\nadd a test for it')).toBe(true);
    expect(first.events.at(-1)).toMatchObject({ kind: 'done', ok: true });

    // The next message goes to Codex's own session, resumed, with only the person's words.
    const next = await runToEnd(runs, send({ id: CODEX_SESSION, vendor: 'codex', text: 'and the fee' }));
    expect(next.session).toBeNull();
    expect(next.argv).toEqual(['exec', 'resume', '--json', '-c', 'sandbox_mode="read-only"', CODEX_SESSION, '--', 'and the fee']);

    // Switching back resumes Claude Code's own session, with what happened since first.
    const away = 'Harbor moved this chat back to you from Codex. This is what happened while you were away, as text.\n\n<while-away>\n\nMe: and the fee\n\n</while-away>\n\nThat is all Harbor carried. My next message:\n\nthanks';
    const back = await runToEnd(runs, send({ id: 'claude-1', vendor: 'claude', text: away }));
    expect(back.session).toBeNull();
    expect(back.argv.slice(0, 3)).toEqual(['-p', '--resume', 'claude-1']);
    expect(back.argv.slice(-2)).toEqual(['stdin', away]);
  });

  it('a switch to Claude Code starts its chat under the page id, which is its session from then on', async () => {
    const runs = new ThreadRuns({ env: { PATH: bin } });
    const first = await runToEnd(runs, send({ id: NEW_ID, vendor: 'claude', newChat: true, text: CARRIED }));
    expect(first.session).toBe(NEW_ID);
    expect(first.argv.slice(0, 3)).toEqual(['-p', '--session-id', NEW_ID]);
    expect(first.argv.slice(-2)).toEqual(['stdin', CARRIED]);
    // The first answer's agent has exited before the next message goes.
    await expect.poll(() => runs.isRunning(NEW_ID)).toBe(false);
    const next = await runToEnd(runs, send({ id: NEW_ID, vendor: 'claude', text: 'go on' }));
    expect(next.argv.slice(0, 3)).toEqual(['-p', '--resume', NEW_ID]);
  });

  it('takes a carried message up to the limit the page caps it at, and refuses a longer one', () => {
    // The page keeps the carried chat and the words within 20,000 (`SEND_LIMIT` in switches.ts).
    expect(MAX_SEND_TEXT).toBe(20_000);
    const runs = new ThreadRuns({ env: { PATH: bin } });
    const tooLong = runs.send(send({ id: NEW_ID, vendor: 'codex', newChat: true, text: 'x'.repeat(MAX_SEND_TEXT + 1) }), () => undefined);
    expect(tooLong.ok).toBe(false);
  });
});
