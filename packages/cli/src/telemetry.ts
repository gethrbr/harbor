// The opt-in usage count: one anonymous line a week from a machine whose person said yes.
//
// Off unless the person turns it on. It answers one question, "how many people use Harbor",
// which downloads cannot. What it sends is `UsagePayload` and nothing else; the README's
// "What Harbor sends" lists the same fields.
//
// One setting for the CLI and the app: `~/.harbor/telemetry.json`. The app never reads it
// itself; it runs `harbor telemetry status|on|off --json`, so there is one implementation.
//
// Sent from `harbor daily` (`src/daily.ts`), which the prompt hook starts in the background
// at most once a day. Nothing here runs on a hook's path, and nothing here throws.

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ensureConfigDir, writeFileAtomic } from './lock.js';
import { harborDir, recallOutcomesFile } from './paths.js';
import type { AgentId } from './providers/detect.js';

/**
 * Where the count goes: PostHog's public ingest and a project's public, write-only key.
 *
 * The key is the Harbor PostHog project's public `phc_` key: it can only add events, never
 * read them. A transformation on that project drops this event's IP and discards any
 * event not shaped exactly like `captureBody`. An empty key sends nothing (`usageTarget`).
 */
export const USAGE_PING_HOST = 'https://us.i.posthog.com';
export const USAGE_PING_KEY = 'phc_sryX4Zx6qfQ7rFKe2uyGwn2gMtEcHBFqJHqhYRxx8Zhr';

/** The PostHog event name. */
export const USAGE_EVENT = 'harbor_weekly_usage';

/** At most one send per this interval. */
export const USAGE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

/** A send waits this long, then is dropped and retried next week. */
export const USAGE_TIMEOUT_MS = 3000;

/** Where the README explains every field. The question links here. */
export const USAGE_DOCS_URL = 'https://github.com/gethrbr/harbor#what-harbor-sends';

/** The question, asked once at setup. */
export const USAGE_QUESTION = 'Send an anonymous weekly count to help Harbor?';

/** The recall outcomes that mean Harbor put its context in front of the agent. */
const HELPED_OUTCOMES = new Set(['delivered', 'delivered-delta', 'redelivered-after-compact']);

/** What `~/.harbor/telemetry.json` holds. */
export interface UsageSetting {
  readonly enabled: boolean;
  /** When the person answered, or turned it on or off. Absent: never asked. */
  readonly askedAt?: string;
  /** The random id, present only while it is on. */
  readonly id?: string;
  /** The last time a send was tried, whether or not it landed. */
  readonly lastAttemptAt?: string;
}

/** Exactly what one send carries. Adding a field here is a change to the README too. */
export interface UsagePayload {
  readonly id: string;
  readonly version: string;
  readonly os: string;
  readonly arch: string;
  readonly agents: readonly AgentId[];
  readonly sessionsHelped: number;
}

/** Why a machine sends nothing, when it does not. */
export type UsageBlock = 'env' | 'off' | 'no-key';

export const NEVER_ASKED: UsageSetting = { enabled: false };

export function usageFile(): string {
  return join(harborDir(), 'telemetry.json');
}

/** A truthy-looking env value: anything but empty, `0`, `false`, `off`, `no`. */
function envSaysYes(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  return value !== '' && !['0', 'false', 'off', 'no'].includes(value);
}

/**
 * The env variable that turns the count off on this run, or null. Always wins over the
 * stored answer: `HARBOR_TELEMETRY=0` (or false, off, no) and the shared `DO_NOT_TRACK=1`.
 */
