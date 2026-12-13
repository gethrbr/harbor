/**
 * The turn check (`hooks/_turn-check.mjs`): at a turn's end, the guard's own matchers run over
 * the files the turn edited and the commands it ran, and an armed rule the turn broke sends
 * the agent back once. In the Stop hook it rides in the one block the capture pass already
 * sends; `harbor check --turn` is the same check for the app's Codex follow-up.
 *
 * Every run is in a scratch HOME and HARBOR_HOME, with fake transcripts and fake rules.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CAPTURE_HOOK = fileURLToPath(new URL('../../hooks/session-capture.mjs', import.meta.url));
const TURN_CHECK = fileURLToPath(new URL('../../hooks/_turn-check.mjs', import.meta.url));
const ORIGIN = 'https://github.com/acme/widgets.git';
const SECRETS_RULE = { id: 'r_secrets', mode: 'block', pathGlob: ['secrets/**'], why: 'Never touch the secrets folder' };
const SHADOW = 'prisma migrate diff --shadow-database-url postgres://me:hunter2secret@db/x';

interface Break {
  ruleId: string;
  rule: string;
  mode: string;
  via: string;
  subject: string;
}
interface TurnCheckModule {
  turnActions(path: string): { edits: { tool: string; path: string }[]; commands: string[] };
  sendBackOnce(turn: { sessionId: string; cwd: string; originUrl: string; transcriptPath: string }): Break[];
  sentBackReason(breaks: Break[]): string;
  sentBackNotice(breaks: Break[]): string;
}

let home: string;
let repo: string;
let harborDir: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-turn-check-home-'));
  repo = await mkdtemp(join(tmpdir(), 'harbor-turn-check-repo-'));
  harborDir = join(home, '.harbor');
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['remote', 'add', 'origin', ORIGIN], { cwd: repo });
  mkdirSync(harborDir, { recursive: true });
  writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN] }));
  vi.stubEnv('HOME', home);
  vi.stubEnv('HARBOR_HOME', harborDir);
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function arm(rules: unknown[]): void {
  writeFileSync(join(harborDir, 'guardrails.json'), JSON.stringify({ rules }));
}

const asked = (text: string): object => ({ type: 'user', message: { role: 'user', content: text } });
const call = (id: string, name: string, input: Record<string, unknown>): object => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
});
const result = (id: string, isError: boolean): object => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: isError ? 'refused' : 'ok' }] },
});
const said = (text: string): object => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });

function transcript(name: string, records: object[]): string {
  const path = join(home, name);
  writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return path;
}

async function turnCheck(): Promise<TurnCheckModule> {
  return (await import(TURN_CHECK)) as TurnCheckModule;
}

function stopRows(): Array<Record<string, unknown>> {
  const file = join(harborDir, 'guard-stops.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function runStop(sessionId: string, transcriptPath: string, extra: Record<string, unknown> = {}): string {
  const run = spawnSync(process.execPath, [CAPTURE_HOOK], {
    input: JSON.stringify({ session_id: sessionId, cwd: repo, transcript_path: transcriptPath, hook_event_name: 'Stop', ...extra }),
    encoding: 'utf8',
    env: { ...process.env, HOME: home, HARBOR_HOME: harborDir },
  });
  return run.stdout ?? '';
}

describe('what a turn did', () => {
  it('reads only the last turn, and only calls that ran', async () => {
    const { turnActions } = await turnCheck();
    const path = transcript('t.jsonl', [
      asked('first ask'),
      call('t0', 'Edit', { file_path: join(repo, 'secrets/old.json') }),
      asked('second ask'),
      call('t1', 'Edit', { file_path: join(repo, 'src/a.ts') }),
      result('t1', false),
      call('t2', 'Bash', { command: 'npm test' }),
      result('t2', false),
      call('t3', 'Write', { file_path: join(repo, 'secrets/new.json') }),
      result('t3', true),
    ]);
    expect(turnActions(path)).toEqual({
      edits: [{ tool: 'Edit', path: join(repo, 'src/a.ts') }],
      commands: ['npm test'],
    });
  });

  it("reads a Codex rollout's applied patches and exec commands", async () => {
    const { turnActions } = await turnCheck();
    const path = transcript('rollout.jsonl', [
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the build' }] } },
      { type: 'event_msg', payload: { type: 'patch_apply_end', success: true, changes: { [join(repo, 'secrets/x.json')]: {} } } },
      { type: 'event_msg', payload: { type: 'patch_apply_end', success: false, changes: { [join(repo, 'src/failed.ts')]: {} } } },
      { type: 'response_item', payload: { type: 'custom_tool_call', input: 'tools.exec_command({cmd: "npm run build"})' } },
    ]);
    expect(turnActions(path)).toEqual({
      edits: [{ tool: 'Edit', path: join(repo, 'secrets/x.json') }],
      commands: ['npm run build'],
    });
  });
});

describe('sending a turn back', () => {
  it('names each armed rule the turn broke, records it, and never sends the same break twice', async () => {
    arm([SECRETS_RULE, { id: 'prisma-migrate-diff-shadow', mode: 'block' }]);
    const { sendBackOnce, sentBackReason, sentBackNotice } = await turnCheck();
    const path = transcript('t.jsonl', [
      asked('rotate the key'),
      call('t1', 'Edit', { file_path: join(repo, 'secrets/prod.json') }),
      call('t2', 'Bash', { command: SHADOW }),
      said('Done.'),
    ]);
    const breaks = sendBackOnce({ sessionId: 's1', cwd: repo, originUrl: ORIGIN, transcriptPath: path });

    expect(breaks.map((b) => b.ruleId)).toEqual(['r_secrets', 'prisma-migrate-diff-shadow']);
    expect(breaks[0]).toMatchObject({ rule: 'Never touch the secrets folder', mode: 'block', via: 'file' });
    const reason = sentBackReason(breaks);
    expect(reason).toContain('"Never touch the secrets folder" (a Harbor guardrail for this repo, in Block)');
    expect(reason).toContain(`the change to: ${join(repo, 'secrets/prod.json')}`);
    expect(sentBackNotice(breaks)).toBe('Harbor sent it back: "Never touch the secrets folder" (+1 more)');
    // The stop log keeps it for the chat, the secret in the command masked.
    const rows = stopRows();
    expect(rows.map((r) => r['outcome'])).toEqual(['sent-back', 'sent-back']);
    expect(JSON.stringify(rows)).not.toContain('hunter2secret');

    expect(sendBackOnce({ sessionId: 's1', cwd: repo, originUrl: ORIGIN, transcriptPath: path })).toEqual([]);
  });

  it('leaves alone a call the guard already stopped or the person already allowed', async () => {
    arm([SECRETS_RULE]);
    const file = join(repo, 'secrets/prod.json');
    writeFileSync(
      join(harborDir, 'guard-stops.jsonl'),
      `${JSON.stringify({ at: new Date().toISOString(), sessionId: 's2', outcome: 'asked', mode: 'block', via: 'file', subject: `Edit ${file}`, ruleId: 'r_secrets', rule: '' })}\n`
    );
    const { sendBackOnce } = await turnCheck();
    const path = transcript('t.jsonl', [asked('go'), call('t1', 'Edit', { file_path: file })]);
    expect(sendBackOnce({ sessionId: 's2', cwd: repo, originUrl: ORIGIN, transcriptPath: path })).toEqual([]);
  });

  it('never sends back on a rule in Observe: that is a trial', async () => {
    arm([{ ...SECRETS_RULE, mode: 'observe' }]);
    const { sendBackOnce } = await turnCheck();
    const path = transcript('t.jsonl', [asked('go'), call('t1', 'Edit', { file_path: join(repo, 'secrets/a.json') })]);
    expect(sendBackOnce({ sessionId: 's3', cwd: repo, originUrl: ORIGIN, transcriptPath: path })).toEqual([]);
    expect(stopRows()).toEqual([]);
  });
});

describe('the Stop hook', () => {
  it('sends the agent back once with the rule, and lets the next stop go', () => {
    arm([SECRETS_RULE]);
    const path = transcript('t.jsonl', [asked('go'), call('t1', 'Edit', { file_path: join(repo, 'secrets/a.json') }), said('Done.')]);

    const first = JSON.parse(runStop('stop-1', path)) as { decision: string; reason: string };
    expect(first.decision).toBe('block');
    expect(first.reason).toContain('Never touch the secrets folder');
    // The continuation's own Stop, and a later one on the same turn: nothing more.
    expect(runStop('stop-1', path, { stop_hook_active: true }).trim()).toBe('');
    expect(runStop('stop-1', path).trim()).toBe('');
  });

  it('merges with the capture pass: one block, the rule first', () => {
    arm([SECRETS_RULE]);
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ mcpServers: { harbor: { type: 'http', headers: { Authorization: 'Bearer test-token' } } } })
    );
    const path = transcript('t.jsonl', [asked('go'), call('t1', 'Edit', { file_path: join(repo, 'secrets/a.json') }), said('Done.')]);

    const out = runStop('stop-2', path);
    const payload = JSON.parse(out) as { decision: string; reason: string };
    expect(out.match(/"decision"/g)).toHaveLength(1);
    expect(payload.reason.indexOf('Never touch the secrets folder')).toBeLessThan(payload.reason.indexOf('harbor_record_learning'));
  });

  it('does not send back while the agent waits on the person', () => {
    arm([SECRETS_RULE]);
    const path = transcript('t.jsonl', [
      asked('go'),
      call('t1', 'Edit', { file_path: join(repo, 'secrets/a.json') }),
      said('Should I also rotate the staging key?'),
    ]);
    expect(runStop('stop-3', path).trim()).toBe('');
  });

  it('stays out of a headless codex exec run', () => {
    arm([SECRETS_RULE]);
    const path = transcript('rollout-2026-12-11T10-00-00-x.jsonl', [
      { type: 'session_meta', payload: { id: 'x', source: 'exec', cwd: repo } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] } },
      { type: 'event_msg', payload: { type: 'patch_apply_end', success: true, changes: { [join(repo, 'secrets/x.json')]: {} } } },
    ]);
    expect(runStop('stop-4', path).trim()).toBe('');
  });
});

describe('harbor check --turn and harbor thread', () => {
  it('checks a chat by its id, and the chat shows what was sent back', async () => {
    arm([SECRETS_RULE]);
    const id = '7f3c2a10-0000-4000-8000-000000000001';
    const projects = join(home, '.claude', 'projects', 'p');
    mkdirSync(projects, { recursive: true });
    writeFileSync(
      join(projects, `${id}.jsonl`),
      [
        { type: 'user', message: { role: 'user', content: 'go' }, timestamp: '2026-12-11T10:00:00.000Z', sessionId: id },
        { ...call('t1', 'Edit', { file_path: join(repo, 'secrets/a.json') }), timestamp: '2026-12-11T10:00:01.000Z', sessionId: id },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')
    );
    const { runTurnCheck } = await import('../commands/turn-check.js');
    const { runThread } = await import('../commands/thread.js');

    const checked = await runTurnCheck({ cwd: repo, sessionId: id, thread: { claudeProjects: join(home, '.claude', 'projects') } });
    expect(checked.notice).toBe('Harbor sent it back: "Never touch the secrets folder"');
    expect(checked.followUp).toContain('Fix it now');
    const again = await runTurnCheck({ cwd: repo, sessionId: id, thread: { claudeProjects: join(home, '.claude', 'projects') } });
    expect(again).toEqual({ breaks: [], followUp: null, notice: null });

    const thread = await runThread(id, { claudeProjects: join(home, '.claude', 'projects'), dir: join(harborDir, 'handoff') });
    expect(thread.thread.sentBack).toHaveLength(1);
    expect(thread.thread.sentBack[0]).toMatchObject({ ruleId: 'r_secrets', rule: 'Never touch the secrets folder', via: 'file', messageIndex: 0 });
    // Not a stop: the guard stopped nothing.
    expect(thread.thread.blocked).toEqual([]);
  });

  it('checks nothing in a folder Harbor does not follow', async () => {
    writeFileSync(join(harborDir, 'synced-origins.json'), JSON.stringify({ apiBase: 'http://127.0.0.1:1/v1', origins: [] }));
    const { runTurnCheck } = await import('../commands/turn-check.js');
    expect(await runTurnCheck({ cwd: repo, sessionId: '7f3c2a10-0000-4000-8000-000000000002' })).toEqual({
      breaks: [],
      followUp: null,
      notice: null,
    });
  });
});
