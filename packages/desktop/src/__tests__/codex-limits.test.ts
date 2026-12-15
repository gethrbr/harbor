import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { codexPlanFromDisk, lastLimitsIn, newerPlan, newestRollouts } from '../codex-limits.js';

import type { AgentPlanUsage } from '../bridge.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codex-limits-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const tokenCount = (timestamp: string, rateLimits: unknown): string =>
  JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: rateLimits } });

const MAIN = {
  limit_id: 'codex',
  primary: { used_percent: 42, window_minutes: 300, resets_at: 1_900_000_000 },
  secondary: { used_percent: 12.5, window_minutes: 10080, resets_at: 1_900_500_000 },
};

/** Writes a rollout under `sessions/<day>` and sets its time, so "newest" is known. */
function rollout(day: string, name: string, lines: readonly string[], mtimeSeconds: number): string {
  const dir = join(home, 'sessions', ...day.split('/'));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-${name}.jsonl`);
  writeFileSync(path, `${lines.join('\n')}\n`);
  utimesSync(path, mtimeSeconds, mtimeSeconds);
  return path;
}

describe('newestRollouts', () => {
  it('walks the newest day first, and the newest file first within a day', () => {
    const old = rollout('2026/11/30', 'a', ['{}'], 1000);
    const early = rollout('2026/12/02', 'b', ['{}'], 2000);
    const late = rollout('2026/12/02', 'c', ['{}'], 3000);
    expect(newestRollouts(join(home, 'sessions'))).toEqual([late, early, old]);
  });

  it('stops at the limit, and answers none for a missing folder', () => {
    rollout('2026/12/01', 'a', ['{}'], 1000);
    rollout('2026/12/01', 'b', ['{}'], 2000);
    expect(newestRollouts(join(home, 'sessions'), 1)).toHaveLength(1);
    expect(newestRollouts(join(home, 'nowhere'))).toEqual([]);
  });
});

describe('lastLimitsIn', () => {
  it('reads the last main reading, both windows', () => {
    const path = rollout('2026/12/01', 'a', [
      tokenCount('2026-12-01T10:00:00.000Z', { ...MAIN, primary: { ...MAIN.primary, used_percent: 5 } }),
      tokenCount('2026-12-01T11:00:00.000Z', MAIN),
    ], 1000);
    const found = lastLimitsIn(path);
    expect(found?.at).toBe('2026-12-01T11:00:00.000Z');
    expect(found?.limits.map((limit) => limit.usedPercent)).toEqual([42, 12.5]);
    expect(found?.limits[0]?.resetsAt).toBe(new Date(1_900_000_000 * 1000).toISOString());
  });

  it('skips a per-model reading, a reading with no windows, and broken lines', () => {
    const path = rollout('2026/12/01', 'a', [
      tokenCount('2026-12-01T10:00:00.000Z', MAIN),
      '{"type":"token_count", cut in half',
      tokenCount('2026-12-01T12:00:00.000Z', { ...MAIN, limit_id: 'gpt-5-codex-mini' }),
      tokenCount('2026-12-01T13:00:00.000Z', { limit_id: 'codex', primary: null, secondary: null }),
    ], 1000);
    expect(lastLimitsIn(path)?.at).toBe('2026-12-01T10:00:00.000Z');
  });

  it('answers null for a rollout with no reading', () => {
    const path = rollout('2026/12/01', 'a', ['{"type":"turn_context"}'], 1000);
    expect(lastLimitsIn(path)).toBeNull();
  });
});

describe('codexPlanFromDisk', () => {
  it('passes over newer rollouts with no reading', () => {
    rollout('2026/12/01', 'with', [tokenCount('2026-12-01T11:00:00.000Z', MAIN)], 1000);
    rollout('2026/12/03', 'without', ['{"type":"turn_context"}'], 3000);
    const plan = codexPlanFromDisk(home);
    expect(plan).toMatchObject({ vendor: 'codex', billing: 'subscription', at: '2026-12-01T11:00:00.000Z' });
    expect(plan?.limits).toHaveLength(2);
  });

  it('answers null when Codex never wrote a reading', () => {
    expect(codexPlanFromDisk(home)).toBeNull();
  });
});

describe('newerPlan', () => {
  const plan = (at: string): AgentPlanUsage => ({ vendor: 'codex', billing: 'subscription', limits: [], at });

  it('keeps the newer one, and either when the other is missing', () => {
    const older = plan('2026-12-01T00:00:00.000Z');
    const newer = plan('2026-12-02T00:00:00.000Z');
    expect(newerPlan(older, newer)).toBe(newer);
    expect(newerPlan(newer, older)).toBe(newer);
    expect(newerPlan(null, older)).toBe(older);
    expect(newerPlan(older, null)).toBe(older);
    expect(newerPlan(null, null)).toBeNull();
  });
});