export function envOptOut(env: NodeJS.ProcessEnv = process.env): string | null {
  const own = env['HARBOR_TELEMETRY'];
  if (own !== undefined && ['0', 'false', 'off', 'no'].includes(own.trim().toLowerCase())) {
    return 'HARBOR_TELEMETRY';
  }
  if (envSaysYes(env['DO_NOT_TRACK'])) return 'DO_NOT_TRACK';
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The stored answer. A missing or broken file is off and never asked. */
export async function readUsageSetting(path: string = usageFile()): Promise<UsageSetting> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return NEVER_ASKED;
  }
  if (!isRecord(parsed)) return NEVER_ASKED;
  const text = (key: string): string | undefined =>
    typeof parsed[key] === 'string' && parsed[key] !== '' ? parsed[key] : undefined;
  const askedAt = text('askedAt');
  const id = text('id');
  const lastAttemptAt = text('lastAttemptAt');
  // Only a literal `true` with an id is on: a hand-edited file never opts anyone in.
  const enabled = parsed['enabled'] === true && id !== undefined;
  return {
    enabled,
    ...(askedAt ? { askedAt } : {}),
    ...(enabled && id ? { id } : {}),
    ...(lastAttemptAt ? { lastAttemptAt } : {}),
  };
}

async function writeUsageSetting(setting: UsageSetting, path: string = usageFile()): Promise<void> {
  await ensureConfigDir(harborDir());
  await writeFileAtomic(path, `${JSON.stringify(setting, null, 2)}\n`);
}

/**
 * Turn the count on or off, as the person said. On keeps an existing id or makes one; off
 * forgets the id, so a later "on" counts as a new machine and nothing links the two.
 */
export async function setUsage(
  enabled: boolean,
  now: Date = new Date(),
  path: string = usageFile()
): Promise<UsageSetting> {
  const current = await readUsageSetting(path);
  const setting: UsageSetting = enabled
    ? {
        enabled: true,
        askedAt: now.toISOString(),
        id: current.id ?? randomUUID(),
        ...(current.lastAttemptAt ? { lastAttemptAt: current.lastAttemptAt } : {}),
      }
    : { enabled: false, askedAt: now.toISOString() };
  await writeUsageSetting(setting, path);
  return setting;
}

/**
 * Whether setup may ask the question now: never asked, a person at a terminal, and nothing
 * saying no already. CI, a test runner, `--json` and an env opt-out never see it.
 */
export function shouldAskUsage(input: {
  readonly setting: UsageSetting;
  readonly interactive: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): boolean {
  const env = input.env ?? process.env;
  if (input.setting.askedAt !== undefined) return false;
  if (!input.interactive) return false;
  if (envSaysYes(env['CI']) || env['VITEST'] !== undefined || env['NODE_ENV'] === 'test') return false;
  return envOptOut(env) === null;
}

/** The two lines above the `[y/N]`. */
export function usageQuestionLead(): string {
  return `Harbor can count its users with one anonymous line a week: a random id, the version and OS, which agents are connected, and how many sessions it helped. Nothing else. ${USAGE_DOCS_URL}`;
}

/** When the next send is due: now when it never tried, else a week after the last try. */
export function nextUsageAt(setting: UsageSetting, now: Date): Date {
  if (setting.lastAttemptAt === undefined) return now;
  const last = Date.parse(setting.lastAttemptAt);
  // A stamp from the future (a clock moved back) or an unreadable one: due now.
  if (Number.isNaN(last) || last > now.getTime() + 60_000) return now;
  const next = last + USAGE_INTERVAL_MS;
  return new Date(Math.max(next, now.getTime()));
}

export function usageDue(setting: UsageSetting, now: Date): boolean {
  return nextUsageAt(setting, now).getTime() <= now.getTime();
}

/**
 * How many sessions Harbor put its context in front of in the week before `now`: distinct
 * session ids with a delivered outcome. The log is capped, so this can undercount, never over.
 */
export async function countSessionsHelped(
  now: Date,
  path: string = recallOutcomesFile()
): Promise<number> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return 0;
  }
  const since = now.getTime() - USAGE_INTERVAL_MS;
  const sessions = new Set<string>();
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row)) continue;
    const { sessionId, outcome, at } = row;
    if (typeof sessionId !== 'string' || sessionId === '') continue;
    if (typeof outcome !== 'string' || !HELPED_OUTCOMES.has(outcome)) continue;
    const when = typeof at === 'string' ? Date.parse(at) : Number.NaN;
    if (Number.isNaN(when) || when < since || when > now.getTime()) continue;
    sessions.add(sessionId);
  }
  return sessions.size;
}

