/**
 * Antigravity CLI's chats for `harbor threads` and `harbor thread`: the list from its
 * `conversation_summaries.db`, and a chat's words from its ACP replay. Every fixture is
 * shaped like a real agy 1.5.31 row or notification, written in a scratch folder: no test
 * reads the real `~/.gemini`.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  agyOnPath,
  antigravityChats,
  chatFromUpdates,
  chatOfRow,
  folderOf,
  inTempFolder,
  isSubagentRow,
  readAntigravityChat,
  summaryTime,
  type AcpReplay,
} from '../antigravity-chats.js';
import { runThread } from '../commands/thread.js';
import { followedOriginOf, runThreads, threadFromAntigravity } from '../commands/threads.js';
import { OUTSIDE_REPOS_ORIGIN, normalizeOriginUrl } from '../origin.js';

const CHAT = '1f72599d-16ed-4eac-8c7f-771e14baae4d';
const EDITOR_CHAT = '3fe71bf8-cf0c-4f00-a5c5-a8b4d1cf2223';
const OLDER = '44419c6b-ee81-4d82-9546-057c31225d8a';
const SCRATCH_CHAT = '9b3c1d2e-5f60-4a7b-8c9d-0e1f2a3b4c5d';
const SUB_A = '2d13020d-3b94-4ec3-8e99-88876d7813d6';
const SUB_B = '00d7caa6-88ab-421a-9acb-adf2ff6a44d2';
const EMPTY_CHAT = '4496837c-9b68-42e0-a294-4a551ec9cc39';
const SHOP_CHAT = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const HOME_CHAT = '6c5d4e3f-2a1b-4c0d-9e8f-7a6b5c4d3e2f';
/** A project folder outside every temp folder; only its path is read, never the folder. */
const PROJECT = resolve('/work/shop');

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'harbor-antigravity-'));
  home = join(root, 'antigravity-cli');
  mkdirSync(join(home, 'conversations'), { recursive: true });
  vi.stubEnv('HARBOR_HOME', join(root, 'harbor'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'));
  vi.stubEnv('CODEX_HOME', join(root, 'codex'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

interface SyncDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
}

const hasSqlite = await import('node:sqlite').then(
  () => true,
  () => false
);

/** The summaries table as agy 1.5.31 creates it (the columns read here, and a few more); `create` false adds rows to it. */
async function writeSummaries(rows: readonly { id: string; preview: string; at: string; folders: string }[], create = true): Promise<void> {
  const { DatabaseSync } = (await import('node:sqlite')) as unknown as { DatabaseSync: new (path: string) => SyncDb };
  const db = new DatabaseSync(join(home, 'conversation_summaries.db'));
  if (create) db.exec(
    'CREATE TABLE `conversation_summaries` (`conversation_id` text,`title` text NOT NULL DEFAULT "",`preview` text NOT NULL DEFAULT "",`step_count` integer NOT NULL DEFAULT 0,`last_modified_time` datetime NOT NULL,`workspace_uris` text NOT NULL,`status` text NOT NULL DEFAULT "",PRIMARY KEY (`conversation_id`));'
  );
  const insert = db.prepare('INSERT INTO conversation_summaries (conversation_id, preview, last_modified_time, workspace_uris) VALUES (?, ?, ?, ?)');
  for (const row of rows) insert.run(row.id, row.preview, row.at, row.folders);
  db.close();
}

/** The CLI's own copy of a chat: only its being there is read. */
function ownCopy(id: string): void {
  writeFileSync(join(home, 'conversations', `${id}.db`), '');
}

/** A git repo in `folder` whose origin is `remote`, as a project Harbor follows has; its origin key. */
function gitRepo(folder: string, remote: string): string {
  mkdirSync(folder, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: folder });
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: folder });
  return normalizeOriginUrl(remote);
}

/** A replay as agy's ACP server sends it for the chat "היי". */
const REPLAY: unknown[] = [
  { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'היי' } },
  { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'היי! איך ' }, messageId: 'step-1' },
  { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'אפשר לעזור?' }, messageId: 'step-1' },
  { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'goal' }] },
  { sessionUpdate: 'usage_update', used: 10784, size: 1048576 },
];

