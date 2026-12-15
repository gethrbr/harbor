// `harbor daily`: the once-a-day background work.
//
// There is no scheduler. The prompt hook starts this in the background at most
// once a day (`hooks/_daily.mjs`), so a machine nobody is using does nothing.
// Guardrail rules are pulled by the PreToolUse hook (`_guardrail-refresh.mjs`)
// and guardrail fires are pushed by the Stop hook (`session-capture.mjs`).
//
// Never throws, and one arm never stops the next. A failed arm is reported in
// the result and the next day tries again.

import { existsSync } from 'node:fs';

import { refreshRunnerToken } from './api.js';
import {
  isExpired,
  jwtExpiry,
  readAuth,
  resolveCredentials,
  writeAuth,
} from './auth/store.js';
import { refreshCliRelease, updateCheckOffBy } from './cli-release.js';
import type { Endpoints } from './endpoints.js';
import { installProjectOrigin } from './providers/claude.js';
import { sendRepoFacts } from './repo-facts.js';
import { readRepoRegistry } from './repos.js';
import { retireSync, syncRetired, type RetireSyncResult } from './retire-sync.js';
import { EMPTY_PAUSE, readSyncedConfig, resolveArms } from './state.js';
import { buildSyncReport, postSyncReport } from './sync-report.js';
import { describeInstallSend, sendInstallOnce, systemInstallFacts, type InstallSendResult } from './install-count.js';
import { describeUsageSend, sendUsageIfDue, systemUsageFacts, type UsageSendResult } from './telemetry.js';

/**
 * Renew the 7-day runner token when less than this is left.
 *
 * Not "when expired". The refresh endpoint takes a still-valid bearer, so an
 * expired token cannot renew itself.
 *
 * Six days, not two. This runs at most once a day, and only when an agent is
 * prompted. Two days out (the retired 15-minute job's bar) needed a prompt inside the
 * last two days, so a Friday prompt skipped and Monday found the token expired. Renewed
 * once it is a day old, a machine can go six days without a prompt.
 */
export const REFRESH_WHEN_LESS_THAN_MS = 6 * 24 * 60 * 60 * 1000;

export interface DailyArm {
  readonly kind: 'ok' | 'skipped' | 'failed';
  readonly detail: string;
}

export interface DailyRepo {
  readonly path: string;
  readonly originUrl: string;
  readonly outcome: DailyArm;
}

export interface DailyReport {
  /** The one-time cleanup, when this run was the one that did it. */
  readonly retired: RetireSyncResult | null;
  readonly credential: DailyArm;
  readonly repos: readonly DailyRepo[];
  /** The machine receipt: what feeds `/guardrails`' CLI version warning. */
  readonly report: DailyArm;
  /** The opt-in weekly anonymous count (`telemetry.ts`). Off unless the person said yes. */
  readonly usage: DailyArm;
  /** The one-time anonymous install count (`install-count.ts`), for machines set up before it. */
  readonly install: DailyArm;
  readonly release: DailyArm;
}

export interface DailyOptions {
  readonly endpoints: Endpoints;
  readonly fetchImpl?: typeof fetch;
  /** Test seam for `~`. */
  readonly home?: string;
  readonly now?: () => Date;
  /** Test seam for the cleanup's commands. */
  readonly retire?: () => Promise<RetireSyncResult>;
  /** Test seam for the weekly usage count. */
  readonly usage?: () => Promise<UsageSendResult>;
  /** Test seam for the one-time install count. */
  readonly install?: () => Promise<InstallSendResult>;
}

const ok = (detail: string): DailyArm => ({ kind: 'ok', detail });
const skipped = (detail: string): DailyArm => ({ kind: 'skipped', detail });
const failed = (detail: string): DailyArm => ({ kind: 'failed', detail });

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Rotate the runner token if it is close to expiry.
 */
async function renewCredential(
  endpoints: Endpoints,
  fetchImpl: typeof fetch | undefined,
  now: Date
): Promise<DailyArm> {
  const auth = await readAuth();
  if (!auth) return skipped('Not signed in.');
  if (isExpired(auth.runnerToken, now)) {
    return failed("This machine's credential has expired. Run `harbor login` again.");
  }
  const expiry = jwtExpiry(auth.runnerToken);
  const remaining = expiry === null ? null : expiry.getTime() - now.getTime();
  if (remaining !== null && remaining > REFRESH_WHEN_LESS_THAN_MS) {
    return skipped(`Credential good for ${Math.floor(remaining / 3_600_000)}h.`);
  }
  try {
    const rotated = await refreshRunnerToken(auth.apiUrl || endpoints.apiUrl, auth.runnerToken, fetchImpl);
    // Re-read before writing: a hook healing a 401 may have rotated and written the
    // same file while this request was in flight.
    const current = (await readAuth()) ?? auth;
    await writeAuth({ ...current, runnerToken: rotated });
    return ok('Credential renewed.');
  } catch (err) {
    return failed(message(err));
  }
}

