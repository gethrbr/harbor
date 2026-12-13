// The person's Claude plan as Claude Code last reported it on this computer: how it
// signs in, and how much of the plan's 5-hour and weekly limits is used.
//
// Claude Code's transcripts carry neither (cli/src/agent-billing.ts), but a run Harbor
// starts with `--output-format stream-json` does. Checked against the 2.1.337 binary's
// own message schema (its `SDKSystemMessage` and `SDKRateLimitEvent`):
//
// - `{"type":"system","subtype":"init","apiKeySource":...}`: where the credential came
//   from. `ANTHROPIC_API_KEY`, `apiKeyHelper` and `/login managed key` are API keys;
//   `none` is "no API key in use, e.g. claude.ai OAuth login, a bearer token, or a
//   third-party cloud provider" (the schema's own words), so `none` is the plan only
//   when no Bedrock, Vertex or Foundry switch is set.
// - `{"type":"rate_limit_event","rate_limit_info":{...}}`, "emitted when rate limit info
//   changes": `status`, and for the window that limits now `rateLimitType` (`five_hour`,
//   `seven_day`, ...), `utilization` and `resetsAt`. `unifiedWindows.five_hour` and
//   `.seven_day`, when there, carry every window at once. `utilization` is a fraction
//   (usually 0 to 1, above 1 past the cap) and `resetsAt` is Unix seconds. Windows are
//   "always absent for API-key, Bedrock, and Vertex sessions", so one means the plan.
//
// The newest reading is kept in memory and in a small JSON file in the app's own
// folder (`userData`), so it is there after a restart. One per agent per computer: the
// plan is the person's, not a chat's.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { AgentPlanUsage, PlanLimit, ThreadBilling } from './bridge.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** The windows Harbor shows, by Claude Code's name for them. */
const WINDOWS = {
  five_hour: { label: '5-hour limit', windowMinutes: 5 * 60 },
  seven_day: { label: 'Weekly limit', windowMinutes: 7 * 24 * 60 },
} as const;

type WindowName = keyof typeof WINDOWS;

const WINDOW_ORDER: readonly WindowName[] = ['five_hour', 'seven_day'];

/** Third-party clouds bill the cloud account per token, though `apiKeySource` says `none`. */
const THIRD_PARTY_SWITCHES = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];

/** How a Claude Code run paid, from its init line's `apiKeySource`; null when it cannot be told. */
export function claudeBillingOf(apiKeySource: unknown, env: NodeJS.ProcessEnv): ThreadBilling | null {
  if (apiKeySource === 'ANTHROPIC_API_KEY' || apiKeySource === 'apiKeyHelper' || apiKeySource === '/login managed key') return 'api';
  if (apiKeySource !== 'none') return null;
  return THIRD_PARTY_SWITCHES.some((name) => (env[name] ?? '').trim() !== '') ? 'api' : 'subscription';
}

/** One window as Harbor shows it, from a fraction used and a reset in Unix seconds. */
function windowLimit(name: WindowName, utilization: unknown, resetsAt: unknown): PlanLimit | null {
  if (!finite(utilization) || utilization < 0) return null;
  const { label, windowMinutes } = WINDOWS[name];
  return {
    label,
    usedPercent: Math.round(utilization * 1000) / 10,
    windowMinutes,
    resetsAt: finite(resetsAt) && resetsAt > 0 ? new Date(resetsAt * 1000).toISOString() : null,
  };
}

const isWindowName = (value: unknown): value is WindowName => value === 'five_hour' || value === 'seven_day';

/**
 * The windows one `rate_limit_info` says, laid over the ones known before: every window
 * from `unifiedWindows` when it is there, else the one window the event is about. Null
 * when the event says nothing Harbor shows.
 */
