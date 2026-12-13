// A second opinion (frontend `second-opinion-model.ts`): the same question goes to another
// agent in a new chat of its own, look only, with the chat carried before it. `claude`
// and `codex` are fakes on a scratch PATH, with a scratch HOME, that print what they
// were run with, so no real agent runs and the real ~/.claude and ~/.codex are never read.

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ApprovalServer } from '../approvals.js';
import type { ThreadRunEvent, ThreadSendRequest } from '../bridge.js';
import { checkSendRequest, claudeArgs, LOOK_ONLY_DENIED, ThreadRuns } from '../thread-runs.js';
import { fakeClaude } from './_fake-claude.js';

const FAKE_CLAUDE = fakeClaude(`
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify([...process.argv.slice(2), 'stdin', text]) }] } });
say({ type: 'result', subtype: 'success', is_error: false, result: '' });
`);

const FAKE_CODEX = `
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
say({ type: 'thread.started', thread_id: '0199b000-0000-7000-8000-00000000beef' });
say({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: JSON.stringify(process.argv.slice(2)) } });
say({ type: 'turn.completed', usage: {} });
`;

/** The id the page gives the second opinion's new chat. */
const NEW_ID = '3f2a1b0c-9d8e-4f7a-8b6c-5d4e3f2a1b0c';

/** What the page sends: the carried chat (its own fence and second-opinion line), then the question. */
const CARRIED = [
  '<carried_chat>',
  'Harbor moved this chat to you from Claude Code. You were not in it, so this is what Harbor carried: the chat as text.',
  '<earlier-chat>\n\nMe: the cart total skips tax\n\nClaude Code: It does, in cart.ts.\n\n</earlier-chat>',
  'Harbor is asking you for a second opinion. Look only: read what you need, change no files.',
  'That is all Harbor carried. My next message follows this block.',
  '</carried_chat>',
  'is the fix in cart.ts right?',
].join('\n\n');

let root = '';
let bin = '';
let cwd = '';

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-second-opinion-')));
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

const env = (): NodeJS.ProcessEnv => ({ PATH: bin, HOME: root, HARBOR_HOME: join(root, 'harbor-empty') });

const request = (more: Partial<ThreadSendRequest>): ThreadSendRequest => ({
  id: NEW_ID,
  vendor: 'claude',
  cwd,
  text: CARRIED,
  mode: 'full',
  newChat: true,
  model: null,
  lookOnly: true,
  ...more,
});

/** One send to its end: its events and the argv the fake printed. */
function runToEnd(runs: ThreadRuns, sent: ThreadSendRequest): Promise<{ events: ThreadRunEvent[]; argv: string[] }> {
  return new Promise((resolve, reject) => {
    const events: ThreadRunEvent[] = [];
    const reply = runs.send(sent, (event) => {
      events.push(event);
      if (event.kind !== 'done') return;
      const text = events.find((each) => each.kind === 'text');
      resolve({ events, argv: text?.kind === 'text' ? (JSON.parse(text.text) as string[]) : [] });
    });
    if (!reply.ok) reject(new Error(reply.error));
  });
}

describe('a second opinion', () => {
  it('is checked as look only, whatever mode the page sent', () => {
    expect(checkSendRequest(request({}))).toMatchObject({ mode: 'ask', lookOnly: true });
    const plain = checkSendRequest(request({ lookOnly: undefined }));
    expect(plain).toMatchObject({ mode: 'full' });
    expect(plain).not.toHaveProperty('lookOnly');
    // Only `true` turns it on.
    expect(checkSendRequest({ ...request({}), lookOnly: 'yes' })).toMatchObject({ mode: 'full' });
  });

  it("denies Claude Code's file-writing tools, and only on a look-only run", () => {
    const checked = checkSendRequest(request({}));
    if ('error' in checked) throw new Error(checked.error);
    const argv = claudeArgs(checked);
    expect(argv.slice(3, 5)).toEqual(['--permission-mode', 'default']);
    const at = argv.indexOf('--disallowedTools');
    expect(argv[at + 1]?.split(',')).toEqual([...LOOK_ONLY_DENIED]);
    expect(argv.slice(-2)).toEqual(['--input-format', 'stream-json']);
    expect(claudeArgs({ ...checked, lookOnly: undefined })).not.toContain('--disallowedTools');
  });

  it('runs Claude Code in a new chat, look only, the carried chat before the question, and asks nothing in the chat', async () => {
    const server = new ApprovalServer();
    await server.listen();
    try {
      const runs = new ThreadRuns({ env: env(), approvals: server });
      const { events, argv } = await runToEnd(runs, request({}));
      expect(argv.slice(0, 5)).toEqual(['-p', '--session-id', NEW_ID, '--permission-mode', 'default']);
      expect(argv).toContain('--disallowedTools');
      // No approval card can be asked for: the run carries no approval flags.
      expect(argv).not.toContain('--permission-prompt-tool');
      expect(argv).not.toContain('--mcp-config');
      // The carry-over and the question reach the agent word for word, the question last.
      expect(argv.slice(-2)).toEqual(['stdin', CARRIED]);
      expect(argv.at(-1)).toContain('<earlier-chat>');
      expect(argv.at(-1)).toContain('second opinion');
      expect(argv.at(-1)?.endsWith('is the fix in cart.ts right?')).toBe(true);
      expect(events.find((event) => event.kind === 'session')).toMatchObject({ sessionId: NEW_ID });
      expect(events.at(-1)).toMatchObject({ kind: 'done', ok: true });
    } finally {
      server.close();
    }
  });

  it("runs Codex in its read-only sandbox even when the page's box is on Run anything", async () => {
    const runs = new ThreadRuns({ env: env() });
    const { events, argv } = await runToEnd(runs, request({ vendor: 'codex' }));
    expect(argv).toEqual(['exec', '--json', '-C', cwd, '-c', 'sandbox_mode="read-only"', '--', CARRIED]);
    expect(argv).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(events.find((event) => event.kind === 'session')).toMatchObject({ sessionId: '0199b000-0000-7000-8000-00000000beef' });
    expect(events.at(-1)).toMatchObject({ kind: 'done', ok: true });
  });
});