function describeFacts(outcome: Awaited<ReturnType<typeof sendRepoFacts>>): DailyArm {
  switch (outcome.kind) {
    case 'sent':
      return ok('Repo facts sent.');
    case 'unchanged':
      return ok('Repo facts unchanged.');
    case 'unsupported':
      return skipped('The server does not take repo facts for this repo.');
    default:
      return failed(outcome.message);
  }
}

/**
 * Every registered checkout this machine may talk about: its project MCP origin, and the
 * repo facts behind `/guardrails`' suggestions.
 *
 * The origin is written here, not by the hook: `~/.claude.json` is Claude Code's own
 * live file, and the hook runs inside a session. A background run once a day keeps
 * that race small.
 */
async function eachRepo(input: {
  readonly apiBase: string;
  readonly workspaceId: string;
  readonly bearerToken: string;
  readonly fetchImpl?: typeof fetch;
  readonly home?: string;
}): Promise<readonly DailyRepo[]> {
  const config = await readSyncedConfig();
  const allowlist = new Set(config?.origins ?? []);
  const pause = config?.pause ?? EMPTY_PAUSE;
  const out: DailyRepo[] = [];

  for (const entry of await readRepoRegistry()) {
    const base = { path: entry.path, originUrl: entry.originUrl };
    // A removed worktree stays in `repos.json`, so it is skipped rather than
    // failing the run.
    if (!existsSync(entry.path)) {
      out.push({ ...base, outcome: skipped('Checkout is gone.') });
      continue;
    }
    if (!allowlist.has(entry.originUrl)) {
      out.push({ ...base, outcome: skipped("Not in this machine's allowlist.") });
      continue;
    }
    if (!resolveArms(pause, entry.originUrl).recall) {
      out.push({ ...base, outcome: skipped('Paused.') });
      continue;
    }
    try {
      await installProjectOrigin({
        repoPath: entry.path,
        originUrl: entry.originUrl,
        ...(input.home === undefined ? {} : { home: input.home }),
      });
    } catch {
      // A nicety: a machine with no Claude install, or an unwritable config, still
      // sends its facts.
    }
    const facts = await sendRepoFacts({
      apiBase: input.apiBase,
      workspaceId: input.workspaceId,
      bearerToken: input.bearerToken,
      repoPath: entry.path,
      originUrl: entry.originUrl,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
    });
    out.push({ ...base, outcome: describeFacts(facts) });
  }
  return out;
}