describe('reading a summaries row', () => {
  it('takes the first file folder of workspace_uris as a path', () => {
    // Built from this machine's paths: a file URL is `file:///C:/...` on Windows.
    const shop = join(root, 'gtm-cockpit');
    const spaced = join(root, 'a b');
    expect(folderOf(JSON.stringify([pathToFileURL(shop).href]))).toBe(shop);
    expect(folderOf(JSON.stringify(['https://example.com', pathToFileURL(spaced).href]))).toBe(spaced);
    expect(folderOf('[]')).toBeNull();
    expect(folderOf('not json')).toBeNull();
  });

  it("says nothing for Go's zero time, a chat with no message yet", () => {
    expect(summaryTime('0001-01-01 00:00:00+00:00')).toBeNull();
  });

  it('knows a subagent row by the chat that started it', () => {
    expect(isSubagentRow({ parent_conversation_id: CHAT, nesting_depth: 1 })).toBe(true);
    expect(isSubagentRow({ parent_conversation_id: '', nesting_depth: 0 })).toBe(false);
    expect(isSubagentRow({ conversation_id: CHAT })).toBe(false);
  });

  it("reads Go's time as SQLite keeps it", () => {
    expect(summaryTime('2026-12-15 14:26:28.20526+00:00')).toBe('2026-12-15T14:26:28.205Z');
    expect(summaryTime('soon')).toBeNull();
  });

  it('keeps only chats the CLI has its own copy of, with a real id', () => {
    const folder = join(root, 'w');
    const row = { conversation_id: CHAT, preview: ' היי ', last_modified_time: '2026-12-15 14:26:28+00:00', workspace_uris: JSON.stringify([pathToFileURL(folder).href]) };
    expect(chatOfRow(row, () => true)).toEqual({ id: CHAT, cwd: folder, preview: 'היי', at: '2026-12-15T14:26:28.000Z' });
    expect(chatOfRow(row, () => false)).toBeNull();
    expect(chatOfRow({ ...row, conversation_id: '../../etc' }, () => true)).toBeNull();
    expect(chatOfRow({ ...row, last_modified_time: '' }, () => true)).toBeNull();
  });
});

describe('a temp folder', () => {
  it('is a root or anything inside one, never a folder that only starts with its name', () => {
    const tmp = join(root, 'tmp');
    expect(inTempFolder(tmp, [tmp])).toBe(true);
    expect(inTempFolder(join(tmp, 'agy-cap-scratch'), [tmp])).toBe(true);
    expect(inTempFolder(`${tmp}-not`, [tmp])).toBe(false);
    expect(inTempFolder(PROJECT, [tmp])).toBe(false);
  });
});

describe('a replayed chat', () => {
  it("joins the agent's chunks by messageId, and keeps how full the context is", () => {
    const read = chatFromUpdates(REPLAY);
    expect(read.entries).toEqual([
      { role: 'user', text: 'היי', at: null, images: [] },
      { role: 'agent', text: 'היי! איך אפשר לעזור?', at: null, images: [] },
    ]);
    // Antigravity says only the context's fill: no tokens and no cost are made up.
    expect(read.usage?.context).toEqual({ used: 10784, window: 1048576, model: null });
    expect(read.usage).toMatchObject({ input: 0, output: 0, estimatedCostUsd: null, billing: 'subscription' });
    expect(chatFromUpdates(REPLAY.filter((each) => (each as { sessionUpdate: string }).sessionUpdate !== 'usage_update')).usage).toBeNull();
  });

  it('keeps two messages the person sent in a row apart', () => {
    // A message sent before the agent answered the one before it replays right after it.
    const read = chatFromUpdates([
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'look\n\nImage attached at /i/a.png' } },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'and add it to paddle' } },
    ]);
    expect(read.entries.map((entry) => entry.text)).toEqual(['look\n\nImage attached at /i/a.png', 'and add it to paddle']);
  });

  it('keeps two replies apart, and leaves out an empty one', () => {
    const read = chatFromUpdates([
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'one' }, messageId: 'step-1' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'two' }, messageId: 'step-3' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '  ' }, messageId: 'step-5' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'x' }, messageId: 'step-6' },
    ]);
    expect(read.entries.map((entry) => entry.text)).toEqual(['one', 'two']);
  });

  it('asks the replay for the chat in its folder, and says null when it failed', async () => {
    const asked: [string, string][] = [];
    const replay: AcpReplay = (id, cwd) => {
      asked.push([id, cwd]);
      return Promise.resolve(REPLAY);
    };
    expect((await readAntigravityChat(CHAT, '/w', replay))?.entries).toHaveLength(2);
    expect(asked).toEqual([[CHAT, '/w']]);
    expect(await readAntigravityChat(CHAT, '/w', () => Promise.resolve(null))).toBeNull();
    expect(await readAntigravityChat(CHAT, '/w', () => Promise.reject(new Error('no agy')))).toBeNull();
    expect(await readAntigravityChat('-rf', '/w', replay)).toBeNull();
    expect(asked).toHaveLength(1);
  });
});

