// A run's end read as a usage limit or not (limit-end.ts), per agent, from the words
// each agent ends with and from Claude Code's own `rate_limit_event`.
import { describe, expect, it } from 'vitest';

import type { AgentPlanUsage } from '../bridge.js';
import { fakeLimitEnd, isRejected, limitEndOf, saysLimit } from '../limit-end.js';

const NOW = new Date('2026-12-15T13:00:00.000Z');

const plan = (limits: AgentPlanUsage['limits']): AgentPlanUsage => ({ vendor: 'claude', billing: 'subscription', limits, at: NOW.toISOString() });

describe('limitEndOf, per agent', () => {
  it('Claude Code: the old end line, with its reset in Unix seconds', () => {
    expect(limitEndOf('claude', 'Claude AI usage limit reached|1765900800', undefined, null, NOW)).toEqual({
      vendor: 'claude',
      resetsAt: '2025-12-16T16:00:00.000Z',
    });
  });

  it("Claude Code: \"You've hit your limit\", the reset and window from the newest reading", () => {
    const reading = plan([
      { label: '5-hour limit', usedPercent: 100, windowMinutes: 300, resetsAt: '2026-12-15T15:40:00.000Z' },
      { label: 'Weekly limit', usedPercent: 41, windowMinutes: 10080, resetsAt: '2026-12-18T09:00:00.000Z' },
    ]);
    expect(limitEndOf('claude', "You've hit your limit · resets 4:40pm (Europe/London)", undefined, reading, NOW)).toEqual({
      vendor: 'claude',
      resetsAt: '2026-12-15T15:40:00.000Z',
      label: '5-hour limit',
    });
  });

  it('Claude Code: a rejected rate_limit_event says so whatever the words', () => {
    const info = { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1765900800, utilization: 1.02 };
    expect(limitEndOf('claude', 'Claude Code stopped: error_during_execution.', info, null, NOW)).toEqual({
      vendor: 'claude',
      resetsAt: '2025-12-16T16:00:00.000Z',
      label: '5-hour limit',
    });
  });

  it('Claude Code: a rejected window with overage still allowed is not the end', () => {
    const info = { status: 'rejected', overageStatus: 'allowed', rateLimitType: 'five_hour' };
    expect(isRejected(info)).toBe(false);
    expect(limitEndOf('claude', 'Claude Code stopped: error_during_execution.', info, null, NOW)).toBeNull();
    expect(isRejected({ status: 'rejected', overageStatus: 'rejected' })).toBe(true);
    expect(isRejected({ status: 'allowed_warning' })).toBe(false);
  });

  it('Codex: the usage limit line and a 429 after retries', () => {
    expect(
      limitEndOf(
        'codex',
        "You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again in 2 hours 5 minutes.",
        undefined,
        null,
        NOW
      )
    ).toEqual({ vendor: 'codex' });
    expect(limitEndOf('codex', 'stream error: exceeded retry limit, last status: 429 Too Many Requests', undefined, null, NOW)).toEqual({ vendor: 'codex' });
  });

  it('Gemini CLI: quota and RESOURCE_EXHAUSTED', () => {
    expect(
      limitEndOf(
        'gemini',
        "Quota exceeded for quota metric 'Gemini 2.5 Pro Requests' and limit 'Gemini 2.5 Pro Requests per day per user per tier'",
        undefined,
        null,
        NOW
      )
    ).toEqual({ vendor: 'gemini' });
    expect(saysLimit('[API Error: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}]')).toBe(true);
    expect(saysLimit('You have exhausted your daily quota on this model.')).toBe(true);
  });

  it('Cursor, Copilot and OpenCode', () => {
    expect(limitEndOf('cursor', "You've hit your usage limit for this billing cycle.", undefined, null, NOW)).toEqual({ vendor: 'cursor' });
    expect(saysLimit('Sorry, you have been rate-limited. Please wait a moment before trying again.')).toBe(true);
    expect(limitEndOf('copilot', 'You have exceeded your premium requests allowance for this month.', undefined, null, NOW)).toEqual({
      vendor: 'copilot',
    });
    expect(limitEndOf('opencode', 'AI_APICallError: Rate limit exceeded: rate_limit_error', undefined, null, NOW)).toEqual({ vendor: 'opencode' });
    expect(saysLimit('insufficient_quota: You exceeded your current quota, please check your plan and billing details.')).toBe(true);
  });
});

describe('limitEndOf, not a limit', () => {
  it.each([
    'Stopped.',
    'Claude Code printed nothing for 30 minutes, so Harbor stopped it. Send again to carry on.',
    'Context limit reached · /compact or /clear to continue',
    'Prompt is too long',
    'Codex could not start: spawn codex ENOENT',
    'stream disconnected before completion',
    '',
  ])('%s', (text) => {
    expect(limitEndOf('claude', text, { status: 'allowed' }, null, NOW)).toBeNull();
  });

  it('no words at all', () => {
    expect(limitEndOf('codex', undefined, undefined, null, NOW)).toBeNull();
  });

  it('a reading whose window has reset gives no reset time', () => {
    const reading = plan([{ label: '5-hour limit', usedPercent: 100, windowMinutes: 300, resetsAt: '2026-12-15T12:00:00.000Z' }]);
    expect(limitEndOf('claude', 'usage limit reached', undefined, reading, NOW)).toEqual({ vendor: 'claude' });
  });
});

describe('fakeLimitEnd', () => {
  it('says plainly it is a test, and resets in two hours', () => {
    const fake = fakeLimitEnd('codex', NOW);
    expect(fake.limit).toEqual({ vendor: 'codex', resetsAt: '2026-12-15T15:00:00.000Z', label: '5-hour limit' });
    expect(saysLimit(fake.error)).toBe(true);
  });
});
