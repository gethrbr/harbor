/**
 * The subagents a Claude Code chat started (`thread-subagents.ts`), read on the token pass of
 * `harbor thread`. Every transcript here is made up; the folders are scratch ones.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runThread, usageFromLines } from '../commands/thread.js';
import { SUBAGENT_FRESH_MS, stepDetail, subagentTally, type FoundSubagent } from '../commands/thread-subagents.js';

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const usage = { input_tokens: 10, output_tokens: 5 };

function prompt(text: string, seconds: number): string {
  return JSON.stringify({ type: 'user', timestamp: at(seconds), message: { role: 'user', content: text } });
}

function agentCall(id: string, seconds: number, input: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: at(seconds),
    message: { id: `m-${id}`, model: 'claude-x', usage, content: [{ type: 'tool_use', id, name: 'Agent', input }] },
  });
}

function result(id: string, seconds: number, toolUseResult: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'user',
    timestamp: at(seconds),
    toolUseResult,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'ignored' }], ...extra }] },
  });
}

function notification(id: string, seconds: number, status: string, answer: string): string {
  const text = `<task-notification>\n<task-id>bg1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>${status}</status>\n<summary>Agent finished</summary>\n<result>${answer}</result>\n<usage>subagent_tokens: 900\ntool_uses: 7\nduration_ms: 64000</usage>\n</task-notification>`;
  return JSON.stringify({ type: 'user', timestamp: at(seconds), origin: { kind: 'task-notification' }, message: { role: 'user', content: text } });
}

/** A subagent's file: its prompt, then tool calls, then (when `ends`) its last words. */
function subFile(agentId: string, firstPrompt: string, steps: { name: string; input: Record<string, unknown>; seconds: number }[], end?: { text: string; seconds: number }): string[] {
  const rows = [JSON.stringify({ type: 'user', isSidechain: true, agentId, timestamp: at(steps[0]?.seconds ?? 1), message: { role: 'user', content: firstPrompt } })];
  steps.forEach((step, index) => {
    rows.push(
      JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        agentId,
        timestamp: at(step.seconds),
        message: { id: `${agentId}-m${index}`, usage, stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `${agentId}-t${index}`, name: step.name, input: step.input }] },
      })
    );
  });
  if (end) {
    rows.push(
      JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        agentId,
        timestamp: at(end.seconds),
        message: { id: `${agentId}-end`, usage, stop_reason: 'end_turn', content: [{ type: 'text', text: end.text }] },
      })
    );
  }
  return rows;
}

/** The subagents of a made-up chat, read the way `harbor thread` reads them. */
async function read(main: string[], files: Record<string, string[]>, now: number): Promise<FoundSubagent[]> {
  const tally = subagentTally();
  const names = Object.keys(files);
  await usageFromLines(main, names.map((name) => files[name] ?? []), { tally, files: names });
  return tally.done(now);
}

