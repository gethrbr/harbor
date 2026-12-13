/**
 * The work a Claude Code chat left running in the background (`thread-background.ts`): shell
 * commands and watches with no end notification yet, shown only while the chat's Claude Code
 * process lives. Every transcript here is made up; the folders are scratch ones.
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runThread } from '../commands/thread.js';
import { runThreads } from '../commands/threads.js';
import { backgroundTally, launchedAgentTally, liveClaudeSessions } from '../commands/thread-background.js';

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();

function prompt(text: string, seconds: number): string {
  return JSON.stringify({ type: 'user', timestamp: at(seconds), message: { role: 'user', content: text } });
}

function call(id: string, name: string, input: Record<string, unknown>, seconds: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'assistant', timestamp: at(seconds), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] }, ...extra });
}

function result(id: string, toolUseResult: Record<string, unknown>, seconds: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'user',
    timestamp: at(seconds),
    toolUseResult,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'started', ...extra }] },
  });
}

/** Claude Code's notice that a task did something; with a status, that it ended. */
function notice(taskId: string, seconds: number, status: string | null): string {
  const tail = status === null ? '<event>a line</event>' : `<status>${status}</status>`;
  const text = `<task-notification>\n<task-id>${taskId}</task-id>\n${tail}\n<summary>it ran</summary>\n</task-notification>`;
  return JSON.stringify({ type: 'user', timestamp: at(seconds), origin: { kind: 'task-notification' }, message: { role: 'user', content: text } });
}

function tallied(lines: readonly string[], now = T0 + 60_000): ReturnType<ReturnType<typeof backgroundTally>['done']> {
  const tally = backgroundTally();
  for (const line of lines) tally.line(line);
  return tally.done(now);
}

describe('the background work in a transcript', () => {
  it('is a command run in the background, a command moved there, and a watch, until each ends', () => {
    const lines = [
      prompt('ship it', 0),
      call('t1', 'Bash', { command: 'gh pr checks 289 --watch', run_in_background: true }, 1),
      result('t1', { backgroundTaskId: 'bg1', backgroundOutputPath: '/tmp/x/bg1.output' }, 1),
      call('t2', 'Bash', { command: 'npm run build', timeout: 600000 }, 2),
      result('t2', { backgroundTaskId: 'bg2', stdout: '' }, 12),
      call('t3', 'Monitor', { description: 'Deploy logs', command: 'tail -f deploy.log', timeout_ms: 1_800_000 }, 3),
      result('t3', { taskId: 'mon1', timeoutMs: 1_800_000, persistent: false }, 3),
      call('t4', 'Bash', { command: 'ls' }, 4),
      result('t4', { stdout: 'a' }, 4),
    ];
    expect(tallied(lines)).toEqual([
      { id: 'bg1', tool: 'Bash', what: 'gh pr checks 289 --watch', since: at(1) },
      { id: 'bg2', tool: 'Bash', what: 'npm run build', since: at(12) },
      { id: 'mon1', tool: 'Monitor', what: 'Deploy logs', since: at(3) },
    ]);
    // A watch's events do not end it; a status does, on whatever row Claude Code wrote it.
    const queued = JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: '<task-notification><task-id>bg2</task-id><status>failed</status></task-notification>' });
    const ended = [...lines, notice('mon1', 20, null), notice('bg1', 30, 'completed'), queued];
    expect(tallied(ended).map((task) => task.id)).toEqual(['mon1']);
    expect(tallied([...ended, notice('mon1', 40, 'killed')])).toEqual([]);
  });

  it('drops a watch past its own timeout, keeps a persistent one', () => {
    const lines = [
      call('t1', 'Monitor', { description: 'CI' }, 0),
      result('t1', { taskId: 'm1', timeoutMs: 60_000, persistent: false }, 0),
      call('t2', 'Monitor', { description: 'Logs' }, 0),
      result('t2', { taskId: 'm2', timeoutMs: 60_000, persistent: true }, 0),
    ];
    expect(tallied(lines, T0 + 30_000).map((task) => task.id)).toEqual(['m1', 'm2']);
    expect(tallied(lines, T0 + 90_000).map((task) => task.id)).toEqual(['m2']);
  });

  it('leaves out a call that failed, a subagent\'s own work and a background agent', () => {
    const lines = [
      call('t1', 'Bash', { command: 'sleep 9', run_in_background: true }, 0),
      result('t1', { backgroundTaskId: 'bg1' }, 0, { is_error: true }),
      call('t2', 'Bash', { command: 'sleep 9', run_in_background: true }, 0, { isSidechain: true }),
      result('t2', { backgroundTaskId: 'bg2' }, 0),
      call('t3', 'Agent', { description: 'Look around', run_in_background: true }, 0),
      result('t3', { status: 'async_launched', agentId: 'a1' }, 0),
      'not json {"backgroundTaskId"',
    ];
    expect(tallied(lines)).toEqual([]);
  });
});

describe('the live Claude Code sessions', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'harbor-bg-sessions-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('are the sessions whose process runs now', async () => {
    writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'live' }));
    // A pid no process has (above the kernel's ceiling), a file whose pid disagrees with its name, junk.
    writeFileSync(join(dir, '99999999.json'), JSON.stringify({ pid: 99_999_999, sessionId: 'gone' }));
    writeFileSync(join(dir, '1.json'), JSON.stringify({ pid: process.pid, sessionId: 'renamed' }));
    writeFileSync(join(dir, '2.json'), '{"torn');
    expect([...(await liveClaudeSessions(dir))]).toEqual(['live']);
    expect([...(await liveClaudeSessions(join(dir, 'missing')))]).toEqual([]);
  });
});

