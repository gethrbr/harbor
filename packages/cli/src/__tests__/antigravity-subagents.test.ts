/**
 * An Antigravity chat's subagents for the Threads page, read from agy's `brain/` folder.
 * Every fixture is shaped like the files agy 1.5.31 wrote for a real four-subagent audit
 * (2026-12-15), written in a scratch folder: no test reads the real `~/.gemini`.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { antigravitySubagents, stepsOf, turnBefore } from '../antigravity-subagents.js';
import { runThread } from '../commands/thread.js';

const CHAT = 'e6b51c20-44f1-49a4-b233-c85b152fdbe5';
const DONE = '2d13020d-3b94-4ec3-8e99-88876d7813d6';
const WORKING = '00d7caa6-88ab-421a-9acb-adf2ff6a44d2';
const QUIET = 'a35fa1ff-bec3-4ed0-9fc0-e8a631296c2b';
const NOW = Date.parse('2026-12-15T16:30:00Z');

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'harbor-agy-subagents-'));
  home = join(root, 'antigravity-cli');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, body: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body));
}

const generated = (id: string, ...rest: string[]): string => join(home, 'brain', id, '.system_generated', ...rest);

function descriptor(id: string, role: string): void {
  write(generated(CHAT, 'subagents', `${id}.json`), {
    conversationId: id,
    subagentDescriptor: { typeName: 'research', role },
    state: 'SUBAGENT_STATE_ALIVE',
    spawnStepIndex: 20,
    workspaceUris: ['file:///work/shop'],
  });
}

function message(folder: string, name: string, sender: string, timestamp: string, content: string): void {
  write(generated(folder, 'messages', `${name}.json`), { id: name, recipient: folder, sender, priority: 'MESSAGE_PRIORITY_HIGH', timestamp, content });
}

/** A transcript line as agy writes it: each tool arg JSON-encoded. */
function call(step: number, at: string, calls: [string, Record<string, string>][]): string {
  const toolCalls = calls.map(([name, args]) => ({
    name,
    args: Object.fromEntries(Object.entries(args).map(([key, value]) => [key, JSON.stringify(value)])),
  }));
  return JSON.stringify({ step_index: step, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at, tool_calls: toolCalls });
}

function transcriptOf(id: string, lines: string[], movedAt: number): void {
  const path = generated(id, 'logs', 'transcript.jsonl');
  write(path, `${lines.join('\n')}\n`);
  utimesSync(path, movedAt / 1000, movedAt / 1000);
}

/** The audit: one subagent answered, one still works, one went quiet with no answer. */
function writeAudit(): void {
  transcriptOf(
    CHAT,
    [
      JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-15T16:23:36Z' }),
      call(15, '2026-12-15T16:24:02Z', [['invoke_subagent', { Prompt: 'Audit the SEO', Role: 'SEO Mechanisms Auditor', TypeName: 'research' }]]),
    ],
    NOW
  );
  descriptor(DONE, 'Execution and Lynx Auditor');
  descriptor(WORKING, 'SEO Mechanisms Auditor');
  descriptor(QUIET, 'AEO/GEO Measurement Auditor');
  message(DONE, 'm1', CHAT, '2026-12-15T16:24:21Z', 'Audit the execution and Lynx mechanisms in `/work/shop`.\nSpecifically inspect:\n- src/brief/');
  message(WORKING, 'm2', CHAT, '2026-12-15T16:24:22Z', 'Audit the SEO mechanisms.');
  message(QUIET, 'm3', CHAT, '2026-12-15T16:24:23Z', 'Audit the AEO/GEO measurement.');
  message(CHAT, 'a1', DONE, '2026-12-15T16:26:36Z', '# Technical Audit\n\nThe fixes are generic.');
  message(CHAT, 'n1', 'system', '2026-12-15T16:30:08Z', '[Notice] All your subagents and background tasks have been stopped.');
  transcriptOf(
    DONE,
    [
      call(1, '2026-12-15T16:24:21Z', [
        ['read_file', { Path: '/work/shop/src/brief/run.ts' }],
        ['update_steps', { steps: '[]' }],
      ]),
      call(30, '2026-12-15T16:25:00Z', [['run_command', { CommandLine: 'grep -rn "fix" src' }]]),
    ],
    NOW - 60_000
  );
  transcriptOf(WORKING, [call(1, '2026-12-15T16:24:22Z', [['grep_search', { Query: 'canonical' }]])], NOW - 30_000);
  transcriptOf(QUIET, [call(1, '2026-12-15T16:24:23Z', [['read_file', { Path: '/work/shop/a.ts' }]])], NOW - 20 * 60_000);
}

