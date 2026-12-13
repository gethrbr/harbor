/**
 * `harbor thread` for GitHub Copilot CLI, Gemini CLI and OpenCode: the chat, the tokens,
 * the context, the sign-in and the images, read from each agent's own record. Every
 * fixture is shaped like the agent's real one (sources at each), written in scratch
 * folders: `_isolate-home.ts` moves HOME first, and each test points every agent's
 * folder at its own.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { geminiBilling } from '../agent-billing.js';
import { geminiContextWindow } from '../model-context.js';
import { runThread, runThreadImage } from '../commands/thread.js';
import {
  copilotQuotaLimits,
  copilotThread,
  findGeminiChat,
  geminiThread,
  personImages,
  readOpenCodeThread,
  splitAttachedImages,
  type AgentStores,
} from '../commands/thread-agents.js';
import { imageRef } from '../commands/thread-images.js';

let root: string;
let stores: AgentStores;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'harbor-thread-agents-'));
  stores = { copilotSessions: join(root, 'copilot', 'session-state'), geminiTmp: join(root, 'gemini', 'tmp'), opencodeDb: join(root, 'opencode.db') };
  vi.stubEnv('HARBOR_HOME', join(root, 'harbor'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'));
  vi.stubEnv('CODEX_HOME', join(root, 'codex'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const T = (minute: number): string => `2026-12-11T09:${String(minute).padStart(2, '0')}:00.000Z`;

/** A 1x1 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PNG_B64 = PNG.toString('base64');

const jsonl = (rows: readonly unknown[]): string[] => rows.map((row) => JSON.stringify(row));

// ─── GitHub Copilot CLI ─────────────────────────────────────────────────────
// Event lines as `<COPILOT_HOME>/session-state/<id>/events.jsonl` holds them: types and
// fields from @github/copilot-sdk `generated/session-events.d.ts` (1.0.107:
// `UserMessageData.attachments` with `assetId`, `BinaryAssetData`, `AssistantUsageData` under
// `session.usage_record`), numbers and `quotaSnapshots` as a Copilot CLI 1.0.9x file holds them.

const event = (type: string, minute: number, data: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type,
  id: `${type}-${minute}-${Math.random()}`,
  parentId: null,
  timestamp: T(minute),
  data,
  ...extra,
});

const usageRecord = (minute: number, usage: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  event('session.usage_record', minute, {
    usage: {
      model: 'gpt-6-luna',
      provider: { id: 'copilot', kind: 'copilot', label: 'GitHub Copilot' },
      cost: 1,
      isByok: false,
      maxPromptTokens: 272000,
      accounting: { sourceSessionId: 'cp1', sequence: minute, usageId: `u${minute}` },
      ...usage,
    },
  }, extra);

const QUOTAS = {
  chat: { isUnlimitedEntitlement: false, entitlementRequests: 200, usedRequests: 3, remainingPercentage: 98.5, resetDate: '2026-11-01T00:00:00Z' },
  completions: { isUnlimitedEntitlement: false, entitlementRequests: 2000, usedRequests: 0, remainingPercentage: 100, resetDate: '2026-11-01T00:00:00Z' },
  premium_interactions: { isUnlimitedEntitlement: false, entitlementRequests: 0, usedRequests: 0, remainingPercentage: 0, resetDate: '2026-11-01T00:00:00Z' },
};

const COPILOT = jsonl([
  event('session.start', 0, { sessionId: 'cp1' }),
  event('session.binary_asset', 0, { assetId: 'sha256:abc', byteLength: PNG.length, data: PNG_B64, mimeType: 'image/png', type: 'image' }),
  event('user.message', 0, {
    content: 'why does the cart look wrong?',
    attachments: [{ type: 'file', path: '/tmp/harbor-images/x/shot.png', displayName: 'shot.png', assetId: 'sha256:abc', mimeType: 'image/png' }],
  }),
  usageRecord(1, { inputTokens: 21797, outputTokens: 213, cacheReadTokens: 0, cacheWriteTokens: 21794 }),
  event('model.model_call_success', 1, { quotaSnapshots: QUOTAS }),
  event('assistant.message', 1, { messageId: 'm1', content: 'The total skips tax.', model: 'gpt-6-luna', outputTokens: 213 }),
  // A subagent's reply and call: its words stay out of the chat, its tokens count.
  event('assistant.message', 1, { messageId: 'm2', content: 'subagent notes' }, { agentId: 'sub-1' }),
  usageRecord(1, { inputTokens: 1000, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, accounting: { sourceSessionId: 'sub-1', sequence: 1, usageId: 'sub-u1' } }, { agentId: 'sub-1' }),
  // A skill's hidden prompt is not the person's.
  event('user.message', 2, { content: 'skill text', source: 'skill-pdf' }),
  event('session.shutdown', 3, { shutdownType: 'routine', modelMetrics: {} }),
  event('user.message', 4, { content: 'and now?' }),
  usageRecord(5, { inputTokens: 22133, outputTokens: 162, cacheReadTokens: 21794, cacheWriteTokens: 336 }),
  // The same receipt again, as a replay checkpoint and as a repeat: counted once.
  usageRecord(5, { inputTokens: 22133, outputTokens: 162, cacheReadTokens: 21794, cacheWriteTokens: 336 }, { checkpoint: true }),
  usageRecord(5, { inputTokens: 22133, outputTokens: 162, cacheReadTokens: 21794, cacheWriteTokens: 336 }),
  event('assistant.message', 5, { messageId: 'm3', content: 'Fixed.' }),
  // Ephemeral events never reach the file; one that did would be ignored.
  event('assistant.usage', 5, { model: 'gpt-6-luna', inputTokens: 999999 }, { ephemeral: true }),
]);

describe('Copilot', () => {
  it('reads the chat, images from the binary asset, and every model call once', async () => {
    const thread = await copilotThread(COPILOT);
    expect(thread.entries.map((entry) => [entry.role, entry.text])).toEqual([
      ['user', 'why does the cart look wrong?'],
      ['agent', 'The total skips tax.'],
      ['user', 'and now?'],
      ['agent', 'Fixed.'],
    ]);
    expect(personImages(thread)).toEqual([{ kind: 'data', mediaType: 'image/png', base64: PNG_B64 }]);
    const usage = thread.usage!;
    // inputTokens holds the cache reads and writes: 3 + 1000 + 3 of fresh input.
    expect(usage.input).toBe(3 + 1000 + 3);
    expect(usage.cacheRead).toBe(21794);
    expect(usage.cacheWrite).toBe(21794 + 336);
    expect(usage.output).toBe(213 + 10 + 162);
    expect(usage.models).toEqual(['gpt-6-luna']);
    expect(usage.turns.map((turn) => turn.at)).toEqual([T(0), T(4)]);
    expect(usage.context).toEqual({ used: 22133, window: 272000, model: 'gpt-6-luna' });
    expect(usage.billing).toBe('subscription');
    // Only quotas with an allowance: chat (completions are the editor's, premium has none).
    expect(usage.limits).toEqual([{ label: 'Monthly chat requests', usedPercent: 1.5, windowMinutes: null, resetsAt: '2026-11-01T00:00:00.000Z' }]);
  });

  it('calls a chat on the person own key api, and a mix unknown', async () => {
    const byok = await copilotThread(jsonl([event('user.message', 0, { content: 'hi' }), usageRecord(1, { inputTokens: 10, outputTokens: 1, isByok: true })]));
    expect(byok.usage?.billing).toBe('api');
    const mixed = await copilotThread(
      jsonl([event('user.message', 0, { content: 'hi' }), usageRecord(1, { inputTokens: 10, isByok: true }), usageRecord(2, { inputTokens: 10, isByok: false })])
    );
    expect(mixed.usage?.billing).toBeNull();
  });

  it('keeps an older file attachment by its path, and has no usage without a usage record', async () => {
    const thread = await copilotThread(
      jsonl([event('user.message', 0, { content: 'look', attachments: [{ type: 'file', path: '/tmp/a.png', displayName: 'a.png' }, { type: 'file', path: '/tmp/notes.md' }] })])
    );
    expect(personImages(thread)).toEqual([{ kind: 'path', path: '/tmp/a.png' }]);
    expect(thread.usage).toBeNull();
  });

  it('reads no quota that is unlimited or has no allowance', () => {
    expect(copilotQuotaLimits({ chat: { isUnlimitedEntitlement: true, entitlementRequests: -1, remainingPercentage: 100 } })).toEqual([]);
    expect(copilotQuotaLimits('nope')).toEqual([]);
  });

  it('runThread finds the session by id with no snapshot, and serves its image', async () => {
    const dir = join(stores.copilotSessions, 'cp1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'events.jsonl'), `${COPILOT.join('\n')}\n`);
    const options = { dir: join(root, 'handoff'), agentStores: stores, learnings: async () => null, guardStops: [], recallLog: join(root, 'none.log') };
    const { thread } = await runThread('cp1', options);
    expect(thread.vendor).toBe('copilot');
    expect(thread.source).toBe('transcript');
    expect(thread.messages[0]?.images?.[0]).toMatchObject({ mediaType: 'image/png', width: 1, height: 1 });
    expect(thread.usage?.billing).toBe('subscription');
    const ref = thread.messages[0]!.images![0]!.ref;
    const { image } = await runThreadImage('cp1', ref, options);
    expect(image.data).toBe(PNG_B64);
    await expect(runThreadImage('cp1', 'f'.repeat(32), options)).rejects.toThrow(/No image/);
  });
});

// ─── Gemini CLI ─────────────────────────────────────────────────────────────
// A chat file as `ChatRecordingService` writes it (bundle of @google/gemini-cli 0.72.1):
// the first line the session's metadata, then each message whole under its `id`
// (rewritten whole as it grows), `$set` for metadata. `tokens` as `recordMessageTokens`
// maps usageMetadata; a `read_file` result as `convertToFunctionResponse` builds it.

const SESSION = 'a1b2c3d4-0000-4000-8000-000000000001';

const geminiLines = (imagePath: string): string[] =>
  jsonl([
    { sessionId: SESSION, projectHash: 'hash', startTime: T(0), lastUpdated: T(0), kind: 'main' },
    { id: 'u1', timestamp: T(0), type: 'user', content: [{ text: `what is in this?\n\nImage attached at ${imagePath}` }] },
    { id: 'g1', timestamp: T(1), type: 'gemini', content: '', model: 'gemini-3-pro-preview' },
    {
      id: 'g1',
      timestamp: T(1),
      type: 'gemini',
      content: '',
      model: 'gemini-3-pro-preview',
      tokens: { input: 12000, output: 40, cached: 8000, thoughts: 100, tool: 0, total: 12140 },
      toolCalls: [
        {
          id: 'c1',
          name: 'read_file',
          args: { file_path: imagePath },
          status: 'success',
          result: [{ functionResponse: { id: 'c1', name: 'read_file', response: { output: 'Binary content provided (1 item(s)).' }, parts: [{ inlineData: { mimeType: 'image/png', data: PNG_B64 } }] } }],
        },
      ],
    },
    // A tool's answer is filed as a user message with no text: not the person's.
    { id: 'u2', timestamp: T(1), type: 'user', content: [{ functionResponse: { id: 'c1', name: 'read_file', response: { output: 'x' } } }] },
    { id: 'g2', timestamp: T(2), type: 'gemini', content: 'A red pixel.', model: 'gemini-3-pro-preview', tokens: { input: 12500, output: 5, cached: 12000, thoughts: 0, tool: 0, total: 12505 } },
    { $set: { lastUpdated: T(2) } },
  ]);

describe('Gemini CLI', () => {
  it('reads the chat, the image from its own read_file, tokens and context', async () => {
    const path = join(root, 'chat.jsonl');
    writeFileSync(path, `${geminiLines('/tmp/harbor-images/m/shot.png').join('\n')}\n`);
    const thread = await geminiThread(path);
    expect(thread.entries.map((entry) => [entry.role, entry.text])).toEqual([
      ['user', 'what is in this?'],
      ['agent', 'A red pixel.'],
    ]);
    expect(personImages(thread)).toEqual([{ kind: 'data', mediaType: 'image/png', base64: PNG_B64 }]);
    const usage = thread.usage!;
    expect(usage.input).toBe(4000 + 500);
    expect(usage.cacheRead).toBe(8000 + 12000);
    expect(usage.output).toBe(140 + 5);
    expect(usage.context).toEqual({ used: 12500, window: 1_048_576, model: 'gemini-3-pro-preview' });
    expect(usage.billing).toBeNull();
    expect(usage.limits).toBeNull();
  });

  it('finds a chat by the first 8 characters of its id, checking the whole id', async () => {
    const chats = join(stores.geminiTmp, 'my-repo', 'chats');
    mkdirSync(chats, { recursive: true });
    writeFileSync(join(chats, 'session-2026-12-11T09-00-a1b2c3d4.jsonl'), `${geminiLines('/x.png').join('\n')}\n`);
    writeFileSync(join(chats, 'session-2026-12-11T10-00-a1b2c3d4.jsonl'), `${JSON.stringify({ sessionId: 'a1b2c3d4-other', projectHash: 'h' })}\n`);
    expect(await findGeminiChat(stores.geminiTmp, SESSION, null)).toBe(join(chats, 'session-2026-12-11T09-00-a1b2c3d4.jsonl'));
    expect(await findGeminiChat(stores.geminiTmp, 'ffffffff-0000', null)).toBeNull();
  });

  it('runThread reads a Gemini snapshot thread from its chat file, signed in with Google', async () => {
    const chats = join(stores.geminiTmp, 'my-repo', 'chats');
    mkdirSync(chats, { recursive: true });
    writeFileSync(join(chats, 'session-2026-12-11T09-00-a1b2c3d4.jsonl'), `${geminiLines('/gone/shot.png').join('\n')}\n`);
    const settings = join(root, 'gemini', 'settings.json');
    writeFileSync(settings, JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }));
    const handoff = join(root, 'handoff');
    mkdirSync(handoff, { recursive: true });
    writeFileSync(join(handoff, `snap-1-${SESSION}.json`), JSON.stringify({ sessionId: SESSION, vendor: 'gemini', at: T(3), prompts: [{ text: 'what is in this?', at: T(0) }], reply: null }));
    const { thread } = await runThread(SESSION, {
      dir: handoff,
      agentStores: stores,
      billingFiles: { claudeConfig: join(root, 'none'), codexAuth: join(root, 'none'), geminiSettings: settings },
      env: {},
      learnings: async () => null,
      guardStops: [],
      recallLog: join(root, 'none.log'),
    });
    expect(thread.vendor).toBe('gemini');
    expect(thread.source).toBe('transcript');
    expect(thread.usage?.billing).toBe('subscription');
    expect(thread.usage?.context?.window).toBe(1_048_576);
  });

  it('knows Gemini CLI own windows', () => {
    expect(geminiContextWindow('gemini-2.5-pro')).toBe(1_048_576);
    expect(geminiContextWindow('gemma-4-31b-it')).toBe(256_000);
    expect(geminiContextWindow(null)).toBeNull();
  });

  it('tells the sign-in from the settings, else the environment', async () => {
    const settings = join(root, 'settings.json');
    writeFileSync(settings, JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } } }));
    expect(await geminiBilling(settings, {})).toBe('api');
    const none = join(root, 'missing.json');
    expect(await geminiBilling(none, { GEMINI_API_KEY: 'k' })).toBe('api');
    expect(await geminiBilling(none, { GOOGLE_GENAI_USE_GCA: 'true' })).toBe('subscription');
    expect(await geminiBilling(none, {})).toBeNull();
    writeFileSync(settings, JSON.stringify({ security: { auth: { selectedType: 'compute-default-credentials' } } }));
    expect(await geminiBilling(settings, {})).toBeNull();
  });
});

// ─── OpenCode ───────────────────────────────────────────────────────────────
// Tables as `packages/core/src/session/sql.ts` (v2.5.1) defines them; an assistant's
// `data.model` ({id, providerID}) and `tokens` ({input (not cached), output, reasoning,
// cache {read, write}}) as `packages/core/src/session/usage.ts` records them.

interface SyncDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
}

async function openDb(path: string): Promise<SyncDb> {
  const { DatabaseSync } = (await import('node:sqlite')) as unknown as { DatabaseSync: new (path: string) => SyncDb };
  return new DatabaseSync(path);
}

// OpenCode keeps its chats in SQLite, built here with `node:sqlite`, which Node has only
// from 22.13 (CI runs 22.12): without it, `harbor thread` reads nothing from OpenCode,
// as `opencode-sessions.test.ts` covers, and these fixtures cannot be made.
const hasSqlite = await import('node:sqlite').then(
  () => true,
  () => false
);

describe.skipIf(!hasSqlite)('OpenCode', () => {
  it('reads a 2.x session: words, images named by path, tokens and context', async () => {
    const db = await openDb(stores.opencodeDb);
    db.exec(`CREATE TABLE session_v2 (id text PRIMARY KEY, directory text, time_updated integer);
      CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer, data text NOT NULL);
      CREATE TABLE session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL, call_id text, data text NOT NULL);`);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?)').run('ses_1', '/repo', Date.parse(T(3)));
    const insert = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)');
    insert.run('m1', 'ses_1', 'user', 1, Date.parse(T(0)), null, JSON.stringify({ time: { created: Date.parse(T(0)) }, text: 'look\n\nImage attached at /tmp/harbor-images/q/a.png' }));
    const assistant = (tokens: Record<string, unknown>, content: unknown[]): string =>
      JSON.stringify({ time: { created: Date.parse(T(1)) }, agent: 'build', model: { id: 'claude-sonnet-4-6', providerID: 'anthropic' }, content, tokens, cost: 0.01 });
    insert.run('m2', 'ses_1', 'assistant', 2, Date.parse(T(1)), null, assistant({ input: 10, output: 20, reasoning: 5, cache: { read: 100, write: 50 } }, []));
    db.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?)').run('m2', 'ses_1', 0, 'text', null, JSON.stringify({ type: 'text', id: 'p1', text: 'It is a chart.' }));
    insert.run('m3', 'ses_1', 'assistant', 3, Date.parse(T(2)), null, assistant({ input: 3, output: 4, reasoning: 0, cache: { read: 160, write: 0 } }, [{ type: 'text', id: 'p2', text: 'Done.' }]));
    db.close();
    const thread = (await readOpenCodeThread(stores.opencodeDb, 'ses_1'))!;
    expect(thread.entries.map((entry) => [entry.role, entry.text])).toEqual([
      ['user', 'look'],
      ['agent', 'It is a chart.'],
      ['agent', 'Done.'],
    ]);
    expect(personImages(thread)).toEqual([{ kind: 'path', path: '/tmp/harbor-images/q/a.png' }]);
    const usage = thread.usage!;
    expect([usage.input, usage.output, usage.cacheRead, usage.cacheWrite]).toEqual([13, 29, 260, 50]);
    expect(usage.context).toEqual({ used: 163, window: null, model: 'claude-sonnet-4-6' });
    expect(await readOpenCodeThread(stores.opencodeDb, 'ses_missing')).toBeNull();
  });

  it('reads a 1.x session', async () => {
    const db = await openDb(stores.opencodeDb);
    db.exec(`CREATE TABLE session (id text PRIMARY KEY, directory text NOT NULL, time_updated integer NOT NULL);
      CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, data text NOT NULL);
      CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, data text NOT NULL);`);
    db.prepare('INSERT INTO session VALUES (?, ?, ?)').run('s1', '/repo', 1);
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('a', 's1', Date.parse(T(0)), JSON.stringify({ role: 'user' }));
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('b', 's1', Date.parse(T(1)), JSON.stringify({ role: 'assistant', modelID: 'gpt-5.4', providerID: 'openai', tokens: { input: 7, output: 2, reasoning: 1, cache: { read: 0, write: 0 } } }));
    db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('pa', 'a', 's1', JSON.stringify({ type: 'text', text: 'hello' }));
    db.prepare('INSERT INTO part VALUES (?, ?, ?, ?)').run('pb', 'b', 's1', JSON.stringify({ type: 'text', text: 'hi there' }));
    db.close();
    const thread = (await readOpenCodeThread(stores.opencodeDb, 's1'))!;
    expect(thread.entries.map((entry) => entry.text)).toEqual(['hello', 'hi there']);
    expect(thread.usage?.models).toEqual(['gpt-5.4']);
    expect(thread.usage?.output).toBe(3);
  });
});

// ─── The desktop app's image lines ──────────────────────────────────────────

describe('splitAttachedImages', () => {
  it('takes the trailing lines off the words, in order', () => {
    expect(splitAttachedImages('look\n\nImage attached at /t/a.png\nImage attached at /t/b.jpg')).toEqual({ text: 'look', paths: ['/t/a.png', '/t/b.jpg'] });
  });

  it('leaves a message without them, or with one mid-message, as it is', () => {
    expect(splitAttachedImages('plain')).toEqual({ text: 'plain', paths: [] });
    expect(splitAttachedImages('Image attached at /t/a.png\nthen more')).toEqual({ text: 'Image attached at /t/a.png\nthen more', paths: [] });
  });

  it('runThread shows a snapshot prompt image line as an image (Cursor)', async () => {
    const handoff = join(root, 'handoff');
    mkdirSync(handoff, { recursive: true });
    const shot = join(root, 'shot.png');
    writeFileSync(shot, PNG);
    writeFileSync(
      join(handoff, 'snap-1-cu1.json'),
      JSON.stringify({ sessionId: 'cu1', vendor: 'cursor', at: T(3), prompts: [{ text: `fix this\n\nImage attached at ${shot}`, at: T(0) }], lastReply: 'Done.' })
    );
    const options = { dir: handoff, agentStores: stores, learnings: async () => null, guardStops: [], recallLog: join(root, 'none.log') };
    const { thread } = await runThread('cu1', options);
    expect(thread.source).toBe('snapshot');
    expect(thread.usage).toBeNull();
    expect(thread.messages[0]?.text).toBe('fix this');
    expect(thread.messages[0]?.images?.[0]?.ref).toBe(imageRef({ kind: 'path', path: shot }));
    const { image } = await runThreadImage('cu1', thread.messages[0]!.images![0]!.ref, options);
    expect(image.data).toBe(PNG_B64);
  });
});
