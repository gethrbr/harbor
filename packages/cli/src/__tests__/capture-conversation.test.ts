import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CONVERSATION_PROMPTS,
  isHostCommand,
  isHostLine,
  isHostNotice,
  recordLandedAfterWork,
  sessionDidRepoWork,
  sessionHeldConversation,
  // @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
  // point is to exercise the FILE the agent actually executes.
} from '../../hooks/_shared.mjs';

const heldConversation = sessionHeldConversation as (path: string, sinceMs?: number) => boolean;
const landedAfterWork = recordLandedAfterWork as (
  path: string,
  root: string,
  cwd: string,
  sinceMs?: number,
  options?: { prompts?: boolean }
) => boolean;
const didRepoWork = sessionDidRepoWork as (path: string, root: string, cwd: string, sinceMs?: number) => boolean;
const hostNotice = isHostNotice as (text: unknown) => boolean;
const hostCommand = isHostCommand as (text: unknown) => boolean;
const hostLine = isHostLine as (said: string) => boolean;

const HOOK_PATH = fileURLToPath(new URL('../../hooks/session-capture.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/repo';
const TOOL = 'mcp__harbor__harbor_record_learning';
const NOW = Date.parse('2026-10-17T13:00:00.000Z');
const at = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString();

/** A typed prompt, in the shape Claude Code writes today. */
const typed = (text: string, stamp = at(0)): object => ({
  type: 'user',
  timestamp: stamp,
  promptSource: 'typed',
  origin: { kind: 'human' },
  message: { role: 'user', content: text },
});

/** A background task finishing, delivered between turns. */
const taskNotice = (stamp = at(0)): object => ({
  type: 'user',
  timestamp: stamp,
  promptSource: 'system',
  origin: { kind: 'task-notification' },
  message: {
    role: 'user',
    content: '<task-notification>\n<task-id>b8vqsvlhh</task-id>\n<status>completed</status>\n</task-notification>',
  },
});

/** A subagent's report, in both shapes on disk: flagged, and the older flagless one. */
const peerFlagged = (stamp = at(0)): object => ({
  type: 'user',
  timestamp: stamp,
  isMeta: true,
  promptSource: 'system',
  origin: { kind: 'peer' },
  message: { role: 'user', content: 'Another Claude session sent a message:\n<agent-message from="a948">\nThe file is written.\n</agent-message>' },
});
const peerBare = (stamp = at(0)): object => ({
  type: 'user',
  timestamp: stamp,
  message: { role: 'user', content: 'Another Claude session sent a message:\n<agent-message from="a948">\nThe file is written.\n</agent-message>' },
});

const plain = (text: string, stamp = at(0)): object => ({
  type: 'user',
  timestamp: stamp,
  message: { role: 'user', content: text },
});

const assistant = (blocks: object[], stamp = at(0)): object => ({
  type: 'assistant',
  timestamp: stamp,
  message: { role: 'assistant', content: blocks },
});
const bash = (command: string): object => ({ type: 'tool_use', id: `b-${command.length}`, name: 'Bash', input: { command } });
const recordCall = (id: string, stamp = at(0)): object =>
  assistant([{ type: 'tool_use', id, name: TOOL, input: { content: 'x' } }], stamp);
const recordResult = (id: string, stamp = at(0)): object => ({
  type: 'user',
  timestamp: stamp,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'Recorded lrn_1' }] },
});

const HOST_RECORDS = (): object[] => [
  taskNotice(),
  peerFlagged(),
  peerBare(),
  plain('[Request interrupted by user]'),
  plain('<command-name>/compact</command-name>\n<command-message>compact</command-message>'),
  plain('<local-command-stdout>Compacted</local-command-stdout>'),
  plain('/compact'),
  { type: 'user', timestamp: at(0), isMeta: true, message: { role: 'user', content: '<local-command-caveat>Caveat</local-command-caveat>' } },
  { type: 'user', timestamp: at(0), isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation.' } },
  { type: 'user', timestamp: at(0), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } },
  plain('Stop hook feedback:\nHarbor capture pass: call harbor_record_learning for anything DURABLE.'),
];