describe('finding agy', () => {
  it('looks in absolute PATH folders only, so a repo cannot plant one', () => {
    const bin = join(root, 'bin');
    const repo = join(root, 'repo');
    mkdirSync(bin);
    mkdirSync(repo);
    for (const dir of [bin, repo]) {
      writeFileSync(join(dir, 'agy'), '#!/bin/sh\n', { mode: 0o755 });
      writeFileSync(join(dir, 'agy.exe'), '', { mode: 0o755 });
    }
    expect(agyOnPath({ PATH: ['.', 'repo', bin].join(delimiter) }, 'darwin')).toBe(join(bin, 'agy'));
    expect(agyOnPath({ PATH: ['.', 'repo'].join(delimiter) }, 'darwin')).toBeNull();
    expect(agyOnPath({ Path: bin }, 'win32')).toBe(join(bin, 'agy.exe'));
    expect(agyOnPath({}, 'darwin')).toBeNull();
  });
});

describe('an Antigravity chat as a thread', () => {
  it('is titled by its first message, under its folder', () => {
    const thread = threadFromAntigravity({ id: CHAT, cwd: root, preview: 'Fix the login page', at: '2026-12-15T14:26:28.205Z' }, null);
    expect(thread).toMatchObject({ id: CHAT, vendor: 'antigravity', cwd: root, title: 'Fix the login page', asks: ['Fix the login page'], reply: null });
    expect(thread.prompts).toEqual([{ at: '2026-12-15T14:26:28.205Z', text: 'Fix the login page' }]);
  });

  it('is named by its agent and folder when it has no first message', () => {
    const thread = threadFromAntigravity({ id: CHAT, cwd: join(root, 'shop'), preview: '', at: '2026-12-15T14:26:28.205Z' }, null);
    expect(thread.title).toBe('Antigravity chat in shop');
    expect(thread.asks).toEqual([]);
  });

  it("is titled and asked by a Claude Code chat's own rule, not its first message as typed", () => {
    const at = '2026-12-15T14:26:28.205Z';
    const cwd = join(root, 'shop');
    const long = threadFromAntigravity(
      { id: CHAT, cwd, preview: 'please fix the login page so the reset link works again and also check every other auth page', at },
      null
    );
    // As titleOfSessions gives a Claude Code chat with that first ask.
    expect(long.title).toBe('Fix the login page so the reset link works again');
    expect(long.asks).toEqual(['please fix the login page so the reset link works again and also check every other auth page']);
    // A greeting or a slash command names nothing: the chat is named by its agent and repo, and
    // has no ask to write an AI title from, as a Claude Code chat's would not.
    for (const preview of ['היי', 'ok', '/plan']) {
      const thread = threadFromAntigravity({ id: CHAT, cwd, preview, at }, null);
      expect(thread.title).toBe('Antigravity chat in shop');
      expect(thread.asks).toEqual([]);
      expect(thread.prompts).toEqual([{ at, text: preview }]);
    }
  });

  it("is under its repo's name, as a Claude Code chat in that folder is", () => {
    const thread = threadFromAntigravity(
      { id: CHAT, cwd: join(root, 'shop-checkout'), preview: 'hi', at: '2026-12-15T14:26:28.205Z' },
      'https://github.com/acme/shop'
    );
    expect(thread).toMatchObject({ originUrl: 'https://github.com/acme/shop', repo: 'shop' });
  });
});

