// "Send now" into a running Claude Code turn, and the plan limits its runs report.
// `claude` and `codex` are fakes on a scratch PATH that read stream-json lines on stdin
// and print Claude Code's own line shapes (init, rate_limit_event, result); no real agent
// runs, and the plan file lives in a scratch folder.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AgentPlans, claudeBillingOf, claudeLimitsOf } from '../agent-plan.js';
import { CHANNELS, mainCapabilities, type ThreadRunEvent, type ThreadSendRequest } from '../bridge.js';
import { ANSWER_ENDED, notLive, readStreamLine, STOPPED, ThreadRuns } from '../thread-runs.js';
import { fakeClaude } from './_fake-claude.js';

/** Unix seconds for the windows' resets, and the ISO times Harbor shows. */
const FIVE_RESET = 1_765_500_000;
const WEEK_RESET = 1_765_900_000;

/**
 * The fake Claude Code. Every run says its init line (with `apiKeySource` from the
 * message: "key" runs on an API key) and a rate_limit_event, then by its first words:
 * - "work": says "Working.", waits for one more line, takes it into the same turn
 *   ("Heard: ...") and ends with one result listing both uuids.
 * - "two turns": ends its first turn listing only the first uuid, then answers the
 *   line that came while it worked in a turn of its own.
 * - "old cli": like "two turns", but its results carry `queued_turn_count` and no uuids.
 * - "hang": works until stopped.
 * It writes `closed` in its folder when its stdin ends.
 */
const FAKE_CLAUDE = fakeClaude(`
const fs = require('node:fs');
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const words = (words) => say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: words }] } });
const result = (more) => say({ type: 'result', subtype: 'success', is_error: false, result: '', ...more });
process.stdin.on('end', () => fs.writeFileSync('closed', 'yes'));
say({ type: 'system', subtype: 'init', session_id: 's1', apiKeySource: text.startsWith('key') ? 'ANTHROPIC_API_KEY' : 'none' });
say({
  type: 'rate_limit_event',
  rate_limit_info: {
    status: 'allowed',
    rateLimitType: 'five_hour',
    utilization: 0.42,
    resetsAt: ${FIVE_RESET},
    unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: ${FIVE_RESET} }, seven_day: { utilization: 0.83, resetsAt: ${WEEK_RESET} } },
  },
  uuid: 'r1',
  session_id: 's1',
});
const first = message.uuid;
if (text === 'work' || text === 'key work') {
  words('Working.');
  onLine((next, said) => {
    words('Heard: ' + said);
    result({ user_message_uuids: [first, next.uuid], queued_turn_count: 0 });
  });
} else if (text === 'two turns') {
  words('Working.');
  onLine((next, said) => {
    result({ user_message_uuids: [first], queued_turn_count: 1 });
    setTimeout(() => {
      words('Next turn: ' + said);
      result({ user_message_uuids: [next.uuid], queued_turn_count: 0 });
    }, 50);
  });
} else if (text === 'old cli') {
  words('Working.');
  onLine((next, said) => {
    say({ type: 'result', subtype: 'success', is_error: false, result: '', queued_turn_count: 1 });
    setTimeout(() => {
      words('Next turn: ' + said);
      say({ type: 'result', subtype: 'success', is_error: false, result: '' });
    }, 50);
  });
} else if (text === 'hang') {
  words('Working.');
  setInterval(() => undefined, 1000);
} else {
  words('Done.');
  result({ user_message_uuids: [first] });
}
`);

/** A Codex that works until stopped: it reads its message from its arguments, never stdin. */
const FAKE_CODEX = `
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'i', type: 'agent_message', text: 'Working.' } }) + '\\n');
setInterval(() => undefined, 1000);
`;

let root = '';
let bin = '';
let cwd = '';

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-live-steer-')));
  bin = join(root, 'bin');
  cwd = join(root, 'shop');
  mkdirSync(bin);
  mkdirSync(cwd);
  for (const [name, source] of [
    ['claude', FAKE_CLAUDE],
    ['codex', FAKE_CODEX],
  ] as const) {
    writeFileSync(join(bin, name), `#!${process.execPath}\n${source}`);
    chmodSync(join(bin, name), 0o755);
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = (more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ PATH: bin, ...more });

const request = (text: string, more: Partial<ThreadSendRequest> = {}): ThreadSendRequest => ({
  id: 's1',
  vendor: 'claude',
  cwd,
  text,
  mode: 'full',
  newChat: false,
  model: null,
  ...more,
});

/** Start a run; its events, and a promise of its end. */
function start(runs: ThreadRuns, send: ThreadSendRequest): { events: ThreadRunEvent[]; done: Promise<ThreadRunEvent[]> } {
  const events: ThreadRunEvent[] = [];
  const done = new Promise<ThreadRunEvent[]>((resolve, reject) => {
    const reply = runs.send(send, (event) => {
      events.push(event);
      if (event.kind === 'done') resolve(events);
    });
    if (!reply.ok) reject(new Error(reply.error));
  });
  return { events, done };
}