export function claudeLimitsOf(info: unknown, before: readonly PlanLimit[]): PlanLimit[] | null {
  if (!isObject(info)) return null;
  const found = new Map<WindowName, PlanLimit>();
  const unified = info['unifiedWindows'];
  if (isObject(unified)) {
    for (const name of WINDOW_ORDER) {
      const window = unified[name];
      const limit = isObject(window) ? windowLimit(name, window['utilization'], window['resetsAt']) : null;
      if (limit !== null) found.set(name, limit);
    }
  }
  const type = info['rateLimitType'];
  if (found.size === 0 && isWindowName(type)) {
    const limit = windowLimit(type, info['utilization'], info['resetsAt']);
    if (limit !== null) found.set(type, limit);
  }
  if (found.size === 0) return null;
  return WINDOW_ORDER.flatMap((name) => {
    const fresh = found.get(name);
    if (fresh !== undefined) return [fresh];
    const kept = before.find((limit) => limit.label === WINDOWS[name].label);
    return kept === undefined ? [] : [kept];
  });
}

const isBilling = (value: unknown): value is ThreadBilling => value === 'subscription' || value === 'api';

function isPlanLimit(value: unknown): value is PlanLimit {
  return (
    isObject(value) &&
    typeof value['label'] === 'string' &&
    finite(value['usedPercent']) &&
    (value['windowMinutes'] === null || finite(value['windowMinutes'])) &&
    (value['resetsAt'] === null || typeof value['resetsAt'] === 'string')
  );
}

/** A kept reading, or null when the file holds something else. */
function readUsage(value: unknown): AgentPlanUsage | null {
  if (!isObject(value) || typeof value['vendor'] !== 'string' || typeof value['at'] !== 'string') return null;
  const billing = value['billing'];
  const limits = value['limits'];
  if (billing !== null && !isBilling(billing)) return null;
  if (!Array.isArray(limits) || !limits.every(isPlanLimit)) return null;
  return { vendor: value['vendor'], billing, limits, at: value['at'] };
}

/** The newest plan reading per agent: in memory, and in `file` when one is given. */
export class AgentPlans {
  private readonly byVendor = new Map<string, AgentPlanUsage>();

  constructor(
    private readonly file: string | null = null,
    private readonly now: () => Date = () => new Date()
  ) {
    if (file === null) return;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      for (const each of Array.isArray(parsed) ? parsed : []) {
        const usage = readUsage(each);
        if (usage !== null) this.byVendor.set(usage.vendor, usage);
      }
    } catch {
      // No file yet, or one Harbor cannot read: start empty.
    }
  }

  /** The newest reading for one agent, or null when none was seen. */
  get(vendor: unknown): AgentPlanUsage | null {
    return typeof vendor === 'string' ? (this.byVendor.get(vendor) ?? null) : null;
  }

  /** A run said how it signs in. Answers the reading when it changed, else null. */
  noteBilling(vendor: string, billing: ThreadBilling | null): AgentPlanUsage | null {
    if (billing === null) return null;
    const before = this.get(vendor);
    if (before?.billing === billing) return null;
    // A key and a plan's windows do not go together: an API key clears them.
    return this.keep({ vendor, billing, limits: billing === 'api' ? [] : (before?.limits ?? []), at: this.now().toISOString() });
  }

  /** A run's `rate_limit_info`. Answers the reading when it changed, else null. */
  noteRateLimit(vendor: string, info: unknown): AgentPlanUsage | null {
    const before = this.get(vendor);
    const limits = claudeLimitsOf(info, before?.limits ?? []);
    if (limits === null) return null;
    // Only a plan sign-in gets these windows.
    return this.keep({ vendor, billing: 'subscription', limits, at: this.now().toISOString() });
  }

  private keep(usage: AgentPlanUsage): AgentPlanUsage {
    this.byVendor.set(usage.vendor, usage);
    if (this.file !== null) {
      try {
        mkdirSync(dirname(this.file), { recursive: true });
        const next = `${this.file}.next`;
        writeFileSync(next, `${JSON.stringify([...this.byVendor.values()], null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        renameSync(next, this.file);
      } catch {
        // Best-effort: the reading still stands for this session.
      }
    }
    return usage;
  }
}
