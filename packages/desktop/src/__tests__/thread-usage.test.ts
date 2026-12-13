/** `parseThread` copies `harbor thread --json`'s `usage`: tokens and a cost estimate. */
import { describe, expect, it } from 'vitest';

import { parseThread } from '../harbor-cli.js';

const base = { id: 's1', vendor: 'claude', source: 'transcript', messages: [], events: [], truncated: false };
const turn = { at: '2026-12-10T09:00:00.000Z', model: 'claude-opus-5-5', input: 10, output: 20, cacheRead: 30, cacheWrite: 40, estimatedCostUsd: 0.5 };
const limit = { label: '5-hour limit', usedPercent: 42, windowMinutes: 300, resetsAt: '2026-12-11T18:10:00.000Z' };
const usage = {
  input: 10,
  output: 20,
  cacheRead: 30,
  cacheWrite: 40,
  models: ['claude-opus-5-5'],
  estimatedCostUsd: 0.5,
  pricesAsOf: '2026-12-11',
  turns: [turn],
  context: { used: 84_000, window: 200_000, model: 'claude-opus-5-5' },
  billing: 'subscription',
  limits: [limit],
};

function parse(thread: Record<string, unknown>): ReturnType<typeof parseThread> {
  return parseThread(JSON.stringify({ ok: true, thread: { ...base, ...thread } }));
}

describe('parseThread usage', () => {
  it('copies the totals, the models and each turn', () => {
    expect(parse({ usage })?.usage).toEqual(usage);
  });

  it('keeps a null cost (a model with no price) and drops a turn that is not one', () => {
    const parsed = parse({ usage: { ...usage, estimatedCostUsd: null, models: ['x', 3], turns: [turn, { ...turn, output: -1 }, 'no'] } })?.usage;
    expect(parsed?.estimatedCostUsd).toBeNull();
    expect(parsed?.models).toEqual(['x']);
    expect(parsed?.turns).toEqual([turn]);
  });

  it('is null when the CLI said null or something that is not usage, and absent from an older CLI', () => {
    expect(parse({ usage: null })?.usage).toBeNull();
    expect(parse({ usage: { ...usage, input: 'many' } })?.usage).toBeNull();
    expect(parse({ usage: { ...usage, estimatedCostUsd: -1 } })?.usage).toBeNull();
    expect(parse({})).not.toHaveProperty('usage');
  });

  it('keeps a context with an unknown window, and makes an older CLI or a bad context null', () => {
    expect(parse({ usage: { ...usage, context: { used: 5, window: null, model: null } } })?.usage?.context).toEqual({ used: 5, window: null, model: null });
    const { context: _dropped, ...older } = usage;
    expect(parse({ usage: older })?.usage?.context).toBeNull();
    expect(parse({ usage: { ...usage, context: { used: 5, window: 0, model: null } } })?.usage?.context).toBeNull();
    expect(parse({ usage: { ...usage, context: { used: -1, window: 10, model: null } } })?.usage?.context).toBeNull();
  });

  it('keeps the billing and the plan limits, and makes an older CLI or a bad value null', () => {
    expect(parse({ usage: { ...usage, billing: 'api', limits: null } })?.usage).toMatchObject({ billing: 'api', limits: null });
    const { billing: _billing, limits: _limits, ...older } = usage;
    expect(parse({ usage: older })?.usage).toMatchObject({ billing: null, limits: null });
    expect(parse({ usage: { ...usage, billing: 'free' } })?.usage?.billing).toBeNull();
    const unknown = { label: 'Usage limit', usedPercent: 7.5, windowMinutes: null, resetsAt: null };
    const bad = [{ ...limit, usedPercent: -1 }, { ...limit, windowMinutes: 0 }, { ...limit, resetsAt: 'soon' }, { ...limit, label: '' }, 'no'];
    expect(parse({ usage: { ...usage, limits: [limit, unknown, ...bad] } })?.usage?.limits).toEqual([limit, unknown]);
  });
});