describe('a thread with work left running', () => {
  let home: string;
  let claude: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'harbor-bg-home-'));
    claude = mkdtempSync(join(tmpdir(), 'harbor-bg-claude-'));
    vi.stubEnv('HARBOR_HOME', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
    const folder = join(claude, 'projects', '-work-shop');
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 's1.jsonl'),
      [
        prompt('watch the checks', 0),
        call('t1', 'Bash', { command: 'gh pr checks 289 --watch', run_in_background: true }, 1),
        result('t1', { backgroundTaskId: 'bg1' }, 1),
        JSON.stringify({ type: 'assistant', timestamp: at(2), message: { role: 'assistant', content: [{ type: 'text', text: 'The watcher will report back.' }] } }),
      ].join('\n') + '\n'
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
  });

  it('shows it while the chat\'s Claude Code process runs', async () => {
    mkdirSync(join(claude, 'sessions'));
    writeFileSync(join(claude, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 's1' }));
    const { thread } = await runThread('s1', { learnings: async () => [], now: () => T0 + 60_000 });
    expect(thread.background).toEqual([{ id: 'bg1', tool: 'Bash', what: 'gh pr checks 289 --watch', since: at(1) }]);
  });

  it('shows nothing once that process is gone', async () => {
    const { thread } = await runThread('s1', { learnings: async () => [], now: () => T0 + 60_000 });
    expect(thread.background).toBeUndefined();
  });

  it('marks the chat in the thread list while it runs, and only then', async () => {
    mkdirSync(join(home, 'handoff'), { recursive: true });
    const snapshot = (id: string): string =>
      JSON.stringify({ v: 1, vendor: 'claude', sessionId: id, cwd: '/work/shop', prompts: [{ at: at(0), text: 'watch the checks' }], at: at(2) });
    writeFileSync(join(home, 'handoff', 'snap-claude-s1.json'), snapshot('s1'));
    writeFileSync(join(home, 'handoff', 'snap-claude-s2.json'), snapshot('s2'));
    const before = await runThreads({ now: () => T0 + 60_000 });
    expect(before.threads.map((thread) => thread.background)).toEqual([undefined, undefined]);
    mkdirSync(join(claude, 'sessions'));
    writeFileSync(join(claude, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 's1' }));
    const after = await runThreads({ now: () => T0 + 60_000 });
    expect(Object.fromEntries(after.threads.map((thread) => [thread.id, thread.background]))).toEqual({ s1: 1, s2: undefined });
  });

  it('counts a background subagent still working in the mark, until it goes quiet', async () => {
    mkdirSync(join(home, 'handoff'), { recursive: true });
    writeFileSync(
      join(home, 'handoff', 'snap-claude-s1.json'),
      JSON.stringify({ v: 1, vendor: 'claude', sessionId: 's1', cwd: '/work/shop', prompts: [{ at: at(0), text: 'watch the checks' }], at: at(2) })
    );
    appendFileSync(
      join(claude, 'projects', '-work-shop', 's1.jsonl'),
      [
        call('ag1', 'Agent', { description: 'Build the rig', prompt: 'build it', run_in_background: true }, 3),
        result('ag1', { status: 'async_launched', agentId: 'a1' }, 3),
      ].join('\n') + '\n'
    );
    mkdirSync(join(claude, 'sessions'));
    writeFileSync(join(claude, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 's1' }));
    const working = await runThreads({ now: () => T0 + 60_000 });
    expect(working.threads.find((thread) => thread.id === 's1')?.background).toBe(2);
    // Twenty minutes with no word from it: no longer counted (no file of its own was written here).
    const quiet = await runThreads({ now: () => T0 + 20 * 60_000 });
    expect(quiet.threads.find((thread) => thread.id === 's1')?.background).toBe(1);
  });
});

describe('the subagents a chat sent to the background', () => {
  function launched(lines: readonly string[]): string[] {
    const tally = launchedAgentTally();
    for (const line of lines) tally.line(line);
    return tally.done().map((agent) => agent.agentId);
  }
  const ended = (toolUseId: string, seconds: number): string => {
    const text = `<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n</task-notification>`;
    return JSON.stringify({ type: 'user', timestamp: at(seconds), message: { role: 'user', content: text } });
  };

  it('are the ones launched and not yet heard back from; a foreground agent is not one', () => {
    const lines = [
      call('ag1', 'Agent', { description: 'Build', prompt: 'build', run_in_background: true }, 1),
      result('ag1', { status: 'async_launched', agentId: 'a1' }, 1),
      call('ag2', 'Task', { description: 'Look', prompt: 'look' }, 2),
      result('ag2', { status: 'completed', agentId: 'a2', totalDurationMs: 900 }, 3),
      call('ag3', 'Agent', { description: 'Team', prompt: 'team', name: 'rig' }, 4),
      result('ag3', { status: 'teammate_spawned', agentId: 'a3' }, 4),
    ];
    expect(launched(lines)).toEqual(['a1', 'a3']);
    expect(launched([...lines, ended('ag1', 9)])).toEqual(['a3']);
  });
});