const PROMPTS = [
  'so far the dm messages i sent get few replies',
  'what to send',
  'its 45 not 43 and where to put it',
  'and who said they post something',
  'no "brain"?',
  'where is the link comes? im not attaching it its for linkedin',
];

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'capture-conversation-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function transcriptOf(records: readonly object[]): string {
  const path = join(dir, `t-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  return path;
}

describe('sessionHeldConversation: what counts as the person talking', () => {
  it('is five messages, and the limit is the constant', () => {
    expect(CONVERSATION_PROMPTS).toBe(5);
    expect(heldConversation(transcriptOf(PROMPTS.slice(0, 5).map((p) => typed(p))))).toBe(true);
  });

  it('is not four', () => {
    expect(heldConversation(transcriptOf(PROMPTS.slice(0, 4).map((p) => typed(p))))).toBe(false);
  });

  it('counts nothing the host wrote: four messages and every host record is still four', () => {
    const records = [...PROMPTS.slice(0, 4).map((p) => typed(p)), ...HOST_RECORDS()];
    expect(heldConversation(transcriptOf(records))).toBe(false);
  });

  it('counts a host record as nothing on its own, too', () => {
    // The positive control for the line above: the same host records five times
    // over, with no person in the transcript at all.
    const records = [...HOST_RECORDS(), ...HOST_RECORDS(), ...HOST_RECORDS(), ...HOST_RECORDS(), ...HOST_RECORDS()];
    expect(heldConversation(transcriptOf(records))).toBe(false);
  });

  it('counts one prompt the host wrote twice back to back once', () => {
    const records = [typed('a'), typed('b'), typed('c'), typed('d'), typed('d')];
    expect(heldConversation(transcriptOf(records))).toBe(false);
  });

  it('counts a message sent while the agent worked (a folded queued_command), once', () => {
    const folded = (text: string, attachment: Record<string, unknown> = {}): object => ({
      type: 'attachment',
      timestamp: at(0),
      attachment: { type: 'queued_command', prompt: text, source_uuid: 's1', ...attachment },
    });
    expect(heldConversation(transcriptOf([...PROMPTS.slice(0, 4).map((p) => typed(p)), folded('and use the grid')]))).toBe(true);
    // The same words folded in and then written as a line of their own count once.
    expect(heldConversation(transcriptOf([...PROMPTS.slice(0, 3).map((p) => typed(p)), folded('use the grid'), typed('use the grid')]))).toBe(false);
    // Queued by Claude Code itself, not typed.
    const queued = [folded('x', { origin: { kind: 'task-notification' } }), folded('y', { isMeta: true }), folded('z', { commandMode: 'task-notification' })];
    expect(heldConversation(transcriptOf([...PROMPTS.slice(0, 4).map((p) => typed(p)), ...queued]))).toBe(false);
  });

  it('counts a prompt with no provenance fields', () => {
    expect(heldConversation(transcriptOf(PROMPTS.slice(0, 5).map((p) => plain(p))))).toBe(true);
  });

  it('counts a pasted image before the text, which opens with a bracket', () => {
    const records = [plain('[Image #1] the numbers are so lame'), ...PROMPTS.slice(0, 4).map((p) => typed(p))];
    expect(heldConversation(transcriptOf(records))).toBe(true);
  });

  it('reads Codex: `input_text` counts, the AGENTS.md and environment turns do not', () => {
    const codexUser = (text: string): object => ({
      timestamp: at(0),
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    });
    const host = [codexUser('# AGENTS.md instructions for /repo'), codexUser('<environment_context>\n<cwd>/repo</cwd>\n</environment_context>')];
    expect(heldConversation(transcriptOf([...host, ...PROMPTS.slice(0, 4).map(codexUser)]))).toBe(false);
    expect(heldConversation(transcriptOf([...host, ...PROMPTS.slice(0, 5).map(codexUser)]))).toBe(true);
  });

  it('reads Cursor: the query inside `<user_query>` counts', () => {
    const cursorUser = (text: string): object => ({
      role: 'user',
      message: { content: [{ type: 'text', text: `<timestamp>now</timestamp><user_query>${text}</user_query>` }] },
    });
    expect(heldConversation(transcriptOf(PROMPTS.slice(0, 5).map(cursorUser)))).toBe(true);
  });

  it('counts only what the person said after a compaction, on a re-armed leg', () => {
    const before = PROMPTS.slice(0, 5).map((p) => typed(p, at(-60_000)));
    const after4 = PROMPTS.slice(0, 4).map((p) => typed(`${p} again`, at(60_000)));
    expect(heldConversation(transcriptOf([...before, ...after4]), NOW)).toBe(false);
    expect(heldConversation(transcriptOf([...before, ...after4, typed('one more', at(61_000))]), NOW)).toBe(true);
  });
});

describe('recordLandedAfterWork with `prompts`: a conversation leg', () => {
  const ROOT = '/repo';

  it('is settled by a record after the person last spoke', () => {
    const records = [...PROMPTS.slice(0, 5).map((p) => typed(p)), recordCall('r1'), recordResult('r1')];
    expect(landedAfterWork(transcriptOf(records), ROOT, ROOT, undefined, { prompts: true })).toBe(true);
  });

  it('is not settled by a record from before their latest message', () => {
    const records = [typed('a'), recordCall('r1'), recordResult('r1'), typed('its 45 not 43')];
    expect(landedAfterWork(transcriptOf(records), ROOT, ROOT, undefined, { prompts: true })).toBe(false);
  });

  it('leaves a repo leg exactly as it was: messages are not work there', () => {
    const records = [typed('a'), recordCall('r1'), recordResult('r1'), typed('thanks')];
    expect(landedAfterWork(transcriptOf(records), ROOT, ROOT)).toBe(true);
  });

  it('does not take a host notice after the record for the person', () => {
    const records = [typed('a'), recordCall('r1'), recordResult('r1'), taskNotice(), peerBare()];
    expect(landedAfterWork(transcriptOf(records), ROOT, ROOT, undefined, { prompts: true })).toBe(true);
  });
});

describe('isHostNotice and isHostLine', () => {
  it('knows a task notification and a peer report, however they open', () => {
    expect(hostNotice('<task-notification>\n<task-id>x</task-id>')).toBe(true);
    expect(hostNotice('\n  <task-notification>')).toBe(true);
    expect(hostNotice('Another Claude session sent a message:\n<agent-message from="x">')).toBe(true);
    expect(hostNotice('<agent-message from="x">done</agent-message>')).toBe(true);
  });

  it('leaves a person who opens with a tag alone', () => {
    expect(hostNotice('<div> is misaligned in the header, fix it')).toBe(false);
    expect(hostNotice('another session broke the build, why?')).toBe(false);
    expect(hostNotice(undefined)).toBe(false);
  });

  it('knows a slash command with or without words, and leaves a path alone', () => {
    expect(hostCommand('/compact')).toBe(true);
    expect(hostCommand('/compact never drop the auth notes')).toBe(true);
    expect(hostCommand('  /team:deploy staging')).toBe(true);
    expect(hostCommand('/Users/me/a.ts is broken, never touch it')).toBe(false);
    expect(hostCommand('use /compact when it fills up')).toBe(false);
    expect(hostCommand('/')).toBe(false);
    expect(hostCommand(undefined)).toBe(false);
  });

  it('reads the flagless peer report as a host line, so the hints skip it', () => {
    expect(hostLine('Another Claude session sent a message: never deploy on friday')).toBe(true);
    expect(hostLine('never deploy on friday')).toBe(false);
  });
});

describe('the Stop hook, end to end', () => {
  let home: string;
  let repo: string;
  let harborDir: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'harbor-conv-home-'));
    repo = await mkdtemp(join(tmpdir(), 'harbor-conv-repo-'));
    harborDir = join(home, '.harbor');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ mcpServers: { harbor: { type: 'http', headers: { Authorization: 'Bearer test-token' } } } })
    );
    mkdirSync(harborDir, { recursive: true });
    writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN] }));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  });

  function runStop(sessionId: string, records: readonly object[]): string {
    const path = join(home, `${sessionId}.jsonl`);
    writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
    const result = spawnSync(process.execPath, [HOOK_PATH], {
      input: JSON.stringify({ session_id: sessionId, cwd: repo, transcript_path: path }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
    });
    expect(result.status).toBe(0);
    return result.stdout ?? '';
  }

  const hasLatch = (sessionId: string): boolean => existsSync(join(harborDir, 'capture', `${sessionId}.json`));

  // The shape of `17353856`: the work went to another directory, the person
  // talked, a render finished in the background.
  const outsideWork = (): object[] => [
    assistant([bash(`cat > ${join(tmpdir(), 'film', 'Shots.tsx')} <<'EOF'\nx\nEOF`)]),
    taskNotice(),
  ];

  it('was blind before: the repo arms alone say no work on this leg', () => {
    const records = [...PROMPTS.slice(0, 5).map((p) => typed(p)), ...outsideWork()];
    const path = join(home, 'blind.jsonl');
    writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
    expect(didRepoWork(path, repo, repo)).toBe(false);
  });

  it('fires on a leg where the person sent five messages and no repo file changed', () => {
    const stdout = runStop('conv-5', [...PROMPTS.slice(0, 5).map((p) => typed(p)), ...outsideWork()]);
    expect(JSON.parse(stdout)).toMatchObject({ decision: 'block' });
    expect(JSON.parse(stdout).reason).toMatch(/^Harbor capture pass: call harbor_record_learning/);
    expect(hasLatch('conv-5')).toBe(true);
  });

  it('stays silent at four messages, however many notices came in', () => {
    const records = [...PROMPTS.slice(0, 4).map((p) => typed(p)), ...outsideWork(), ...HOST_RECORDS()];
    expect(runStop('conv-4', records).trim()).toBe('');
    expect(hasLatch('conv-4')).toBe(false);
  });

  it('stays silent when the agent recorded after the person last spoke', () => {
    const records = [...PROMPTS.slice(0, 5).map((p) => typed(p)), ...outsideWork(), recordCall('r1'), recordResult('r1')];
    expect(runStop('conv-recorded', records).trim()).toBe('');
    expect(hasLatch('conv-recorded')).toBe(false);
  });

  it('fires again once the person speaks after that record', () => {
    const records = [
      ...PROMPTS.slice(0, 5).map((p) => typed(p)),
      recordCall('r1'),
      recordResult('r1'),
      typed('no, the link goes in the message'),
    ];
    expect(JSON.parse(runStop('conv-after', records))).toMatchObject({ decision: 'block' });
  });

  it('holds the latch: the next Stop in the leg lets it stop', () => {
    const records = [...PROMPTS.slice(0, 5).map((p) => typed(p))];
    expect(JSON.parse(runStop('conv-latch', records))).toMatchObject({ decision: 'block' });
    expect(runStop('conv-latch', [...records, typed('and one more')]).trim()).toBe('');
  });
});
