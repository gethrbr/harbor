/**
 * `harbor threads`: each agent session on this machine, read from the handoff
 * snapshots and the recall log the hooks keep. Every test runs in a scratch
 * Harbor home (`_isolate-home.ts` moves HOME first, and each test points
 * HARBOR_HOME at its own folder), never the person's `~/.harbor`.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  HANDOFF_DIR,
  noteSnapshotPrompt,
  noteSnapshotReply,
  // @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the snapshot the
  // command reads must be the one the hook actually writes.
} from '../../hooks/_handoff.mjs';
import { THREADS_MAX, renderThreads, repoName, runThreads, type AgentThread } from '../commands/threads.js';
import { main } from '../index.js';
import { handoffDir, harborDir } from '../paths.js';

const ORIGIN = 'https://github.com/acme/shop.git';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'harbor-threads-'));
  vi.stubEnv('HARBOR_HOME', home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

interface Snapshot {
  vendor?: unknown;
  sessionId?: unknown;
  originUrl?: unknown;
  cwd?: unknown;
  branch?: unknown;
  transcriptPath?: unknown;
  prompts?: unknown;
  lastReply?: unknown;
  at?: unknown;
}

function snapshot(fields: Snapshot): Snapshot {
  return {
    v: 1,
    vendor: 'claude',
    sessionId: 's1',
    originUrl: ORIGIN,
    cwd: '/work/shop',
    branch: 'main',
    transcriptPath: null,
    prompts: [{ at: '2026-12-10T09:00:00.000Z', text: 'fix the cart' }],
    lastReply: null,
    at: '2026-12-10T09:00:00.000Z',
    ...fields,
  } as Snapshot;
}

function writeSnapshot(name: string, body: unknown): void {
  mkdirSync(join(home, 'handoff'), { recursive: true });
  writeFileSync(join(home, 'handoff', name), typeof body === 'string' ? body : JSON.stringify(body));
}

function writeLog(lines: readonly unknown[]): void {
  writeFileSync(
    join(home, 'recall-outcomes.jsonl'),
    lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n'
  );
}

describe('where it reads', () => {
  it('reads HARBOR_HOME when it runs, not when it was loaded', async () => {
    expect(handoffDir()).toBe(join(home, 'handoff'));
    writeSnapshot('snap-claude-s1.json', snapshot({}));
    expect((await runThreads()).threads.map((t) => t.id)).toEqual(['s1']);

    const other = mkdtempSync(join(tmpdir(), 'harbor-threads-other-'));
    try {
      vi.stubEnv('HARBOR_HOME', other);
      expect(handoffDir()).toBe(join(other, 'handoff'));
      expect((await runThreads()).threads).toEqual([]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('reads the snapshot the hook writes, from the folder the hook writes it to', async () => {
    // The hook fixes its folder when it loads, from HOME (moved to scratch by
    // `_isolate-home.ts`); the CLI resolves it at call time. Unset, both are one folder.
    vi.stubEnv('HARBOR_HOME', '');
    expect(homedir().startsWith(tmpdir())).toBe(true);
    expect(HANDOFF_DIR as string).toBe(handoffDir());
    expect((HANDOFF_DIR as string).startsWith(homedir())).toBe(true);

    const id = `contract-${Date.now()}`;
    noteSnapshotPrompt({ vendor: 'codex', sessionId: id, originUrl: ORIGIN, cwd: '/work/shop', branch: 'fix/cart', transcriptPath: '/t.jsonl', prompt: 'make the cart test pass' });
    noteSnapshotReply({ vendor: 'codex', sessionId: id, reply: 'Done: 3 of 3 green.' });

    const thread = (await runThreads()).threads.find((t) => t.id === id);
    expect(thread).toMatchObject({
      id,
      vendor: 'codex',
      originUrl: ORIGIN,
      repo: 'shop',
      branch: 'fix/cart',
      cwd: '/work/shop',
      reply: 'Done: 3 of 3 green.',
    });
    expect(thread?.prompts.map((p) => p.text)).toEqual(['make the cart test pass']);
    rmSync(harborDir(), { recursive: true, force: true });
  });
});

describe('the --json answer', () => {
  it('is exactly the documented shape', async () => {
    writeSnapshot(
      'snap-claude-s1.json',
      snapshot({
        transcriptPath: '/secret/t.jsonl',
        prompts: [
          { at: '2026-12-10T09:00:00.000Z', text: 'fix the cart' },
          { at: '2026-12-10T09:05:00.000Z', text: 'and the tests' },
        ],
        lastReply: 'Fixed it.',
        at: '2026-12-10T09:06:00.000Z',
      })
    );
    const { threads } = await runThreads();
    expect(threads).toEqual([
      {
        id: 's1',
        vendor: 'claude',
        originUrl: ORIGIN,
        repo: 'shop',
        branch: 'main',
        cwd: '/work/shop',
        at: '2026-12-10T09:06:00.000Z',
        prompts: [
          { at: '2026-12-10T09:00:00.000Z', text: 'fix the cart' },
          { at: '2026-12-10T09:05:00.000Z', text: 'and the tests' },
        ],
        reply: 'Fixed it.',
        delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
        title: 'Fix the cart',
        asks: ['fix the cart'],
      } satisfies AgentThread,
    ]);
  });

  it('is what `harbor threads --json` prints', async () => {
    writeSnapshot('snap-cursor-c1.json', snapshot({ vendor: 'cursor', sessionId: 'c1' }));
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      written.push(String(chunk));
      return true;
    });
    expect(await main(['threads', '--json'])).toBe(0);
    const printed = JSON.parse(written.join('')) as { threads: AgentThread[] };
    expect(Object.keys(printed)).toEqual(['threads']);
    expect(printed.threads.map((t) => [t.id, t.vendor])).toEqual([['c1', 'cursor']]);
  });

  it('refuses a subcommand it does not have', async () => {
    const said: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      said.push(String(chunk));
      return true;
    });
    expect(await main(['threads', 'rm'])).toBe(1);
    expect(said.join('')).toContain('harbor threads [--json]');
  });
});

describe('what Harbor sent each session', () => {
  it('counts each outcome under its name, per session, and ignores the rest', async () => {
    writeSnapshot('snap-claude-s1.json', snapshot({ sessionId: 's1' }));
    writeSnapshot('snap-codex-s2.json', snapshot({ vendor: 'codex', sessionId: 's2' }));
    writeLog([
      { at: '2026-12-10T09:00:01.000Z', sessionId: 's1', outcome: 'delivered' },
      { at: '2026-12-10T09:01:00.000Z', sessionId: 's1', outcome: 'delivered-delta' },
      { at: '2026-12-10T09:02:00.000Z', sessionId: 's1', outcome: 'delivered-delta' },
      { at: '2026-12-10T09:03:00.000Z', sessionId: 's1', outcome: 'redelivered-after-compact' },
      { at: '2026-12-10T09:04:00.000Z', sessionId: 's1', outcome: 'empty-bundle' },
      { at: '2026-12-10T09:05:00.000Z', sessionId: 's1', outcome: 'no-shift' },
      { at: '2026-12-10T09:06:00.000Z', sessionId: 's1', outcome: 'request-failed' },
      { at: '2026-12-10T09:07:00.000Z', sessionId: 's1', outcome: 'context-lost' },
      { at: '2026-12-10T09:00:30.000Z', sessionId: 's2', outcome: 'delivered' },
      { at: '2026-12-10T09:00:30.000Z', sessionId: 'nobody', outcome: 'delivered' },
    ]);
    const { threads } = await runThreads();
    const byId = new Map(threads.map((t) => [t.id, t]));
    expect(byId.get('s1')?.delivery).toEqual({ start: 1, updates: 2, afterCompact: 1, nothingNew: 2 });
    expect(byId.get('s2')?.delivery).toEqual({ start: 1, updates: 0, afterCompact: 0, nothingNew: 0 });
    expect(byId.has('nobody')).toBe(false);
  });

  it('skips lines that are not rows, and never fails on them', async () => {
    writeSnapshot('snap-claude-s1.json', snapshot({}));
    writeLog([
      '{"at":"2026-12-10T09:00:01.000Z","sessionId":"s1","outcome":"delivered"}',
      'not json at all',
      '{"at":"2026-12-10T09:00:02.000Z","sessionId":"s1","outc',
      '[1,2,3]',
      'null',
      { at: '2026-12-10T09:00:03.000Z', outcome: 'delivered' },
      { at: '2026-12-10T09:00:03.000Z', sessionId: 's1', outcome: 42 },
      { at: '2026-12-10T09:00:04.000Z', sessionId: 's1', outcome: 'delivered-delta' },
    ]);
    const [thread] = (await runThreads()).threads;
    expect(thread?.delivery).toEqual({ start: 1, updates: 1, afterCompact: 0, nothingNew: 0 });
  });

  it('takes the last activity from the log when it is newer than the snapshot', async () => {
    writeSnapshot('snap-claude-s1.json', snapshot({ at: '2026-12-10T09:00:00.000Z' }));
    writeLog([
      { at: '2026-12-10T11:30:00.000Z', sessionId: 's1', outcome: 'no-shift' },
      { at: 'not a time', sessionId: 's1', outcome: 'no-shift' },
    ]);
    const [thread] = (await runThreads()).threads;
    expect(thread?.at).toBe('2026-12-10T11:30:00.000Z');
  });
});

describe('the repo a thread is in', () => {
  it('is the last part of the origin, without .git', () => {
    expect(repoName('https://github.com/acme/shop.git', '/work/x')).toBe('shop');
    expect(repoName('https://github.com/acme/shop', null)).toBe('shop');
    expect(repoName('git@github.com:acme/shop.git', null)).toBe('shop');
    expect(repoName('https://github.com/acme/shop/', null)).toBe('shop');
  });

  it('is the folder when the origin has no name in it, or there is none', () => {
    expect(repoName('https://local-repo.harbor.invalid/0123abcd', '/work/scratch')).toBe('scratch');
    expect(repoName('https://outside-repos.harbor.invalid', '/Users/me/notes/')).toBe('notes');
    expect(repoName(null, '/work/shop')).toBe('shop');
  });

  it('is null when neither says', () => {
    expect(repoName(null, null)).toBeNull();
    expect(repoName('https://local-repo.harbor.invalid/0123abcd', null)).toBeNull();
  });
});

describe('which threads, in what order', () => {
  it('lists newest first', async () => {
    writeSnapshot('snap-claude-old.json', snapshot({ sessionId: 'old', prompts: [], at: '2026-12-08T09:00:00.000Z' }));
    writeSnapshot('snap-claude-new.json', snapshot({ sessionId: 'new', prompts: [], at: '2026-12-10T09:00:00.000Z' }));
    writeSnapshot('snap-codex-mid.json', snapshot({ vendor: 'codex', sessionId: 'mid', prompts: [], at: '2026-12-09T09:00:00.000Z' }));
    expect((await runThreads()).threads.map((t) => t.id)).toEqual(['new', 'mid', 'old']);
  });

  it(`gives at most ${THREADS_MAX}, the newest`, async () => {
    const start = Date.parse('2026-12-01T00:00:00.000Z');
    for (let i = 0; i < THREADS_MAX + 5; i += 1) {
      writeSnapshot(`snap-claude-t${i}.json`, snapshot({ sessionId: `t${i}`, at: new Date(start + i * 60_000).toISOString(), prompts: [] }));
    }
    const { threads } = await runThreads();
    expect(threads).toHaveLength(THREADS_MAX);
    expect(threads[0]?.id).toBe(`t${THREADS_MAX + 4}`);
    expect(threads.some((t) => t.id === 't4')).toBe(false);
    expect(threads.some((t) => t.id === 't5')).toBe(true);
  });

  it('skips files that are not a session snapshot', async () => {
    writeSnapshot('snap-claude-good.json', snapshot({ sessionId: 'good' }));
    writeSnapshot('snap-claude-torn.json', '{"vendor":"claude","sessionId":"to');
    writeSnapshot('snap-claude-array.json', [1, 2]);
    writeSnapshot('snap-claude-noid.json', snapshot({ sessionId: undefined }));
    writeSnapshot('snap-claude-novendor.json', snapshot({ vendor: '' }));
    writeSnapshot('snap-claude-notime.json', snapshot({ sessionId: 'notime', at: 'never', prompts: [] }));
    writeSnapshot('pending-s9.json', snapshot({ sessionId: 's9' }));
    writeSnapshot('snap-claude-s3.txt', snapshot({ sessionId: 's3' }));
    mkdirSync(join(home, 'handoff', 'snap-claude-dir.json'));
    expect((await runThreads()).threads.map((t) => t.id)).toEqual(['good']);
  });

  it('keeps the prompts that are prompts, and reads a missing field as null', async () => {
    writeSnapshot(
      'snap-claude-s1.json',
      snapshot({
        prompts: [{ at: '2026-12-10T09:00:00.000Z', text: 'kept' }, { at: 5, text: 'x' }, 'loose', null, { at: '2026-12-10T09:01:00.000Z' }],
        originUrl: undefined,
        branch: null,
        cwd: undefined,
        lastReply: 7,
      })
    );
    const [thread] = (await runThreads()).threads;
    expect(thread).toMatchObject({ originUrl: null, repo: null, branch: null, cwd: null, reply: null });
    expect(thread?.prompts).toEqual([{ at: '2026-12-10T09:00:00.000Z', text: 'kept' }]);
  });
});

describe('a machine with nothing yet', () => {
  it('is an empty list, and creates nothing', async () => {
    rmSync(home, { recursive: true, force: true });
    expect(await runThreads()).toEqual({ threads: [] });
    expect(existsSync(home)).toBe(false);
  });

  it('is the snapshots alone when there is no recall log', async () => {
    writeSnapshot('snap-claude-s1.json', snapshot({}));
    const [thread] = (await runThreads()).threads;
    expect(thread?.delivery).toEqual({ start: 0, updates: 0, afterCompact: 0, nothingNew: 0 });
  });

  it('writes nothing where it reads', async () => {
    writeSnapshot('snap-claude-s1.json', snapshot({}));
    writeLog([{ at: '2026-12-10T09:00:01.000Z', sessionId: 's1', outcome: 'delivered' }]);
    const before = readdirSync(home, { recursive: true }).map(String).sort();
    const logTime = statSync(join(home, 'recall-outcomes.jsonl')).mtimeMs;
    await runThreads();
    expect(readdirSync(home, { recursive: true }).map(String).sort()).toEqual(before);
    expect(statSync(join(home, 'recall-outcomes.jsonl')).mtimeMs).toBe(logTime);
  });
});

describe('the table', () => {
  const thread: AgentThread = {
    id: 's1',
    vendor: 'claude',
    originUrl: ORIGIN,
    repo: 'shop',
    branch: 'main',
    cwd: '/work/shop',
    at: '2026-12-10T09:00:00.000Z',
    prompts: [{ at: '2026-12-10T09:00:00.000Z', text: 'fix the cart\nand then\tthe tests' }],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
    // No title: the table falls back to the first prompt, as for a thread from an older CLI.
    title: '',
    asks: [],
  };
  const now = Date.parse('2026-12-10T12:00:00.000Z');

  it('shows time ago, the agent, the repo and the first prompt on one line', () => {
    const text = renderThreads({ threads: [thread] }, now);
    expect(text).toContain('1 thread on this machine, newest first.');
    expect(text).toContain('3 h ago  Claude Code  shop  fix the cart and then the tests');
  });

  it('cuts a long prompt, and says when none was kept', () => {
    const long = { ...thread, id: 's2', prompts: [{ at: thread.at, text: 'word '.repeat(40) }] };
    const none = { ...thread, id: 's3', vendor: 'gemini', repo: null, prompts: [] };
    const lines = renderThreads({ threads: [long, none] }, now).split('\n');
    expect(lines[2]?.endsWith('…')).toBe(true);
    expect(lines[3]).toContain('(no prompt kept)');
    expect(lines[3]).toContain('Gemini CLI');
  });

  it('shows the person\'s own words for a chat Harbor carried in, in the old formats and the fence', () => {
    const at = thread.at;
    const fork = {
      ...thread,
      id: 's4',
      prompts: [{ at, text: 'This chat carries on from an earlier chat with you, "Cart". Here is that chat:\n\n<earlier-chat>\nMe: hi\n</earlier-chat>\n\nCarry on from there. My next message:\n\nadd the tax line' }],
    };
    // Kept cut short before its end: all carried, so the next prompt is the ask.
    const cut = { ...thread, id: 's5', prompts: [{ at, text: 'Harbor moved this chat to you from Codex.\n\nMe: hi' }, { at, text: 'now the tests' }] };
    const fenced = { ...thread, id: 's6', prompts: [{ at, text: '<carried_chat>\nHarbor moved this chat back to you from Codex.\n</carried_chat>\nship it' }] };
    const lines = renderThreads({ threads: [fork, cut, fenced] }, now).split('\n');
    expect(lines[2]?.endsWith('  add the tax line')).toBe(true);
    expect(lines[3]?.endsWith('  now the tests')).toBe(true);
    expect(lines[4]?.endsWith('  ship it')).toBe(true);
  });

  it('names a chat by its title when it has one', () => {
    const text = renderThreads({ threads: [{ ...thread, title: 'Fix the cart' }] }, now);
    expect(text).toContain('3 h ago  Claude Code  shop  Fix the cart');
  });

  it('says plainly when there is nothing yet', () => {
    expect(renderThreads({ threads: [] }, now)).toMatch(/^No threads on this machine yet\./);
  });
});

describe('the asks an AI title is written from', () => {
  it('keeps the first substantive asks, made plain, without replies or commands', async () => {
    writeSnapshot(
      'snap-claude-s1.json',
      snapshot({
        prompts: [
          { at: '2026-12-10T09:00:00.000Z', text: 'ok yalla' },
          { at: '2026-12-10T09:01:00.000Z', text: '/clear' },
          { at: '2026-12-10T09:02:00.000Z', text: 'look like shit plz **format** them well in `src/app/leads.tsx`' },
          { at: '2026-12-10T09:03:00.000Z', text: 'yes' },
          { at: '2026-12-10T09:04:00.000Z', text: 'and send the leads from X to the Notion table' },
        ],
      })
    );
    const [thread] = (await runThreads()).threads;
    expect(thread?.asks).toEqual([
      'look like shit plz format them well in leads.tsx',
      'and send the leads from X to the Notion table',
    ]);
  });

  it('keeps at most four asks and about 1,500 characters in all', async () => {
    const long = (n: number): string => `build the ${n} feature ${'with many words '.repeat(60)}`;
    writeSnapshot(
      'snap-claude-s1.json',
      snapshot({
        prompts: [1, 2, 3, 4, 5].map((n) => ({ at: `2026-12-10T09:0${n}:00.000Z`, text: long(n) })),
      })
    );
    const [thread] = (await runThreads()).threads;
    expect(thread?.asks.length).toBeLessThanOrEqual(4);
    expect(thread?.asks.join('').length).toBeLessThanOrEqual(1_500);
    expect(thread?.asks[0]).toMatch(/^build the 1 feature/);
  });

  it('is empty for a chat with no ask that names it', async () => {
    writeSnapshot('snap-claude-s1.json', snapshot({ prompts: [{ at: '2026-12-10T09:00:00.000Z', text: 'ok' }] }));
    const [thread] = (await runThreads()).threads;
    expect(thread?.asks).toEqual([]);
  });
});