const texts = (events: readonly ThreadRunEvent[]): string[] => events.flatMap((event) => (event.kind === 'text' ? [event.text] : []));

/** Until the fake said it is working. */
const working = (events: readonly ThreadRunEvent[]): Promise<void> => expect.poll(() => texts(events)).toContain('Working.');

const freshDir = (): string => mkdtempSync(join(root, 'userdata-'));

describe('"Send now" into a running Claude Code turn', () => {
  it('writes the words to the running agent, which takes them into the same turn, and the run ends at its result', async () => {
    rmSync(join(cwd, 'closed'), { force: true });
    const runs = new ThreadRuns({ env: env() });
    const { events, done } = start(runs, request('work'));
    await working(events);
    expect(runs.steer({ threadId: 's1', text: 'use the grid' })).toEqual({ ok: true });
    const all = await done;
    expect(texts(all)).toEqual(['Working.', 'Heard: use the grid']);
    expect(all.filter((event) => event.kind === 'done')).toEqual([expect.objectContaining({ ok: true })]);
    // The result left nothing waiting: Harbor closed stdin and the agent exited on its own.
    await expect.poll(() => runs.isRunning('s1')).toBe(false);
    expect(existsSync(join(cwd, 'closed'))).toBe(true);
  });

  it('keeps the run going when the words come after the turn ended, until the turn that takes them in ends', async () => {
    const runs = new ThreadRuns({ env: env() });
    const { events, done } = start(runs, request('two turns'));
    await working(events);
    expect(runs.steer({ threadId: 's1', text: 'and the footer' })).toEqual({ ok: true });
    const all = await done;
    expect(texts(all)).toEqual(['Working.', 'Next turn: and the footer']);
    // One done, after the second turn, never after the first.
    expect(all.filter((event) => event.kind === 'done')).toHaveLength(1);
    expect(all.at(-1)).toMatchObject({ kind: 'done', ok: true });
  });

  it('goes by `queued_turn_count` on a Claude Code that lists no uuids', async () => {
    const runs = new ThreadRuns({ env: env() });
    const { events, done } = start(runs, request('old cli'));
    await working(events);
    expect(runs.steer({ threadId: 's1', text: 'the header too' })).toEqual({ ok: true });
    const all = await done;
    expect(texts(all)).toEqual(['Working.', 'Next turn: the header too']);
    expect(all.filter((event) => event.kind === 'done')).toHaveLength(1);
  });

  it('still stops at once, and then turns "Send now" away so the page sends it as the next turn', async () => {
    const runs = new ThreadRuns({ env: env(), killGraceMs: 200 });
    const { events, done } = start(runs, request('hang'));
    await working(events);
    expect(runs.stop('s1')).toEqual({ ok: true });
    expect((await done).at(-1)).toMatchObject({ kind: 'done', ok: false, error: STOPPED });
    expect(runs.steer({ threadId: 's1', text: 'too late' })).toEqual({ ok: false, error: ANSWER_ENDED, live: false });
    await runs.waitForExit('s1');
    expect(runs.isRunning('s1')).toBe(false);
  });

  it('answers `live: false` for an agent that reads its message once, for no run, and for bad words', async () => {
    const runs = new ThreadRuns({ env: env(), killGraceMs: 200 });
    expect(runs.steer({ threadId: 'nothing', text: 'hi' })).toEqual({ ok: false, error: ANSWER_ENDED, live: false });
    const { events, done } = start(runs, request('look', { id: 'c1', vendor: 'codex' }));
    await working(events);
    expect(runs.steer({ threadId: 'c1', text: 'hi' })).toEqual({ ok: false, error: notLive('codex'), live: false });
    expect(notLive('codex')).toBe('Codex cannot take a message while it works, so Harbor sends it as the next turn.');
    expect(runs.steer({ threadId: 'c1', text: '   ' })).toMatchObject({ ok: false, live: false });
    expect(runs.steer({ threadId: 'c1', text: 'x'.repeat(20_001) })).toMatchObject({ ok: false, live: false });
    expect(runs.steer(null)).toMatchObject({ ok: false, live: false });
    runs.stopAll();
    await done;
  });
});