/** The payload, built from exactly its six fields. */
export function buildUsagePayload(input: {
  readonly id: string;
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  readonly agents: readonly AgentId[];
  readonly sessionsHelped: number;
}): UsagePayload {
  return {
    id: input.id,
    version: input.version,
    os: input.platform,
    arch: input.arch,
    agents: [...new Set(input.agents)].sort(),
    sessionsHelped: Math.max(0, Math.floor(input.sessionsHelped)),
  };
}

/** The address and key, or null when this build has no key and so sends nothing. */
export function usageTarget(
  host: string = USAGE_PING_HOST,
  key: string = USAGE_PING_KEY
): { readonly url: string; readonly key: string } | null {
  if (host === '' || key === '') return null;
  return { url: `${host.replace(/\/+$/, '')}/i/v0/e/`, key };
}

/** The body PostHog's capture endpoint takes, for one payload. */
export function captureBody(payload: UsagePayload, key: string): Record<string, unknown> {
  return {
    api_key: key,
    event: USAGE_EVENT,
    distinct_id: payload.id,
    properties: {
      version: payload.version,
      os: payload.os,
      arch: payload.arch,
      agents: payload.agents,
      sessions_helped: payload.sessionsHelped,
      // No person profile and no location lookup: a count, not a user.
      $process_person_profile: false,
      $geoip_disable: true,
    },
  };
}

/** What the machine would send next, and when, or why it sends nothing. */
export interface UsageStatus {
  readonly enabled: boolean;
  readonly asked: boolean;
  /** Why nothing goes, or null when it will. */
  readonly blockedBy: UsageBlock | null;
  /** The env variable that turned it off, when `blockedBy` is `env`. */
  readonly envVariable: string | null;
  /** The exact payload of the next send, when it is on. */
  readonly next: UsagePayload | null;
  /** When the next send is due, as ISO, when it is on. */
  readonly nextAt: string | null;
  readonly lastAttemptAt: string | null;
  readonly destination: string | null;
  readonly file: string;
}

/** What the payload is built from: injected so tests never read this Mac's agents. */
export interface UsageFacts {
  readonly version: () => Promise<string>;
  readonly agents: () => Promise<readonly AgentId[]>;
  readonly sessionsHelped: (now: Date) => Promise<number>;
  readonly platform: string;
  readonly arch: string;
}

/** The real facts: this CLI's version, the agents carrying Harbor's hooks, the recall log. */
export async function systemUsageFacts(): Promise<UsageFacts> {
  const { readCliVersion } = await import('./machine.js');
  const { hookedAgents } = await import('./providers/registration.js');
  return {
    version: readCliVersion,
    agents: () => hookedAgents(),
    sessionsHelped: (now) => countSessionsHelped(now),
    platform: process.platform,
    arch: process.arch,
  };
}

export async function usageStatus(input: {
  readonly facts: UsageFacts;
  readonly now?: Date;
  readonly env?: NodeJS.ProcessEnv;
  readonly path?: string;
  readonly target?: { readonly url: string; readonly key: string } | null;
}): Promise<UsageStatus> {
  const now = input.now ?? new Date();
  const path = input.path ?? usageFile();
  const setting = await readUsageSetting(path);
  const envVariable = envOptOut(input.env ?? process.env);
  const target = input.target === undefined ? usageTarget() : input.target;
  const blockedBy: UsageBlock | null =
    envVariable !== null ? 'env' : !setting.enabled ? 'off' : target === null ? 'no-key' : null;
  const id = setting.enabled && envVariable === null ? setting.id : undefined;
  const on = id !== undefined;
  const next = id !== undefined
    ? buildUsagePayload({
        id,
        version: await input.facts.version(),
        platform: input.facts.platform,
        arch: input.facts.arch,
        agents: await input.facts.agents(),
        sessionsHelped: await input.facts.sessionsHelped(now),
      })
    : null;
  return {
    enabled: setting.enabled,
    asked: setting.askedAt !== undefined,
    blockedBy,
    envVariable,
    next,
    nextAt: on ? nextUsageAt(setting, now).toISOString() : null,
    lastAttemptAt: setting.lastAttemptAt ?? null,
    destination: target === null ? null : target.url,
    file: path,
  };
}