describe('subagents in a Claude Code chat', () => {
  it('reads a finished subagent: its result, Claude Code counts, steps and answer', async () => {
    const main = [
      prompt('check the repo', 0),
      agentCall('tu1', 5, { description: 'Find the config loader', subagent_type: 'Explore', prompt: 'Find where config is loaded.' }),
      result('tu1', 80, {
        status: 'completed',
        agentId: 'a1',
        totalDurationMs: 75000,
        totalToolUseCount: 3,
        content: [
          { type: 'text', text: '  It is in src/config.ts.  ' },
          { type: 'text', text: 'agentId: a1 (for resuming)\n<usage>total_tokens: 1</usage>' },
        ],
      }),
    ];
    const files = {
      '/s/subagents/agent-a1.jsonl': subFile('a1', 'Find where config is loaded.', [
        { name: 'Grep', input: { pattern: 'loadConfig' }, seconds: 10 },
        { name: 'Read', input: { file_path: '/repo/src/config.ts' }, seconds: 20 },
        { name: 'Read', input: { file_path: '/repo/src/app.ts' }, seconds: 30 },
      ], { text: 'It is in src/config.ts.', seconds: 79 }),
    };
    const [agent] = await read(main, files, T0 + 3600_000);
    expect(agent).toEqual({
      id: 'tu1',
      agentId: 'a1',
      description: 'Find the config loader',
      type: 'Explore',
      name: null,
      background: false,
      status: 'done',
      startedAt: at(5),
      endedAt: at(80),
      durationMs: 75000,
      steps: 3,
      lastStep: { name: 'Read', detail: '/repo/src/app.ts' },
      recentSteps: [
        { name: 'Grep', detail: 'loadConfig' },
        { name: 'Read', detail: '/repo/src/config.ts' },
        { name: 'Read', detail: '/repo/src/app.ts' },
      ],
      answer: 'It is in src/config.ts.',
    });
  });

  it('calls one with no result running while its file is fresh, matching the file by its prompt', async () => {
    const main = [prompt('go', 0), agentCall('tu2', 5, { description: 'Check the tests', prompt: 'Run the tests and report.' })];
    const files = {
      '/s/subagents/agent-a2.jsonl': subFile('a2', 'Run the tests and report.', [
        { name: 'Bash', input: { command: 'npm test' }, seconds: 10 },
        { name: 'Read', input: { file_path: '/repo/src/app.ts' }, seconds: 40 },
      ]),
    };
    const [running] = await read(main, files, T0 + 60_000);
    expect(running).toMatchObject({ status: 'running', agentId: 'a2', type: 'general-purpose', steps: 2, endedAt: null, durationMs: null, answer: null });
    expect(running?.lastStep).toEqual({ name: 'Read', detail: '/repo/src/app.ts' });
    // Quiet past the window with no result: stopped, not running forever.
    const [stale] = await read(main, files, T0 + 40_000 + SUBAGENT_FRESH_MS + 1);
    expect(stale?.status).toBe('stopped');
  });

  it('calls one running from its call alone before its file exists', async () => {
    const [agent] = await read([prompt('go', 0), agentCall('tu3', 5, { description: 'Look around', prompt: 'Look.' })], {}, T0 + 10_000);
    expect(agent).toMatchObject({ status: 'running', steps: 0, lastStep: null });
  });

  it('reads a failed call as failed, with why', async () => {
    const main = [
      prompt('go', 0),
      agentCall('tu4', 5, { description: 'Broken one', subagent_type: 'Nope', prompt: 'x' }),
      result('tu4', 6, {}, { is_error: true, content: 'Agent type Nope not found' }),
    ];
    const [agent] = await read(main, {}, T0 + 10_000);
    expect(agent).toMatchObject({ status: 'failed', answer: 'Agent type Nope not found', endedAt: at(6), durationMs: 1000 });
  });

  it('follows a background agent: running after launch, done when its notification comes', async () => {
    const launched = [
      prompt('research', 0),
      agentCall('tu5', 5, { description: 'Research pricing', prompt: 'Research pricing pages.', run_in_background: true }),
      result('tu5', 6, { status: 'async_launched', agentId: 'bg1', isAsync: true }),
    ];
    const files = {
      '/s/subagents/agent-bg1.jsonl': subFile('bg1', 'Research pricing pages.', [{ name: 'WebSearch', input: { query: 'pricing' }, seconds: 20 }]),
    };
    const [running] = await read(launched, files, T0 + 30_000);
    expect(running).toMatchObject({ status: 'running', background: true, agentId: 'bg1', lastStep: { name: 'WebSearch', detail: 'pricing' } });
    const [finished] = await read([...launched, notification('tu5', 70, 'completed', 'Three tiers, from $10.')], files, T0 + 3600_000);
    expect(finished).toMatchObject({ status: 'done', answer: 'Three tiers, from $10.', durationMs: 64000, steps: 7, endedAt: at(70) });
    const [failed] = await read([...launched, notification('tu5', 70, 'failed', 'It crashed.')], files, T0 + 3600_000);
    expect(failed).toMatchObject({ status: 'failed', answer: 'It crashed.' });
  });

  it('calls a teammate that ended its turn done, its last words its answer', async () => {
    const main = [
      prompt('team', 0),
      agentCall('tu6', 5, { description: 'Review the page', name: 'reviewer', prompt: 'Review it.' }),
      result('tu6', 6, { status: 'teammate_spawned', agentId: 'rev1' }),
    ];
    const files = {
      '/s/subagents/agent-rev1.jsonl': subFile('rev1', '<teammate-message>Review it.</teammate-message>', [{ name: 'Read', input: { file_path: '/a.ts' }, seconds: 10 }], { text: 'Looks good.', seconds: 50 }),
    };
    const [agent] = await read(main, files, T0 + 60_000);
    expect(agent).toMatchObject({ status: 'done', name: 'reviewer', background: true, answer: 'Looks good.', endedAt: at(50), durationMs: 45000 });
  });

  it("never lists a subagent's own subagents as the chat's, nor gives their file to a call", async () => {
    const main = [prompt('go', 0), agentCall('tu7', 5, { description: 'Lead', prompt: 'Lead the work.' })];
    const files = {
      // The nested one's file sits in the same folder, and comes first by name.
      '/s/subagents/agent-a0-nested.jsonl': subFile('a0-nested', 'Sub-task of the lead.', [{ name: 'Read', input: { file_path: '/x.ts' }, seconds: 12 }]),
      '/s/subagents/agent-lead.jsonl': [
        ...subFile('lead', 'Lead the work.', [{ name: 'Agent', input: { description: 'Sub-task', prompt: 'Sub-task of the lead.' }, seconds: 10 }]),
      ],
    };
    const agents = await read(main, files, T0 + 20_000);
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ id: 'tu7', agentId: 'lead', steps: 1, lastStep: { name: 'Agent', detail: 'Sub-task' } });
  });

  it('takes the older Task tool name too', async () => {
    const main = [prompt('go', 0), JSON.stringify({ type: 'assistant', timestamp: at(1), message: { id: 'm', usage, content: [{ type: 'tool_use', id: 'old', name: 'Task', input: { description: 'Old style', prompt: 'p' } }] } })];
    expect((await read(main, {}, T0 + 5_000))[0]?.description).toBe('Old style');
  });

  it('says what a step touched on one line', () => {
    expect(stepDetail({ command: 'npm   test\n --watch' })).toBe('npm test --watch');
    expect(stepDetail({ url: 'https://example.com' })).toBe('https://example.com');
    expect(stepDetail('nope')).toBe('');
  });
});