describe('where an Antigravity chat is listed', () => {
  it('only in a folder this machine follows, as the hooks keep a Claude Code chat only there', () => {
    const shop = gitRepo(join(root, 'shop'), 'https://github.com/acme/shop.git');
    const off = gitRepo(join(root, 'off'), 'https://github.com/acme/off.git');
    const cache = new Map<string, string>();
    // A followed repo, and a folder inside it, are keyed on its origin.
    expect(followedOriginOf(join(root, 'shop'), [shop], cache)).toBe(shop);
    mkdirSync(join(root, 'shop', 'web'));
    expect(followedOriginOf(join(root, 'shop', 'web'), [shop], cache)).toBe(shop);
    // A repo Harbor is off in, a scratch folder (gone since), the home folder, or no folder: none.
    expect(followedOriginOf(join(root, 'off'), [shop], cache)).toBeNull();
    expect(followedOriginOf(join(root, 'off'), [shop, off], new Map())).toBe(off);
    expect(followedOriginOf(join(root, 'agy-cap-scratch', 'proof'), [shop], cache)).toBeNull();
    expect(followedOriginOf(homedir(), [shop, OUTSIDE_REPOS_ORIGIN], cache)).toBeNull();
    expect(followedOriginOf(null, [shop], cache)).toBeNull();
    // With work outside a repo on, a plain folder is listed under that key, as the hooks key it.
    expect(followedOriginOf(join(root, 'notes'), [shop, OUTSIDE_REPOS_ORIGIN], new Map())).toBe(OUTSIDE_REPOS_ORIGIN);
  });
});