describe("an Antigravity chat's subagents", () => {
  it('reads each one: its role, its brief, its steps, and its answer once it reached the chat', async () => {
    writeAudit();
    const agents = await antigravitySubagents(home, CHAT, NOW);
    expect(agents.map((agent) => [agent.id, agent.name, agent.type, agent.status])).toEqual([
      [DONE, 'Execution and Lynx Auditor', 'research', 'done'],
      [WORKING, 'SEO Mechanisms Auditor', 'research', 'running'],
      [QUIET, 'AEO/GEO Measurement Auditor', 'research', 'stopped'],
    ]);
    const [done, working] = agents;
    expect(done).toMatchObject({
      description: 'Audit the execution and Lynx mechanisms in `/work/shop`.',
      startedAt: '2026-12-15T16:24:21.000Z',
      endedAt: '2026-12-15T16:26:36.000Z',
      durationMs: 135_000,
      steps: 2,
      lastStep: { name: 'Shell', detail: 'grep -rn "fix" src' },
      answer: '# Technical Audit\n\nThe fixes are generic.',
      turn: 0,
    });
    expect(done?.recentSteps).toEqual([
      { name: 'Read', detail: '/work/shop/src/brief/run.ts' },
      { name: 'Shell', detail: 'grep -rn "fix" src' },
    ]);
    expect(working).toMatchObject({ answer: null, endedAt: null, durationMs: null, lastStep: { name: 'Grep', detail: 'canonical' } });
  });

  it('says none for a chat that started none, a folder it does not know, or an id that is not one', async () => {
    expect(await antigravitySubagents(home, CHAT, NOW)).toEqual([]);
    write(generated(CHAT, 'subagents', 'broken.json'), '{not json');
    expect(await antigravitySubagents(home, CHAT, NOW)).toEqual([]);
    expect(await antigravitySubagents(home, '../etc', NOW)).toEqual([]);
  });

  it("reads a transcript's tool calls, and which of the person's messages a step came after", () => {
    expect(stepsOf([JSON.parse(call(1, 'x', [['invoke_subagent', { Role: 'Auditor', Prompt: 'Go' }], ['some_new_tool', {}]])) as Record<string, unknown>])).toEqual([
      { name: 'Agent', detail: 'Auditor' },
      { name: 'some_new_tool', detail: '' },
    ]);
    const lines = [
      { step_index: 0, type: 'USER_INPUT' },
      { step_index: 9, type: 'USER_INPUT' },
    ];
    expect(turnBefore(lines, 5)).toBe(0);
    expect(turnBefore(lines, 20)).toBe(1);
    expect(turnBefore(lines, 0)).toBeNull();
    expect(turnBefore(lines, undefined)).toBeNull();
  });
});

const hasSqlite = await import('node:sqlite').then(
  () => true,
  () => false
);

/** `agy acp` that replays one chat: the person's message, then the agent's answer. */
const FAKE_AGY = `#!/usr/bin/env node
let pending = '';
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  const rows = pending.split('\\n');
  pending = rows.pop();
  for (const row of rows) {
    const message = JSON.parse(row);
    if (message.method === 'initialize') say({ id: message.id, result: { protocolVersion: 1 } });
    if (message.method === 'session/load') {
      const sessionId = message.params.sessionId;
      say({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'audit the site' } } } });
      say({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started four audits.' }, messageId: 's1' } } });
      say({ id: message.id, result: null });
    }
  }
});
`;

describe.skipIf(!hasSqlite)('harbor thread on an Antigravity chat', () => {
  it("shows its subagents under the person's message that started them", async () => {
    writeAudit();
    mkdirSync(join(home, 'conversations'), { recursive: true });
    writeFileSync(join(home, 'conversations', `${CHAT}.db`), '');
    const { DatabaseSync } = (await import('node:sqlite')) as unknown as {
      DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void };
    };
    const db = new DatabaseSync(join(home, 'conversation_summaries.db'));
    db.exec(
      'CREATE TABLE `conversation_summaries` (`conversation_id` text,`preview` text NOT NULL DEFAULT "",`last_modified_time` datetime NOT NULL,`workspace_uris` text NOT NULL,PRIMARY KEY (`conversation_id`));'
    );
    db.exec(`INSERT INTO conversation_summaries VALUES ('${CHAT}', 'audit the site', '2026-12-15 16:26:40+00:00', '[]')`);
    db.close();
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'agy'), FAKE_AGY);
    chmodSync(join(bin, 'agy'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
    vi.stubEnv('HARBOR_HOME', join(root, 'harbor'));
    const stores = { copilotSessions: join(root, 'cp'), geminiTmp: join(root, 'gemini'), opencodeDb: join(root, 'opencode.db'), antigravityHome: home };
    const { thread } = await runThread(CHAT, {
      dir: join(root, 'handoffs'),
      recallLog: join(root, 'recall.jsonl'),
      claudeProjects: join(root, 'claude', 'projects'),
      codexSessions: join(root, 'codex', 'sessions'),
      agentStores: stores,
      learnedGraceMs: 0,
      now: () => NOW,
    });
    expect(thread.messages.map((each) => each.text)).toEqual(['audit the site', 'Started four audits.']);
    expect(thread.subagents?.map((agent) => [agent.name, agent.status, agent.messageIndex])).toEqual([
      ['Execution and Lynx Auditor', 'done', 0],
      ['SEO Mechanisms Auditor', 'running', 0],
      ['AEO/GEO Measurement Auditor', 'stopped', 0],
    ]);
  });
});