describe('the Claude plan limits a run reports', () => {
  const five = { label: '5-hour limit', usedPercent: 42, windowMinutes: 300, resetsAt: new Date(FIVE_RESET * 1000).toISOString() };
  const week = { label: 'Weekly limit', usedPercent: 83, windowMinutes: 10_080, resetsAt: new Date(WEEK_RESET * 1000).toISOString() };

  it('reads the init and rate_limit lines, and never shows them as words', () => {
    expect(readStreamLine(JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'none' }))).toEqual([
      { kind: 'account', apiKeySource: 'none' },
    ]);
    expect(readStreamLine(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }))).toEqual([
      { kind: 'rate-limit', info: { status: 'allowed' } },
    ]);
    expect(readStreamLine(JSON.stringify({ type: 'result', is_error: false, user_message_uuids: ['a'], queued_turn_count: 0 }))).toEqual([
      { kind: 'done', ok: true, consumed: ['a'], queued: 0 },
    ]);
  });

  it('keeps the newest reading, says it in the run, and finds it again after a restart', async () => {
    const file = join(freshDir(), 'agent-plans.json');
    const runs = new ThreadRuns({ env: env(), plans: new AgentPlans(file, () => new Date('2026-12-11T10:00:00Z')) });
    const all = await start(runs, request('quick')).done;
    const plans = all.flatMap((event) => (event.kind === 'agent-plan' ? [event.plan] : []));
    expect(plans.at(-1)).toEqual({ vendor: 'claude', billing: 'subscription', limits: [five, week], at: '2026-12-11T10:00:00.000Z' });
    // Never words in the chat.
    expect(texts(all)).toEqual(['Done.']);
    expect(runs.agentPlan('claude')).toEqual(plans.at(-1));
    expect(runs.agentPlan('codex')).toBeNull();
    // A new app reads it back from its own folder.
    expect(new AgentPlans(file).get('claude')).toEqual(plans.at(-1));
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveLength(1);
  });

  it('names an API key "api" and drops the windows it does not have', () => {
    const plans = new AgentPlans(null);
    plans.noteRateLimit('claude', { unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: FIVE_RESET } } });
    expect(plans.noteBilling('claude', 'api')).toMatchObject({ billing: 'api', limits: [] });
    // The same sign-in again changes nothing.
    expect(plans.noteBilling('claude', 'api')).toBeNull();
    expect(claudeBillingOf('ANTHROPIC_API_KEY', {})).toBe('api');
    expect(claudeBillingOf('/login managed key', {})).toBe('api');
    expect(claudeBillingOf('apiKeyHelper', {})).toBe('api');
    expect(claudeBillingOf('none', {})).toBe('subscription');
    // `none` on Bedrock, Vertex or Foundry is the cloud account, per token.
    expect(claudeBillingOf('none', { CLAUDE_CODE_USE_BEDROCK: '1' })).toBe('api');
    expect(claudeBillingOf('temporary', {})).toBeNull();
  });

  it('lays one window over the ones known before when the event names only the limiting one', () => {
    expect(claudeLimitsOf({ rateLimitType: 'seven_day', utilization: 0.9, resetsAt: WEEK_RESET }, [five])).toEqual([
      five,
      { ...week, usedPercent: 90 },
    ]);
    expect(claudeLimitsOf({ rateLimitType: 'five_hour', utilization: 1.04, resetsAt: FIVE_RESET }, [])).toEqual([{ ...five, usedPercent: 104 }]);
    // A window Harbor does not show, or none at all, says nothing.
    expect(claudeLimitsOf({ rateLimitType: 'seven_day_opus', utilization: 0.5 }, [five])).toBeNull();
    expect(claudeLimitsOf({ status: 'allowed' }, [])).toBeNull();
    expect(claudeLimitsOf('no', [])).toBeNull();
  });

  it('starts empty from a file it cannot read', () => {
    const file = join(freshDir(), 'agent-plans.json');
    writeFileSync(file, '{not json');
    expect(new AgentPlans(file).get('claude')).toBeNull();
    writeFileSync(file, JSON.stringify([{ vendor: 'claude', billing: 'maybe', limits: [], at: 'x' }]));
    expect(new AgentPlans(file).get('claude')).toBeNull();
  });

  it('an API-key run says "api" first, from its init line', async () => {
    const runs = new ThreadRuns({ env: env(), plans: new AgentPlans(null) });
    const { events, done } = start(runs, request('key work'));
    await working(events);
    runs.steer({ threadId: 's1', text: 'ok' });
    await done;
    // The init line came first ("api"); the fake's windows then mean a plan, as only a plan has them.
    const plans = events.flatMap((event) => (event.kind === 'agent-plan' ? [event.plan] : []));
    expect(plans[0]).toMatchObject({ billing: 'api', limits: [] });
  });
});

describe('the bridge', () => {
  it('has a channel for "Send now" and for the plan, and main answers both', () => {
    expect(CHANNELS.threadSteer).toBe('harbor:thread-steer');
    expect(CHANNELS.agentPlan).toBe('harbor:agent-plan');
    expect(mainCapabilities()).toEqual(expect.arrayContaining(['threadSteer', 'agentPlan']));
  });
});