describe.skipIf(!hasSqlite)('the list and the chat, from the summaries table', () => {
  beforeEach(async () => {
    await writeSummaries([
      { id: CHAT, preview: 'היי', at: '2026-12-15 14:26:28.20526+00:00', folders: JSON.stringify([pathToFileURL(PROJECT).href]) },
      { id: OLDER, preview: 'Read notes.txt', at: '2026-12-15 14:08:46+00:00', folders: '[]' },
      // A chat of the Antigravity editor: the CLI has no copy of it, and cannot open it.
      { id: EDITOR_CHAT, preview: 'Implementing Milestone', at: '2026-12-16 05:05:12+00:00', folders: '["file:///m"]' },
    ]);
    ownCopy(CHAT);
    ownCopy(OLDER);
  });

  it('lists the CLI chats newest first, and finds one by id', async () => {
    expect((await antigravityChats(home)).map((chat) => chat.id)).toEqual([CHAT, OLDER]);
    expect(await antigravityChats(home, OLDER)).toEqual([{ id: OLDER, cwd: null, preview: 'Read notes.txt', at: '2026-12-15T14:08:46.000Z' }]);
    expect(await antigravityChats(home, EDITOR_CHAT)).toEqual([]);
    expect(await antigravityChats(join(root, 'none'))).toEqual([]);
  });

  it('leaves out a chat run in a temp folder, which still opens by its id', async () => {
    const folder = join(root, 'agy-cap.VrHG');
    await writeSummaries([{ id: SCRATCH_CHAT, preview: 'say hi', at: '2026-12-15 15:00:00+00:00', folders: JSON.stringify([pathToFileURL(folder).href]) }], false);
    ownCopy(SCRATCH_CHAT);
    expect((await antigravityChats(home, undefined, [root])).map((chat) => chat.id)).toEqual([CHAT, OLDER]);
    expect((await antigravityChats(home, undefined, [])).map((chat) => chat.id)).toEqual([SCRATCH_CHAT, CHAT, OLDER]);
    expect(await antigravityChats(home, SCRATCH_CHAT, [root])).toEqual([{ id: SCRATCH_CHAT, cwd: folder, preview: 'say hi', at: '2026-12-15T15:00:00.000Z' }]);
  });

  it('waits out a write Antigravity holds on the table, so the list never comes back empty', async () => {
    // agy, in its own process: it locks the table, writes for 300 ms, and lets go.
    const writer = spawn(
      process.execPath,
      [
        '-e',
        "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); db.exec('BEGIN EXCLUSIVE'); console.log('locked'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); db.exec('COMMIT'); db.close();",
        join(home, 'conversation_summaries.db'),
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] }
    );
    await new Promise<void>((resolve) => writer.stdout.once('data', () => resolve()));
    try {
      expect((await antigravityChats(home, undefined, [])).map((chat) => chat.id)).toEqual([CHAT, OLDER]);
    } finally {
      await new Promise((resolve) => writer.once('exit', resolve));
    }
  });

  it("carries each chat's last reply from agy's search table, as a Claude Code snapshot keeps its lastReply", async () => {
    const { DatabaseSync } = (await import('node:sqlite')) as unknown as { DatabaseSync: new (path: string) => SyncDb };
    const db = new DatabaseSync(join(home, 'conversation_summaries.db'));
    // agy 1.5.31's search table: chunk -1 is the chat's own line, the chunks of steps count from 0.
    db.exec(
      'CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED, chunk_last_step UNINDEXED, last_modified_time UNINDEXED, step_count UNINDEXED, last_step_created_at UNINDEXED, archived UNINDEXED, user_step_byte_offsets UNINDEXED, agent_step_byte_offsets UNINDEXED, title, workspace, project, user_body, agent_body)'
    );
    const insert = db.prepare('INSERT INTO conversations_fts (conversation_id, chunk_index, title, user_body, agent_body) VALUES (?, ?, ?, ?, ?)');
    insert.run(CHAT, -1, 'היי', '', '');
    insert.run(CHAT, 0, '', 'היי\n', 'היי! איך אפשר לעזור?\n');
    // A long chat: its newest chunk is the one read, and only its end, from a line's start.
    insert.run(OLDER, -1, 'Read notes.txt', '', '');
    insert.run(OLDER, 0, '', 'Read notes.txt\n', '\nlighthouse\n');
    insert.run(OLDER, 1, '', 'and now?\n', `\n${'x'.repeat(2000)}\nAppended done to notes.txt.\n`);
    db.close();
    const chats = await antigravityChats(home, undefined, []);
    expect(chats.map((chat) => [chat.id, chat.reply])).toEqual([
      [CHAT, 'היי! איך אפשר לעזור?'],
      [OLDER, 'Appended done to notes.txt.'],
    ]);
    const shop = gitRepo(join(root, 'shop'), 'https://github.com/acme/shop.git');
    const [first] = chats;
    expect(first).toBeDefined();
    if (first !== undefined) expect(threadFromAntigravity(first, shop).reply).toBe('היי! איך אפשר לעזור?');
    // A chat that has not answered yet has no reply.
    expect(threadFromAntigravity({ id: CHAT, cwd: null, preview: 'hi', at: '2026-12-15T14:26:28.205Z' }, null).reply).toBeNull();
  });

  it('lists the chats with no reply where agy keeps no search table', async () => {
    expect((await antigravityChats(home, undefined, [])).map((chat) => [chat.id, chat.reply])).toEqual([
      [CHAT, undefined],
      [OLDER, undefined],
    ]);
  });

  it("leaves out a chat's subagents and a chat with no message yet, as agy 1.5.31 writes them", async () => {
    const { DatabaseSync } = (await import('node:sqlite')) as unknown as { DatabaseSync: new (path: string) => SyncDb };
    const db = new DatabaseSync(join(home, 'conversation_summaries.db'));
    db.exec('ALTER TABLE conversation_summaries ADD COLUMN `parent_conversation_id` text NOT NULL DEFAULT ""');
    db.exec('ALTER TABLE conversation_summaries ADD COLUMN `nesting_depth` integer NOT NULL DEFAULT 0');
    const insert = db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, preview, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?, ?, ?)'
    );
    const folder = JSON.stringify([pathToFileURL(PROJECT).href]);
    // Two of the research subagents a chat started: no preview, newer than their chat.
    insert.run(SUB_A, '', '2026-12-16 16:26:40+00:00', folder, CHAT, 1);
    insert.run(SUB_B, '', '0001-01-01 00:00:00+00:00', folder, CHAT, 1);
    // `agy` opened and closed with no message: Go's zero time.
    insert.run(EMPTY_CHAT, '', '0001-01-01 00:00:00+00:00', folder, '', 0);
    db.close();
    for (const each of [SUB_A, SUB_B, EMPTY_CHAT]) ownCopy(each);
    expect((await antigravityChats(home)).map((chat) => chat.id)).toEqual([CHAT, OLDER]);
    // Asked for by id, a subagent is still found.
    expect((await antigravityChats(home, SUB_A)).map((chat) => chat.id)).toEqual([SUB_A]);
  });

  it('puts them in harbor threads only when asked to, and only those in a folder this machine follows', async () => {
    // This test's folders are in the temp folder, which the list otherwise leaves out.
    const options = { dir: join(root, 'handoffs'), recallLog: join(root, 'recall.jsonl'), claudeProjects: join(root, 'claude', 'projects'), tempRoots: [] };
    const shopFolder = join(root, 'shop');
    const shop = gitRepo(shopFolder, 'https://github.com/acme/shop.git');
    await writeSummaries(
      [
        { id: SHOP_CHAT, preview: 'Fix the cart', at: '2026-12-15 15:10:00+00:00', folders: JSON.stringify([pathToFileURL(shopFolder).href]) },
        { id: HOME_CHAT, preview: 'hello', at: '2026-12-15 15:20:00+00:00', folders: JSON.stringify([pathToFileURL(homedir()).href]) },
      ],
      false
    );
    ownCopy(SHOP_CHAT);
    ownCopy(HOME_CHAT);
    expect((await runThreads(options)).threads).toEqual([]);
    // CHAT ran in a folder no repo holds, OLDER names none, HOME_CHAT ran in the home folder.
    const { threads } = await runThreads({ ...options, antigravityHome: home, origins: [shop] });
    expect(threads.map((thread) => [thread.id, thread.vendor, thread.repo, thread.originUrl])).toEqual([[SHOP_CHAT, 'antigravity', 'shop', shop]]);
    // Not given, the synced allowlist is read, and its last good copy when it is damaged.
    const synced = join(root, 'harbor');
    mkdirSync(synced, { recursive: true });
    writeFileSync(join(synced, 'synced-origins.json'), JSON.stringify({ apiBase: 'http://localhost:3001/v1', origins: [shop] }));
    expect((await runThreads({ ...options, antigravityHome: home })).threads.map((thread) => thread.id)).toEqual([SHOP_CHAT]);
    writeFileSync(join(synced, 'synced-origins.json'), '');
    writeFileSync(join(synced, 'synced-origins.last-good.json'), JSON.stringify({ apiBase: 'http://localhost:3001/v1', origins: [shop] }));
    expect((await runThreads({ ...options, antigravityHome: home })).threads.map((thread) => thread.id)).toEqual([SHOP_CHAT]);
  });

  it('opens one with harbor thread, which says where it could not read it', async () => {
    const stores = { copilotSessions: join(root, 'copilot'), geminiTmp: join(root, 'gemini'), opencodeDb: join(root, 'opencode.db'), antigravityHome: home };
    const options = { dir: join(root, 'handoffs'), recallLog: join(root, 'recall.jsonl'), claudeProjects: join(root, 'claude', 'projects'), codexSessions: join(root, 'codex', 'sessions'), agentStores: stores, learnedGraceMs: 0 };
    // No `agy` here to replay it: the chat is found, and its read fails in words.
    vi.stubEnv('PATH', join(root, 'no-bin'));
    await expect(runThread(OLDER, options)).rejects.toThrow(
      `Thread ${OLDER}'s chat could not be read: Antigravity CLI (agy acp) did not replay it from ${home}`
    );
    // Without the folder, it is not looked for.
    await expect(runThread(OLDER, { ...options, agentStores: { ...stores, antigravityHome: undefined } })).rejects.toThrow(`No thread ${OLDER} on this machine`);
  });
});