/** How one weekly try ended, for `harbor daily`'s report. */
export type UsageSendResult =
  | { readonly kind: 'sent' }
  | { readonly kind: 'skipped'; readonly why: 'env' | 'off' | 'no-key' | 'not-due' }
  | { readonly kind: 'failed'; readonly message: string };

/**
 * The weekly send. Writes the attempt stamp before sending, so a failure waits a week. Never
 * throws, and gives up after `USAGE_TIMEOUT_MS`.
 */
export async function sendUsageIfDue(input: {
  readonly facts: UsageFacts;
  readonly now?: Date;
  readonly env?: NodeJS.ProcessEnv;
  readonly path?: string;
  readonly target?: { readonly url: string; readonly key: string } | null;
  readonly fetchImpl?: typeof fetch;
}): Promise<UsageSendResult> {
  try {
    const now = input.now ?? new Date();
    const path = input.path ?? usageFile();
    if (envOptOut(input.env ?? process.env) !== null) return { kind: 'skipped', why: 'env' };
    const setting = await readUsageSetting(path);
    if (!setting.enabled || setting.id === undefined) return { kind: 'skipped', why: 'off' };
    const target = input.target === undefined ? usageTarget() : input.target;
    if (target === null) return { kind: 'skipped', why: 'no-key' };
    if (!usageDue(setting, now)) return { kind: 'skipped', why: 'not-due' };

    await writeUsageSetting({ ...setting, lastAttemptAt: now.toISOString() }, path);
    const payload = buildUsagePayload({
      id: setting.id,
      version: await input.facts.version(),
      platform: input.facts.platform,
      arch: input.facts.arch,
      agents: await input.facts.agents(),
      sessionsHelped: await input.facts.sessionsHelped(now),
    });
    const response = await (input.fetchImpl ?? fetch)(target.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(captureBody(payload, target.key)),
      signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
    });
    return response.ok ? { kind: 'sent' } : { kind: 'failed', message: `The count was refused (${response.status}).` };
  } catch (err) {
    return { kind: 'failed', message: err instanceof Error ? err.message : String(err) };
  }
}

/** `harbor telemetry status` for a person. */
export function renderUsageStatus(status: UsageStatus): string {
  const lines: string[] = [];
  if (status.blockedBy === 'env') {
    lines.push(`Usage count: off on this run, because ${status.envVariable} is set. Nothing is sent.`);
  } else if (!status.enabled) {
    lines.push(
      status.asked
        ? 'Usage count: off. Nothing is sent. To turn it on: harbor telemetry on'
        : 'Usage count: off (never asked). Nothing is sent. To turn it on: harbor telemetry on'
    );
  } else {
    lines.push('Usage count: on. To turn it off: harbor telemetry off');
  }
  if (status.next !== null) {
    lines.push('', 'What the next count sends, exactly:', JSON.stringify(status.next, null, 2));
    if (status.blockedBy === 'no-key') {
      lines.push('', 'This build has no address to send to, so nothing goes yet.');
    } else {
      lines.push('', `When: ${status.nextAt ?? 'now'}, from harbor daily, at most once a week.`);
      lines.push(`Where: ${status.destination ?? ''}`);
    }
  }
  lines.push('', `What each field means: ${USAGE_DOCS_URL}`);
  return lines.join('\n');
}

/** What `harbor daily` prints on its usage line. */
export function describeUsageSend(result: UsageSendResult): string {
  switch (result.kind) {
    case 'sent':
      return 'Sent this week\'s anonymous count.';
    case 'failed':
      return `Could not send this week's count: ${result.message} It tries again next week.`;
    default:
      return {
        env: 'Off on this run (an env variable says so).',
        off: 'Off. Nothing sent.',
        'no-key': 'On, but this build has no address to send to.',
        'not-due': 'Already sent this week.',
      }[result.why];
  }
}