describe('harbor thread --json with subagents', () => {
  let home: string;
  let claude: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'harbor-subagents-'));
    claude = mkdtempSync(join(tmpdir(), 'harbor-subagents-claude-'));
    vi.stubEnv('HARBOR_HOME', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    rmSync(claude, { recursive: true, force: true });
  });

  it("places each subagent in the turn of the person's message that started it", async () => {
    const projects = join(claude, 'projects');
    const folder = join(projects, '-repo');
    mkdirSync(join(folder, 's1', 'subagents'), { recursive: true });
    const agentReply = (seconds: number, text: string): string =>
      JSON.stringify({ type: 'assistant', timestamp: at(seconds), message: { id: `r${seconds}`, usage, stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
    writeFileSync(
      join(folder, 's1.jsonl'),
      [
        prompt('first ask', 0),
        agentReply(2, 'ok'),
        prompt('second ask', 10),
        agentCall('tu1', 12, { description: 'Research A', prompt: 'Research A.' }),
        result('tu1', 40, { status: 'completed', agentId: 'a1', content: [{ type: 'text', text: 'A is fine.' }] }),
        agentReply(41, 'I sent a researcher. A is fine.'),
      ].join('\n') + '\n'
    );
    writeFileSync(join(folder, 's1', 'subagents', 'agent-a1.jsonl'), subFile('a1', 'Research A.', [{ name: 'Read', input: { file_path: '/a.md' }, seconds: 20 }], { text: 'A is fine.', seconds: 39 }).join('\n') + '\n');
    const { thread } = await runThread('s1', { claudeProjects: projects, learnings: async () => null, now: () => T0 + 60_000 });
    expect(thread.subagents).toHaveLength(1);
    expect(thread.subagents?.[0]).toMatchObject({ description: 'Research A', status: 'done', answer: 'A is fine.', steps: 1, messageIndex: 2 });
    expect(thread.messages[2]?.text).toBe('second ask');
  });
});
