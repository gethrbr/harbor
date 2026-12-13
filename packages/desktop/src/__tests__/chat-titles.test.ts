// AI chat titles: the queue, the cache, the backoff and the flags that keep a title call out
// of Harbor. Every agent call is a mock; the one real spawn runs a fake agent on a scratch
// folder. The kept file lives in a scratch folder, never the app's or the person's.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CHANNELS, mainCapabilities } from '../bridge.js';
import {
  ChatTitles,
  cheapModel,
  claudeProjectDir,
  claudeTitleArgs,
  cleanAiTitle,
  codexTitleArgs,
  mainScript,
  MAX_TRIES,
  removeIfEmpty,
  replyTo,
  RETRY_AFTER_MS,
  spawnTitleCall,
  type TitleCall,
  titleEnv,
  titlePrompt,
  titleRequests,
  type TitleWriter,
  WRITER_DOWN_MS,
  writersFor,
} from '../chat-titles.js';
import { isThreadId } from '../harbor-cli.js';

const CLAUDE: TitleWriter = { vendor: 'claude', binary: '/bin/claude', model: 'haiku' };
const CODEX: TitleWriter = { vendor: 'codex', binary: '/bin/codex', model: 'gpt-6-luna' };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'chat-titles-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A runner whose calls are recorded and answered by `answer`, released by hand. */
function manualRunner(answer: (call: TitleCall) => string | Error) {
  const calls: TitleCall[] = [];
  const pending: Array<() => void> = [];
  const run = (call: TitleCall): Promise<string> =>
    new Promise((resolve, reject) => {
      calls.push(call);
      pending.push(() => {
        const said = answer(call);
        if (said instanceof Error) reject(said);
        else resolve(said);
      });
    });
  // Calls start after an await (the agent list), so each round lets them in first.
  const releaseAll = async (): Promise<void> => {
    for (let round = 0; round < 30; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      pending.shift()?.();
    }
  };
  return { calls, pending, run, releaseAll };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('cleanAiTitle', () => {
  it('keeps a short title as given, capital first', () => {
    expect(cleanAiTitle('fix scroll in Threads\n')).toBe('Fix scroll in Threads');
  });
  it('takes off quotes, a "Title:" lead, markdown and the stop at the end', () => {
    expect(cleanAiTitle('Title: "Audit Sway user emails."')).toBe('Audit Sway user emails');
    expect(cleanAiTitle('**Sway leads from X**')).toBe('Sway leads from X');
    expect(cleanAiTitle('\n\n  Sway leads from X!  \nmore')).toBe('Sway leads from X');
  });
  it('keeps Hebrew as Hebrew', () => {
    expect(cleanAiTitle('רעיונות ללקוחות חדשים')).toBe('רעיונות ללקוחות חדשים');
  });
  it('turns down an answer that is not a title', () => {
    expect(cleanAiTitle('')).toBeNull();
    expect(cleanAiTitle('Formatting the first ask and not emailing the GrowthMarketer at all')).toBeNull();
    expect(cleanAiTitle('x'.repeat(61))).toBeNull();
  });
  it('turns down a title in another script than the ask', () => {
    const hebrew = mainScript('תחשוב אולי אפשר להציע לה איזה שת״פ');
    expect(cleanAiTitle('Sway onboarding and premium plan ideas', hebrew)).toBeNull();
    expect(cleanAiTitle('הצעת שת״פ ל-Sway', hebrew)).toBe('הצעת שת״פ ל-Sway');
  });
});

describe('the language', () => {
  it('finds the script most letters are in', () => {
    expect(mainScript('אנחנו חייבים לפצח to investige all the tricks')?.language).toBe('Hebrew');
    expect(mainScript('fix the scroll')).toBeNull();
    expect(mainScript('исправь прокрутку в threads')?.language).toMatch(/Russian/);
    expect(mainScript('')).toBeNull();
  });
});

describe('the call', () => {
  it('asks for the title only, from the ask and the reply, fenced as data', () => {
    const prompt = titlePrompt({ ask: 'look like   shit\nformat them well', reply: 'I formatted the 12 lead rows into a table.' });
    expect(prompt).toContain('2 to 6 words');
    expect(prompt).toContain('Write it in the language of the ask.');
    expect(prompt).toContain('<ask>\nlook like shit format them well\n</ask>');
    expect(prompt).toContain('<reply>\nI formatted the 12 lead rows into a table.\n</reply>');
  });

  it('names Hebrew outright for a Hebrew ask, and leaves out a missing reply', () => {
    const prompt = titlePrompt({ ask: 'תחשוב אולי אפשר להציע לה שת״פ', reply: null });
    expect(prompt).toContain('Write it in Hebrew');
    expect(prompt).not.toContain('<reply>');
  });

  it("takes the agent's answer to the first ask, not later turns", () => {
    const messages = [
      { role: 'user', text: 'ok' },
      { role: 'user', text: 'Look like shit, plz format them well!' },
      { role: 'agent', text: 'Checking the leads table.' },
      { role: 'agent', text: 'Formatted the leads table: one row per lead.' },
      { role: 'user', text: 'GrowthMarketer dont email him' },
      { role: 'agent', text: 'Removed GrowthMarketer.' },
    ];
    expect(replyTo('look like shit plz format them well', messages)).toBe('Formatted the leads table: one row per lead.');
    expect(replyTo('an ask that was cut from the chat', messages)).toBeNull();
  });

  it('removes the empty project entry Claude Code made, and nothing with a file in it', () => {
    const config = join(dir, 'claude-config');
    const work = join(dir, 'work');
    mkdirSync(work);
    const entry = claudeProjectDir({ CLAUDE_CONFIG_DIR: config }, work);
    expect(entry.startsWith(join(config, 'projects', '-'))).toBe(true);
    mkdirSync(join(entry, 'memory'), { recursive: true });
    removeIfEmpty(entry);
    expect(existsSync(entry)).toBe(false);
    mkdirSync(join(entry, 'memory'), { recursive: true });
    writeFileSync(join(entry, 'memory', 'note.md'), 'kept');
    removeIfEmpty(entry);
    expect(existsSync(join(entry, 'memory', 'note.md'))).toBe(true);
  });

  it('runs Claude Code with no hooks, settings, MCP, tools or saved session', () => {
    const args = claudeTitleArgs('haiku');
    expect(args.slice(0, 3)).toEqual(['-p', '--model', 'haiku']);
    expect(args[args.indexOf('--settings') + 1]).toBe('{"disableAllHooks":true}');
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands']));
    expect(args).not.toContain('--mcp-config');
  });

  it('runs Codex with no hooks, user config, rules or session file, read only', () => {
    const args = codexTitleArgs('gpt-6-luna', '/tmp/x', '/tmp/y/answer.txt');
    expect(args[0]).toBe('exec');
    expect(args).toEqual(expect.arrayContaining(['--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check']));
    expect(args[args.indexOf('--disable') + 1]).toBe('hooks');
    expect(args[args.indexOf('-s') + 1]).toBe('read-only');
    expect(args[args.indexOf('-m') + 1]).toBe('gpt-6-luna');
    expect(args[args.length - 1]).toBe('-');
  });

  it('turns off the left-off brief and Claude Code auto-memory, and keeps the rest of the env', () => {
    expect(titleEnv({ PATH: '/bin', HARBOR_HOME: '/h' })).toEqual({
      PATH: '/bin',
      HARBOR_HOME: '/h',
      HARBOR_LEFT_OFF: '0',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    });
  });

  it('picks Haiku for Claude Code and the smallest listed model for Codex', () => {
    expect(cheapModel('claude', [])).toBe('haiku');
    expect(
      cheapModel('codex', [
        { id: 'gpt-6', label: 'GPT-6' },
        { id: 'gpt-6-luna', label: 'GPT-6-Luna' },
      ])
    ).toBe('gpt-6-luna');
    expect(cheapModel('codex', [{ id: 'gpt-6', label: 'GPT-6' }])).toBeNull();
  });

  it("asks the chat's own agent first, then the others", () => {
    expect(writersFor('codex', [CLAUDE, CODEX]).map((w) => w.vendor)).toEqual(['codex', 'claude']);
    expect(writersFor('cursor', [CLAUDE, CODEX]).map((w) => w.vendor)).toEqual(['claude', 'codex']);
  });

  it('spawns the agent in the shared empty folder, prompt on stdin, and answers stdout', async () => {
    const bin = join(dir, 'claude');
    const log = join(dir, 'log.json');
    writeFileSync(
      bin,
      `#!/usr/bin/env node
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), input, leftOff: process.env.HARBOR_LEFT_OFF }));
  process.stdout.write('Fix scroll in Threads\\n');
});
`
    );
    chmodSync(bin, 0o755);
    const raw = await spawnTitleCall({ writer: { vendor: 'claude', binary: bin, model: 'haiku' }, prompt: 'PROMPT', env: titleEnv(process.env) });
    expect(raw).toBe('Fix scroll in Threads\n');
    const seen = JSON.parse(readFileSync(log, 'utf8')) as { args: string[]; cwd: string; input: string; leftOff: string };
    expect(seen.input).toBe('PROMPT');
    expect(seen.leftOff).toBe('0');
    expect(seen.cwd).toMatch(/harbor-chat-titles$/);
    expect(seen.args).toEqual(claudeTitleArgs('haiku'));
  });

  it('rejects when the agent stops with an error', async () => {
    const bin = join(dir, 'claude');
    writeFileSync(bin, '#!/bin/sh\necho "Not logged in" >&2\nexit 1\n');
    chmodSync(bin, 0o755);
    await expect(spawnTitleCall({ writer: { ...CLAUDE, binary: bin }, prompt: 'p', env: process.env })).rejects.toThrow(/Not logged in/);
  });
});

describe('ChatTitles', () => {
  const chat = (id: string, vendor = 'claude'): { id: string; vendor: string; asks: string[] } => ({
    id,
    vendor,
    asks: [`fix the thing in ${id}`],
  });

  it('writes a title once, tells the page, and answers it from the file after', async () => {
    const runner = manualRunner(() => 'Fix the thing');
    const landed: Array<[string, string]> = [];
    const titles = new ChatTitles({ dir, env: {}, writers: async () => [CLAUDE], run: runner.run, onTitle: (id, t) => landed.push([id, t]) });
    expect(titles.request([chat('a')])).toEqual({});
    await settle();
    expect(runner.calls).toHaveLength(1);
    // Asked again while it runs: no second call.
    titles.request([chat('a')]);
    await runner.releaseAll();
    expect(landed).toEqual([['a', 'Fix the thing']]);
    expect(titles.request([chat('a')])).toEqual({ a: 'Fix the thing' });

    // A new app start reads the file: never computed twice.
    const again = manualRunner(() => 'Other');
    const reopened = new ChatTitles({ dir, env: {}, writers: async () => [CLAUDE], run: again.run, onTitle: () => undefined });
    expect(reopened.request([chat('a')])).toEqual({ a: 'Fix the thing' });
    await settle();
    expect(again.calls).toHaveLength(0);
    const kept = JSON.parse(readFileSync(join(dir, 'chat-titles.json'), 'utf8')) as { titles: Record<string, { title: string; by: string }> };
    expect(kept.titles['a']).toMatchObject({ title: 'Fix the thing', by: 'claude' });
  });

  it('runs at most two calls at once', async () => {
    const runner = manualRunner(() => 'A title');
    const titles = new ChatTitles({ dir, env: {}, writers: async () => [CLAUDE], run: runner.run, onTitle: () => undefined });
    titles.request(['a', 'b', 'c', 'd', 'e'].map((id) => chat(id)));
    await settle();
    expect(runner.calls).toHaveLength(2);
    runner.pending.shift()?.();
    await settle();
    await settle();
    expect(runner.calls).toHaveLength(3);
    await runner.releaseAll();
    expect(runner.calls).toHaveLength(5);
  });

  it('gives the sessions of one chat (same asks) one title from one call', async () => {
    const runner = manualRunner(() => 'Shared title');
    const landed: Array<[string, string]> = [];
    const titles = new ChatTitles({ dir, env: {}, writers: async () => [CLAUDE], run: runner.run, onTitle: (id, t) => landed.push([id, t]) });
    const same = (id: string): { id: string; vendor: string; asks: string[] } => ({ id, vendor: 'claude', asks: ['update the plan'] });
    titles.request([same('a'), same('b')]);
    await runner.releaseAll();
    expect(runner.calls).toHaveLength(1);
    expect(landed).toEqual([
      ['a', 'Shared title'],
      ['b', 'Shared title'],
    ]);
    // A third session found later reuses it at once.
    expect(titles.request([same('c')])).toEqual({ c: 'Shared title' });
    await runner.releaseAll();
    expect(runner.calls).toHaveLength(1);
  });

  it('asks nothing for a chat with no asks', async () => {
    const runner = manualRunner(() => 'A title');
    const titles = new ChatTitles({ dir, env: {}, writers: async () => [CLAUDE], run: runner.run, onTitle: () => undefined });
    titles.request([{ id: 'a', vendor: 'claude', asks: [] }]);
    await settle();
    expect(runner.calls).toHaveLength(0);
  });

  it("falls back to another agent when the chat's own fails, and skips the failed one for a while", async () => {
    let now = 1_000_000;
    const runner = manualRunner((call) => (call.writer.vendor === 'codex' ? new Error('not signed in') : 'From Claude'));
    const landed: string[] = [];
    const titles = new ChatTitles({
      dir,
      env: {},
      writers: async () => [CLAUDE, CODEX],
      run: runner.run,
      onTitle: (_id, t) => landed.push(t),
      now: () => now,
    });
    titles.request([chat('a', 'codex')]);
    await runner.releaseAll();
    expect(runner.calls.map((c) => c.writer.vendor)).toEqual(['codex', 'claude']);
    expect(landed).toEqual(['From Claude']);
    titles.request([chat('b', 'codex')]);
    await runner.releaseAll();
    expect(runner.calls.map((c) => c.writer.vendor)).toEqual(['codex', 'claude', 'claude']);
    now += WRITER_DOWN_MS + 1;
    titles.request([chat('c', 'codex')]);
    await runner.releaseAll();
    expect(runner.calls[3]?.writer.vendor).toBe('codex');
  });

  it('backs off a failed chat, then leaves it on the local rule', async () => {
    let now = 1_000_000;
    const runner = manualRunner(() => 'this answer is far too long to be any kind of short chat title');
    const titles = new ChatTitles({ dir, env: {}, writers: async () => [CLAUDE], run: runner.run, onTitle: () => undefined, now: () => now });
    for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
      titles.request([chat('a')]);
      await runner.releaseAll();
      expect(runner.calls).toHaveLength(attempt + 1);
      // Asked again before the wait is over: no call.
      titles.request([chat('a')]);
      await runner.releaseAll();
      expect(runner.calls).toHaveLength(attempt + 1);
      now += RETRY_AFTER_MS[attempt] ?? 0;
    }
    now += 24 * 60 * 60_000;
    titles.request([chat('a')]);
    await runner.releaseAll();
    expect(runner.calls).toHaveLength(MAX_TRIES);
  });

  it('spends no try when no agent can write a title', async () => {
    const runner = manualRunner(() => 'A title');
    let writers: TitleWriter[] = [];
    const titles = new ChatTitles({ dir, env: {}, writers: async () => writers, run: runner.run, onTitle: () => undefined });
    titles.request([chat('a')]);
    await runner.releaseAll();
    expect(runner.calls).toHaveLength(0);
    writers = [CLAUDE];
    titles.request([chat('a')]);
    await runner.releaseAll();
    expect(runner.calls).toHaveLength(1);
  });

  it('reads a broken file as empty', () => {
    writeFileSync(join(dir, 'chat-titles.json'), '{not json');
    const titles = new ChatTitles({ dir, env: {}, writers: async () => [], run: async () => 'x', onTitle: () => undefined });
    expect(titles.request([chat('a')])).toEqual({});
  });
});

describe('titleRequests', () => {
  it('keeps only well-formed chats with thread ids, asks capped', () => {
    const asks = ['a'.repeat(1_000), 'b'.repeat(1_000), 42, '  '];
    const chats = titleRequests(
      {
        chats: [
          { id: '7f3c1a2b-1111-2222-3333-444455556666', vendor: 'claude', asks },
          { id: '../etc/passwd', vendor: 'claude', asks: ['x'] },
          { id: 'abc', vendor: 7, asks: ['x'] },
        ],
      },
      isThreadId
    );
    expect(chats).toHaveLength(1);
    expect(chats[0]?.asks.join('').length).toBe(1_500);
    expect(titleRequests('nope', isThreadId)).toEqual([]);
  });

  it('is a channel main answers, and the title event one it only sends', () => {
    expect(mainCapabilities()).toContain('chatTitles');
    expect(mainCapabilities()).not.toContain('chatTitle');
    expect(CHANNELS.chatTitle).toBe('harbor:chat-title');
  });
});
