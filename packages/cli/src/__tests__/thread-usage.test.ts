/**
 * `harbor thread <id>`'s `usage`: the tokens a chat used and a cost estimate, from
 * Claude Code transcripts and Codex rollouts. Fixture lines only; the end-to-end case
 * runs in scratch folders (`_isolate-home.ts` moves HOME first, and the test points
 * HARBOR_HOME, CLAUDE_CONFIG_DIR and CODEX_HOME at its own).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { billingFiles } from '../agent-billing.js';
import { contextLine, limitLines, renderThread, runThread, tokensLabel, usageFromCodexLines, usageFromLines, usageLine } from '../commands/thread.js';
import { claudeContextWindow } from '../model-context.js';
import { modelPrice, PRICES_AS_OF } from '../model-prices.js';

const T = (minute: number): string => new Date(Date.UTC(2026, 11, 10, 9, minute)).toISOString();

function prompt(text: string, minute: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'user', timestamp: T(minute), message: { role: 'user', content: text }, ...extra });
}

interface ReplyUsage {
  input?: number;
  output?: number;
  read?: number;
  write?: number;
  write1h?: number;
}

function reply(id: string, model: string, minute: number, usage: ReplyUsage, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: T(minute),
    message: {
      id,
      model,
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: usage.input ?? 0,
        output_tokens: usage.output ?? 0,
        cache_read_input_tokens: usage.read ?? 0,
        cache_creation_input_tokens: usage.write ?? 0,
        cache_creation: { ephemeral_1h_input_tokens: usage.write1h ?? 0, ephemeral_5m_input_tokens: (usage.write ?? 0) - (usage.write1h ?? 0) },
      },
    },
    ...extra,
  });
}

describe('usageFromLines (Claude Code)', () => {
  it('counts a reply written over several lines once, by its message id', async () => {
    const usage = await usageFromLines([
      prompt('fix the bug', 0),
      reply('msg_a', 'claude-opus-5-5', 1, { input: 10, output: 5, read: 1000, write: 200 }),
      reply('msg_a', 'claude-opus-5-5', 1, { input: 10, output: 40, read: 1000, write: 200 }),
      reply('msg_a', 'claude-opus-5-5', 1, { input: 10, output: 40, read: 1000, write: 200 }),
      reply('msg_b', 'claude-opus-5-5', 2, { input: 3, output: 60, read: 1200, write: 0 }),
    ]);
    expect(usage).toMatchObject({ input: 13, output: 100, cacheRead: 2200, cacheWrite: 200, models: ['claude-opus-5-5'], pricesAsOf: PRICES_AS_OF });
    expect(usage?.turns).toHaveLength(1);
  });

  it('prices input, output, cache reads and both cache writes, and splits turns at typed prompts', async () => {
    const usage = await usageFromLines([
      prompt('one', 0),
      reply('m1', 'claude-opus-5-5', 1, { input: 1_000_000, output: 1_000_000 }),
      // A tool result goes back on a user line: not a new turn.
      JSON.stringify({ type: 'user', timestamp: T(2), message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } }),
      reply('m2', 'claude-opus-5-5', 3, { read: 1_000_000, write: 2_000_000, write1h: 1_000_000 }),
      prompt('two', 10),
      reply('m3', 'claude-sonnet-5-5', 11, { output: 1_000_000 }),
    ]);
    // Opus 5.5: $4 in, $20 out, $0.20 read, $5 5-minute write, $8 1-hour write.
    expect(usage?.turns).toEqual([
      { at: T(0), model: 'claude-opus-5-5', input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 2_000_000, estimatedCostUsd: 4 + 20 + 0.2 + 5 + 8 },
      { at: T(10), model: 'claude-sonnet-5-5', input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0, estimatedCostUsd: 10 },
    ]);
    expect(usage?.estimatedCostUsd).toBeCloseTo(47.2, 6);
    expect(usage?.models).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
  });

  it('gives tokens but no cost when a model has no price, and leaves the synthetic reply out', async () => {
    const usage = await usageFromLines([
      prompt('hi', 0),
      reply('m1', 'claude-opus-5-5', 1, { input: 100, output: 100 }),
      reply('m2', 'claude-someday-9', 2, { input: 100, output: 100 }),
      reply('m3', '<synthetic>', 3, { input: 999, output: 999 }),
    ]);
    expect(usage).toMatchObject({ input: 200, output: 200, estimatedCostUsd: null, models: ['claude-opus-5-5', 'claude-someday-9'] });
    expect(usage?.turns[0]?.estimatedCostUsd).toBeNull();
  });

  it('adds subagents by time to the turn they ran in', async () => {
    const usage = await usageFromLines(
      [prompt('one', 0), reply('m1', 'claude-opus-5-5', 1, { output: 10 }), prompt('two', 10), reply('m2', 'claude-opus-5-5', 11, { output: 10 })],
      [[reply('s1', 'claude-haiku-5-5', 5, { output: 7 }, { isSidechain: true }), 'not json']]
    );
    expect(usage?.turns.map((turn) => turn.output)).toEqual([17, 10]);
  });

  it('is null when nothing carries usage', async () => {
    expect(await usageFromLines([prompt('hi', 0), 'not json'])).toBeNull();
  });

  it("gives the context as the last main reply's whole prompt, not a sum, and leaves subagents out", async () => {
    const usage = await usageFromLines(
      [
        prompt('one', 0),
        reply('m1', 'claude-haiku-4-5', 1, { input: 5, output: 300, read: 40_000, write: 2_000 }),
        reply('m2', 'claude-haiku-4-5', 2, { input: 7, output: 900, read: 42_000, write: 1_000 }),
        reply('m2', 'claude-haiku-4-5', 2, { input: 7, output: 1_200, read: 42_000, write: 1_000 }),
        // An older-style subagent line in the main file runs in its own context.
        reply('side', 'claude-haiku-4-5', 3, { input: 150_000 }, { isSidechain: true }),
      ],
      [[reply('s1', 'claude-haiku-4-5', 4, { input: 190_000 }, { isSidechain: true })]]
    );
    // Output is not counted: Claude Code's own figure is the prompt alone.
    expect(usage?.context).toEqual({ used: 43_007, window: 200_000, model: 'claude-haiku-4-5' });
  });

  it('takes a 1M window from the table, the [1m] suffix, or a prompt too big for 200K', async () => {
    const opus = await usageFromLines([prompt('hi', 0), reply('m1', 'claude-opus-5-5', 1, { input: 2, read: 84_000 })]);
    expect(opus?.context).toEqual({ used: 84_002, window: 1_000_000, model: 'claude-opus-5-5' });
    expect(claudeContextWindow('claude-haiku-4-5-20251001')).toBe(200_000);
    expect(claudeContextWindow('claude-sonnet-4-5[1m]')).toBe(1_000_000);
    expect(claudeContextWindow('claude-sonnet-4-5')).toBe(200_000);
    expect(claudeContextWindow('claude-sonnet-4-5', 250_000)).toBe(1_000_000);
    expect(claudeContextWindow('gpt-6-sol')).toBeNull();
    expect(claudeContextWindow(null)).toBeNull();
    // A compaction later in the chat: the meter drops with it.
    const compacted = await usageFromLines([
      prompt('hi', 0),
      reply('m1', 'claude-sonnet-4-5', 1, { read: 230_000 }),
      reply('m2', 'claude-sonnet-4-5', 2, { input: 20_000 }),
    ]);
    expect(compacted?.context).toEqual({ used: 20_000, window: 1_000_000, model: 'claude-sonnet-4-5' });
  });
});

function codexLine(type: string, payload: Record<string, unknown>, minute: number): string {
  return JSON.stringify({ timestamp: T(minute), type, payload });
}

function codexTotal(input: number, cached: number, output: number, minute: number): string {
  return codexLine(
    'event_msg',
    { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output } } },
    minute
  );
}

function codexPrompt(text: string, minute: number): string {
  return codexLine('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }, minute);
}

describe('usageFromCodexLines', () => {
  it('takes the last running total for the chat and what it grew by for each turn', async () => {
    const usage = await usageFromCodexLines([
      codexLine('turn_context', { model: 'gpt-6-sol' }, 0),
      codexPrompt('<environment_context>cwd</environment_context>', 0),
      codexPrompt('add a test', 0),
      codexLine('event_msg', { type: 'token_count', info: null }, 0),
      codexTotal(20_000, 0, 100, 1),
      codexTotal(40_000, 20_000, 160, 2),
      codexLine('turn_context', { model: 'gpt-6-sol' }, 5),
      codexPrompt('now run it', 5),
      codexTotal(70_000, 38_000, 200, 6),
    ]);
    // The cached input is inside input_tokens: uncached = 70,000 - 38,000.
    expect(usage).toMatchObject({ input: 32_000, cacheRead: 38_000, output: 200, models: ['gpt-6-sol'] });
    expect(usage?.turns.map((turn) => [turn.at, turn.input, turn.cacheRead, turn.output])).toEqual([
      [T(0), 20_000, 20_000, 160],
      [T(5), 12_000, 18_000, 40],
    ]);
    // gpt-6-sol: $2 in, $0.20 cached, $10 out.
    expect(usage?.estimatedCostUsd).toBeCloseTo((32_000 * 2 + 38_000 * 0.2 + 200 * 10) / 1_000_000, 6);
  });

  it('starts over when the running total goes down, and has no cost without a model', async () => {
    const usage = await usageFromCodexLines([codexPrompt('go', 0), codexTotal(1000, 0, 10, 1), codexTotal(300, 0, 5, 2)]);
    expect(usage).toMatchObject({ input: 1300, output: 15, models: [], estimatedCostUsd: null });
    expect(usage?.turns[0]?.model).toBeNull();
  });

  it('is null with no count', async () => {
    expect(await usageFromCodexLines([codexPrompt('go', 0)])).toBeNull();
  });

  it("gives the context as the last call's total against the rollout's own window", async () => {
    // The shape of a real Codex rollout's token_count event.
    const count = (total: number, last: number, cached: number, output: number, window?: number): string =>
      codexLine(
        'event_msg',
        {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: total, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: total + output },
            last_token_usage: { input_tokens: last, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: last + output },
            last_usage_includes_reasoning: true,
            ...(window === undefined ? {} : { model_context_window: window }),
          },
        },
        1
      );
    const usage = await usageFromCodexLines([codexLine('turn_context', { model: 'gpt-6-luna' }, 0), codexPrompt('go', 0), count(20_156, 20_156, 0, 98, 258_400), count(40_550, 20_394, 20_096, 65, 258_400)]);
    expect(usage?.context).toEqual({ used: 20_459, window: 258_400, model: 'gpt-6-luna' });
    const noWindow = await usageFromCodexLines([codexPrompt('go', 0), count(1_000, 1_000, 0, 10)]);
    expect(noWindow?.context).toEqual({ used: 1_010, window: null, model: null });
    // An older rollout with no last_token_usage: no context.
    expect((await usageFromCodexLines([codexPrompt('go', 0), codexTotal(1000, 0, 10, 1)]))?.context).toBeNull();
  });
});

describe('prices and words', () => {
  it('prices a dated snapshot as its family and guesses nothing else', () => {
    expect(modelPrice('claude-haiku-4-5-20251001')).toEqual(modelPrice('claude-haiku-4-5'));
    expect(modelPrice('claude-opus-5-5-fast')).toBeNull();
    expect(modelPrice(null)).toBeNull();
  });

  it('says tokens and cost the way a person reads them, cost always an estimate', () => {
    expect([tokensLabel(950), tokensLabel(1_200), tokensLabel(48_000), tokensLabel(1_234_567)]).toEqual(['950', '1.2K', '48K', '1.2M']);
    const base = { input: 100_000, output: 48_000, cacheRead: 1_100_000, cacheWrite: 0, models: ['claude-opus-5-5'], pricesAsOf: PRICES_AS_OF, turns: [], context: null, billing: null, limits: null };
    expect(usageLine({ ...base, estimatedCostUsd: 3.4, billing: 'api' })).toBe('Used 1.2M tokens in (1.1M read from cache, 0 written), 48K out; about $3.40, estimate.');
    // Unknown billing: the figure is a list-price equivalent, and says so.
    expect(usageLine({ ...base, estimatedCostUsd: 3.4 })).toBe('Used 1.2M tokens in (1.1M read from cache, 0 written), 48K out; about $3.40 at API prices, estimate.');
    // On a plan: no dollar figure at all.
    expect(usageLine({ ...base, estimatedCostUsd: 3.4, billing: 'subscription' })).toBe(
      'Used 1.2M tokens in (1.1M read from cache, 0 written), 48K out; on your plan, not billed per token.'
    );
    // A window that has reset since says nothing now.
    const limit = { label: '5-hour limit', usedPercent: 41.6, windowMinutes: 300, resetsAt: '2026-12-11T18:10:00.000Z' };
    expect(limitLines({ ...base, estimatedCostUsd: null, limits: [limit] }, Date.parse('2026-12-11T17:00:00Z'))).toEqual(['5-hour limit: 42% used, resets 2026-12-11 18:10 UTC.']);
    expect(limitLines({ ...base, estimatedCostUsd: null, limits: [limit] }, Date.parse('2026-12-11T19:00:00Z'))).toEqual([]);
    expect(usageLine({ ...base, estimatedCostUsd: null })).toContain('no price for this model here');
    expect(contextLine({ used: 84_000, window: 200_000, model: 'claude-haiku-4-5' })).toBe('Context: 84K of 200K tokens (42%).');
    expect(contextLine({ used: 84_000, window: null, model: null })).toBeNull();
  });
});

describe('runThread usage', () => {
  let home: string;
  let claude: string;
  let codex: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'harbor-usage-'));
    claude = mkdtempSync(join(tmpdir(), 'harbor-usage-claude-'));
    codex = mkdtempSync(join(tmpdir(), 'harbor-usage-codex-'));
    vi.stubEnv('HARBOR_HOME', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
    vi.stubEnv('CODEX_HOME', codex);
    // No sign-in in the scratch folders and no key: billing is unknown unless a test says otherwise.
    for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) vi.stubEnv(name, '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of [home, claude, codex]) rmSync(dir, { recursive: true, force: true });
  });

  it('reads a Claude Code chat and its subagents, and says it in the terminal', async () => {
    const folder = join(claude, 'projects', '-repo');
    mkdirSync(join(folder, 's1', 'subagents'), { recursive: true });
    writeFileSync(join(folder, 's1.jsonl'), [prompt('fix it', 0), reply('m1', 'claude-opus-5-5', 1, { input: 1000, output: 500 })].join('\n'));
    writeFileSync(join(folder, 's1', 'subagents', 'agent-x.jsonl'), reply('m2', 'claude-opus-5-5', 2, { output: 500 }, { isSidechain: true }));
    const result = await runThread('s1');
    expect(result.thread.usage).toMatchObject({ input: 1000, output: 1000, estimatedCostUsd: (1000 * 4 + 1000 * 20) / 1_000_000 });
    expect(renderThread(result).split('\n').slice(-2)).toEqual(['Used 1K tokens in, 1K out; about $0.02 at API prices, estimate.', 'Context: 1K of 1M tokens (0%).']);
  });

  it('reads a Codex rollout', async () => {
    const day = join(codex, 'sessions', '2026', '12', '10');
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, 'rollout-2026-12-10T09-00-00-c1.jsonl'), [codexLine('turn_context', { model: 'gpt-6-luna' }, 0), codexPrompt('hi', 0), codexTotal(500, 0, 50, 1)].join('\n'));
    const { thread } = await runThread('c1');
    expect(thread.vendor).toBe('codex');
    expect(thread.usage).toMatchObject({ input: 500, output: 50, models: ['gpt-6-luna'], billing: null, limits: null });
  });

  it("says a Codex chat ran on the plan from its rollout's rate limits, and shows the limits in the terminal", async () => {
    const day = join(codex, 'sessions', '2026', '12', '10');
    mkdirSync(day, { recursive: true });
    const resets = Date.UTC(2099, 0, 1, 18, 10) / 1000;
    // The shape of codex-rs `TokenCountEvent.rate_limits` (`RateLimitSnapshot`).
    const rateLimits = {
      limit_id: 'codex',
      limit_name: null,
      primary: { used_percent: 42, window_minutes: 300, resets_at: resets },
      secondary: { used_percent: 18, window_minutes: 10080, resets_at: resets + 86_400 },
      credits: { has_credits: false, unlimited: false, balance: null },
      plan_type: 'pro',
    };
    const count = codexLine(
      'event_msg',
      { type: 'token_count', info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 50 } }, rate_limits: rateLimits },
      1
    );
    writeFileSync(join(day, 'rollout-2026-12-10T09-00-00-c2.jsonl'), [codexLine('turn_context', { model: 'gpt-6-luna' }, 0), codexPrompt('hi', 0), count].join('\n'));
    // auth.json says API key now, but the rollout's own windows win: that chat ran on the plan.
    writeFileSync(join(codex, 'auth.json'), JSON.stringify({ auth_mode: 'apikey' }));
    const result = await runThread('c2');
    expect(result.thread.usage?.billing).toBe('subscription');
    expect(result.thread.usage?.limits).toEqual([
      { label: '5-hour limit', usedPercent: 42, windowMinutes: 300, resetsAt: '2099-01-01T18:10:00.000Z' },
      { label: 'Weekly limit', usedPercent: 18, windowMinutes: 10080, resetsAt: '2099-01-02T18:10:00.000Z' },
    ]);
    expect(renderThread(result).split('\n').slice(-3)).toEqual([
      'Used 500 tokens in, 50 out; on your plan, not billed per token.',
      '5-hour limit: 42% used, resets 2099-01-01 18:10 UTC.',
      'Weekly limit: 18% used, resets 2099-01-02 18:10 UTC.',
    ]);
  });

  it("falls back to Codex's auth.json sign-in when the rollout has no windows", async () => {
    const day = join(codex, 'sessions', '2026', '12', '10');
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, 'rollout-2026-12-10T09-00-00-c3.jsonl'), [codexPrompt('hi', 0), codexTotal(500, 0, 50, 1)].join('\n'));
    writeFileSync(join(codex, 'auth.json'), JSON.stringify({ auth_mode: 'apikey' }));
    expect((await runThread('c3')).thread.usage?.billing).toBe('api');
    writeFileSync(join(codex, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt' }));
    expect((await runThread('c3')).thread.usage?.billing).toBe('subscription');
  });

  it('says a Claude Code chat is on the plan when Claude Code is signed in to claude.ai with no key', async () => {
    const folder = join(claude, 'projects', '-repo');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 's2.jsonl'), [prompt('fix it', 0), reply('m1', 'claude-opus-5-5', 1, { input: 1000, output: 500 })].join('\n'));
    writeFileSync(billingFiles().claudeConfig, JSON.stringify({ oauthAccount: { accountUuid: 'a' } }));
    const result = await runThread('s2');
    expect(result.thread.usage).toMatchObject({ billing: 'subscription', limits: null });
    expect(renderThread(result)).toContain('on your plan, not billed per token');
    // A key in the environment too: which one the chat used cannot be told.
    vi.stubEnv('ANTHROPIC_API_KEY', 'set');
    expect((await runThread('s2')).thread.usage?.billing).toBeNull();
  });
});