async function postReport(input: {
  readonly apiBase: string;
  readonly workspaceId: string;
  readonly bearerToken: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<DailyArm> {
  try {
    const report = await buildSyncReport();
    const posted = await postSyncReport({ ...input, report });
    if (posted.kind === 'ok') return ok(`Reported harborloop ${report.cliVersion}.`);
    return posted.kind === 'unsupported'
      ? skipped('This server does not take machine reports.')
      : failed(posted.message);
  } catch (err) {
    return failed(message(err));
  }
}

/**
 * Refresh `~/.harbor/cli-release.json`, the file the prompt hook reads to say a newer
 * harborloop is out (`hooks/_upgrade.mjs`).
 */
async function checkRelease(fetchImpl: typeof fetch | undefined, now: Date): Promise<DailyArm> {
  const offBy = updateCheckOffBy();
  if (offBy !== null) return skipped(`The update check is off (${offBy}).`);
  try {
    const check = await refreshCliRelease({ now, ...(fetchImpl ? { fetchImpl } : {}) });
    switch (check.kind) {
      case 'checked':
      case 'cached':
        return ok(
          check.release.behind
            ? `${check.release.latest} available, this machine runs ${check.release.current}.`
            : `Up to date (${check.release.current}).`
        );
      case 'unknown-version':
        return skipped('This build cannot read its own version.');
      default:
        return skipped('Could not reach the npm registry.');
    }
  } catch (err) {
    return failed(message(err));
  }
}

/** The weekly count, as an arm. Its own failure is silent to the person and tried next week. */
async function sendUsage(opts: DailyOptions, now: Date): Promise<DailyArm> {
  let result: UsageSendResult;
  try {
    result = await (opts.usage ??
      (async () =>
        sendUsageIfDue({
          facts: await systemUsageFacts(),
          now,
          ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        })))();
  } catch (err) {
    result = { kind: 'failed', message: message(err) };
  }
  const detail = describeUsageSend(result);
  return result.kind === 'sent' ? ok(detail) : result.kind === 'failed' ? failed(detail) : skipped(detail);
}

/** The install count, as an arm. A failure is silent to the person and tried on the next run. */
async function sendInstall(opts: DailyOptions, now: Date): Promise<DailyArm> {
  let result: InstallSendResult;
  try {
    result = await (opts.install ??
      (async () =>
        sendInstallOnce({
          via: 'daily',
          facts: await systemInstallFacts(),
          now,
          ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        })))();
  } catch (err) {
    result = { kind: 'failed', message: message(err) };
  }
  const detail = describeInstallSend(result);
  return result.kind === 'sent' ? ok(detail) : result.kind === 'failed' ? failed(detail) : skipped(detail);
}

export async function runDaily(opts: DailyOptions): Promise<DailyReport> {
  const clock = opts.now ?? ((): Date => new Date());

  /**
   * First, and before the credential. A machine that is signed out still has
   * whatever the old sync left on it, and the old job may still be scheduled.
   */
  let retired: RetireSyncResult | null = null;
  try {
    if (!(await syncRetired())) {
      retired = await (opts.retire ??
        (() => retireSync(opts.home === undefined ? {} : { home: opts.home })))();
    }
  } catch {
    retired = null;
  }

  // Before the sign-in: a machine that is signed out still counts, and needs no token.
  const usage = await sendUsage(opts, clock());
  const install = await sendInstall(opts, clock());

  let credentials;
  try {
    credentials = await resolveCredentials();
  } catch (err) {
    const none = skipped('No usable credential.');
    return { retired, credential: failed(message(err)), repos: [], report: none, usage, install, release: none };
  }
  if (!credentials) {
    const none = skipped('Not signed in.');
    return {
      retired,
      credential: none,
      repos: [],
      report: none,
      usage,
      install,
      release: await checkRelease(opts.fetchImpl, clock()),
    };
  }

  const credential = await renewCredential(opts.endpoints, opts.fetchImpl, clock());

  // Re-read after the renewal, so the rest of the run uses the new token.
  const stored = credentials.source === 'file' ? await readAuth() : null;
  const bearer = stored?.runnerToken ?? credentials.runnerToken;
  const apiBase = stored?.apiUrl ?? opts.endpoints.apiUrl;
  const call = {
    apiBase,
    workspaceId: credentials.workspaceId,
    bearerToken: bearer,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  };

  const repos = await eachRepo({ ...call, ...(opts.home === undefined ? {} : { home: opts.home }) });
  const report = await postReport(call);
  // Last: the only arm that talks to a host outside our control (registry.npmjs.org).
  const release = await checkRelease(opts.fetchImpl, clock());

  return { retired, credential, repos, report, usage, install, release };
}

/** What `harbor daily` prints when a person runs it by hand. */
export function renderDaily(report: DailyReport): string {
  const mark = (arm: DailyArm): string =>
    arm.kind === 'ok' ? '✓' : arm.kind === 'skipped' ? '·' : '✗';
  const lines: string[] = [];
  // Only when there was something to clean up, so a machine with nothing to remove sees no line.
  if (report.retired !== null) {
    const files = report.retired.removed.length + report.retired.pointerLinesRemoved.length;
    const job = report.retired.job === 'removed';
    if (files > 0 || job) {
      const what = [job ? 'its daily job' : '', files > 0 ? `${files} file${files === 1 ? '' : 's'} it wrote` : '']
        .filter(Boolean)
        .join(' and ');
      lines.push(`✓ clean-up    removed an earlier version's file sync: ${what}`);
    }
  }
  const signIn = report.credential.kind === 'skipped' && report.credential.detail === 'Not signed in.'
    ? 'Not set up on this machine yet: run harbor local.'
    : report.credential.detail;
  lines.push(`${mark(report.credential)} sign-in     ${signIn}`);
  for (const repo of report.repos) {
    lines.push(`${mark(repo.outcome)} ${repo.path}  ${repo.outcome.detail}`);
  }
  lines.push(`${mark(report.report)} usage note  ${report.report.detail}`);
  lines.push(`${mark(report.usage)} usage count ${report.usage.detail}`);
  lines.push(`${mark(report.install)} install     ${report.install.detail}`);
  lines.push(`${mark(report.release)} new version ${report.release.detail}`);
  return lines.join('\n');
}

/** Non-zero only when an arm failed, so a script running it can tell. */
export function exitCodeForDaily(report: DailyReport): number {
  const arms = [report.credential, report.report, report.release, ...report.repos.map((r) => r.outcome)];
  return arms.some((arm) => arm.kind === 'failed') ? 1 : 0;
}
