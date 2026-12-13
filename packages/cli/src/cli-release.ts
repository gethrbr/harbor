// "Update available!" - how a machine finds out its CLI is behind.
//
// The daily job (`daily.ts`, started in the background by the prompt hook) polls
// the npm registry. The hook itself does not: it runs on the prompt path inside
// an 8-second budget. The backend does not either, so a CLI release needs no
// backend deploy.
//
// Everything here fails soft. A registry that is down, rate-limiting, or
// returning something unexpected costs nothing and never degrades recall.
//

import { readFile } from 'node:fs/promises';

import { apiRequest } from './api.js';
import { CLI_PACKAGE } from './cli-package.js';
import { isCompiledBinary } from './build-info.js';
import { classifyInstall } from './install-kind.js';
import { ensureConfigDir, writeFileAtomic } from './lock.js';
import { readCliVersion } from './machine.js';
import { cliReleaseFile, harborDir, hooksLinkedFromFile } from './paths.js';
import { printable } from './printable.js';

/** The dist-tag document. Small, public, cacheable, no auth. */
const NPM_LATEST_URL = `https://registry.npmjs.org/${CLI_PACKAGE}/latest`;

const OFF_WORDS = ['0', 'false', 'off', 'no'];

/**
 * The env variable that turned the daily update check off, or null when it is on:
 * `HARBOR_UPDATE_CHECK=off` (or `0`, `false`, `no`), or the shared `DO_NOT_TRACK=1`
 * (any value but empty, `0`, `false`, `off`, `no`). `HARBOR_TELEMETRY` is the usage
 * count's own switch and leaves this check alone. Only the daily job's own check
 * obeys it; `harbor update` and `harbor doctor` ask npm because the person ran them.
 */
export function updateCheckOffBy(env: NodeJS.ProcessEnv = process.env): 'HARBOR_UPDATE_CHECK' | 'DO_NOT_TRACK' | null {
  const own = env['HARBOR_UPDATE_CHECK']?.trim().toLowerCase();
  if (own !== undefined && OFF_WORDS.includes(own)) return 'HARBOR_UPDATE_CHECK';
  const dnt = env['DO_NOT_TRACK']?.trim().toLowerCase();
  if (dnt !== undefined && dnt !== '' && !OFF_WORDS.includes(dnt)) return 'DO_NOT_TRACK';
  return null;
}

/** Whether the daily update check is off (`updateCheckOffBy`). */
export function updateCheckOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return updateCheckOffBy(env) !== null;
}

/** Registry lookups are cheap but not free; a machine asks four times a day. */
export const RELEASE_TTL_MS = 6 * 60 * 60 * 1000;

/** Short, because this runs inside a tick that has real work to do after it. */
const FETCH_TIMEOUT_MS = 5_000;

/**
 * The fallback update command, for a machine `update` cannot act on itself.
 *
 * `@latest` rather than a bare name, so an installed global copy is not re-run
 * at its own version. `init` is idempotent and copies fresh hooks into the
 * Harbor bin directory.
 *
 * It is only half an update, which is why it is the fallback: under `npx` the
 * hooks are wired to a binary in a throwaway cache and the `harbor` on PATH is
 * left as it was. `harbor update` does both halves, so `upgradeCommandFor`
 * prefers it wherever it can work.
 */
export const UPGRADE_COMMAND = `npx ${CLI_PACKAGE}@latest init`;

/**
 * What to tell THIS machine to run.
 *
 * Resolved at write time, not read time, because the reader is
 * `hooks/_upgrade.mjs`, which prints `release.command` and must not be doing
 * this. It is also why naming `harbor update` here is safe on old machines: the
 * string is composed by the CLI that wrote the file, so only a version that has
 * the verb can ever name it.
 */
export function upgradeCommandFor(
  execPath: string,
  compiled: boolean,
  linkedFrom: string | null = null
): string {
  // A hook, and the daily job it starts, run as a hardlink in `~/.harbor/bin`,
  // which classifies as `unknown`. Without the binary `init` linked from, every
  // npm machine was told the npx form, which is only half an update.
  const kind = classifyInstall(execPath, compiled);
  const install = kind === 'unknown' && linkedFrom !== null ? classifyInstall(linkedFrom, compiled) : kind;
  // Every other install kind either has nothing to replace (`npx`), is replaced
  // by something else (`source`), or is unrecognised, and for all of
  // them the npx form is the one that works without knowing anything.
  return install === 'npm' ? 'harbor update' : UPGRADE_COMMAND;
}

/** {@link hooksLinkedFromFile}, or `null` when no compiled `init` wrote it. */
async function readHooksLinkedFrom(): Promise<string | null> {
  const raw = await readFile(hooksLinkedFromFile(), 'utf8').catch(() => '');
  return raw.trim() === '' ? null : raw.trim();
}

export interface CliRelease {
  /** The version the registry serves under the `latest` dist-tag. */
  readonly latest: string;
  /** This machine's version at the moment of the check. */
  readonly current: string;
  /** `current < latest`. The verdict, computed once, here. */
  readonly behind: boolean;
  /** What to run. Carried in the file so the hook never composes copy. */
  readonly command: string;
  /** ISO. Drives the TTL, and tells support how fresh the answer is. */
  readonly checkedAt: string;
}

/**
 * Compare two versions the way npm's `latest` tag is actually used here.
 *
 * Not a semver implementation. It compares dot-separated numbers left to right
 * and treats a prerelease suffix as older than its release (`0.2.0-beta.1` <
 * `0.2.0`). Anything non-numeric compares as `0`, so a garbage version is behind
 * everything rather than ahead of it.
 *
 * @returns negative when `a` is older, 0 when equal, positive when `a` is newer.
 */
export function compareVersions(a: string, b: string): number {
  const [coreA = '', preA = ''] = a.trim().split('-', 2);
  const [coreB = '', preB = ''] = b.trim().split('-', 2);
  const partsA = coreA.split('.');
  const partsB = coreB.split('.');
  const width = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < width; i += 1) {
    const numA = Number.parseInt(partsA[i] ?? '0', 10);
    const numB = Number.parseInt(partsB[i] ?? '0', 10);
    const left = Number.isFinite(numA) ? numA : 0;
    const right = Number.isFinite(numB) ? numB : 0;
    if (left !== right) return left - right;
  }
  // Equal cores. A prerelease loses to the release; two prereleases compare as
  // strings, which is right for `beta.1` vs `beta.2` and close enough for the
  // rest, because nothing downstream branches on the difference between two
  // prereleases of the same version.
  if (preA === preB) return 0;
  if (preA === '') return 1;
  if (preB === '') return -1;
  return preA < preB ? -1 : 1;
}

/**
 * The registry's `latest`, or `null` if it could not be read for any reason.
 *
 * Never throws. A version check is the lowest-value thing a tick does and it
 * runs before work that matters.
 */
export async function fetchLatestVersion(fetchImpl?: typeof fetch): Promise<string | null> {
  try {
    const body = await apiRequest<{ version?: unknown }>(NPM_LATEST_URL, {
      timeoutMs: FETCH_TIMEOUT_MS,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
    // Printed by `update`, `daily` and the prompt hook's line, so it comes in clean.
    const version = typeof body?.version === 'string' ? printable(body.version) : '';
    return version !== '' ? version : null;
  } catch {
    return null;
  }
}

/** The last verdict the daily job wrote, or `null` when there is none to read. */
export async function readCliRelease(): Promise<CliRelease | null> {
  let raw: string;
  try {
    raw = await readFile(cliReleaseFile(), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed.latest !== 'string' || typeof parsed.current !== 'string') return null;
    return {
      // A file an older release wrote is cleaned on the way back in, too.
      latest: printable(parsed.latest),
      current: parsed.current,
      behind: parsed.behind === true,
      command: typeof parsed.command === 'string' ? parsed.command : UPGRADE_COMMAND,
      checkedAt: typeof parsed.checkedAt === 'string' ? parsed.checkedAt : '',
    };
  } catch {
    return null;
  }
}

/**
 * Mark the stored verdict current when THIS binary is at least the release it
 * names, as the hooks are installed from it.
 *
 * The prompt hook names a newer release on every prompt while the verdict says
 * behind, and `harbor update` ends by running the new binary's `init`. Without
 * this, a machine that just updated would be told to update until the daily job
 * next asked npm. No network: the verdict already names the release, and this
 * binary knows its own version. Never throws.
 */
export async function settleCliRelease(): Promise<void> {
  try {
    const stored = await readCliRelease();
    if (stored === null || !stored.behind) return;
    const current = await readCliVersion();
    if (current === 'unknown' || compareVersions(current, stored.latest) < 0) return;
    const settled: CliRelease = { ...stored, current, behind: false };
    await writeFileAtomic(cliReleaseFile(), `${JSON.stringify(settled, null, 2)}\n`);
  } catch {
    // The daily job writes a fresh verdict anyway; losing this costs a day of
    // notices, never an install.
  }
}

export type ReleaseCheck =
  /** Asked the registry and wrote a fresh verdict. */
  | { readonly kind: 'checked'; readonly release: CliRelease }
  /** The stored verdict is inside the TTL; nothing to do. */
  | { readonly kind: 'cached'; readonly release: CliRelease }
  /** Registry unreachable or unreadable. Any previous verdict is left alone. */
  | { readonly kind: 'unreachable' }
  /** This CLI cannot say what version it is, so it cannot be behind one. */
  | { readonly kind: 'unknown-version' };

export interface RefreshOptions {
  readonly now?: Date;
  readonly ttlMs?: number;
  readonly fetchImpl?: typeof fetch;
  /** Skip the TTL. `doctor` asks the live question; the daily job does not. */
  readonly force?: boolean;
}

/**
 * Refresh `~/.harbor/cli-release.json` if it is stale, and return the verdict.
 *
 * Writes the ANSWER rather than the input. Everything downstream is a
 * `.mjs` hook or a status line that should not be doing version arithmetic, so
 * the comparison happens once, here, where it is typed and tested.
 */
export async function refreshCliRelease(opts: RefreshOptions = {}): Promise<ReleaseCheck> {
  const now = opts.now ?? new Date();
  const ttlMs = opts.ttlMs ?? RELEASE_TTL_MS;

  const stored = await readCliRelease();
  if (!opts.force && stored && stored.checkedAt !== '') {
    const age = now.getTime() - Date.parse(stored.checkedAt);
    // A `checkedAt` in the future (a clock that moved) reads as age < 0 and is
    // treated as fresh rather than as a reason to hammer the registry.
    if (Number.isFinite(age) && age < ttlMs) return { kind: 'cached', release: stored };
  }

  const current = await readCliVersion();
  // `readCliVersion` answers `'unknown'` when it cannot find its own
  // package.json. Comparing that to a real version would make every such machine
  // permanently "behind" and print a notice forever.
  if (current === 'unknown') return { kind: 'unknown-version' };

  const latest = await fetchLatestVersion(opts.fetchImpl);
  if (latest === null) return { kind: 'unreachable' };

  const release: CliRelease = {
    latest,
    current,
    behind: compareVersions(current, latest) < 0,
    command: upgradeCommandFor(process.execPath, isCompiledBinary(), await readHooksLinkedFrom()),
    checkedAt: now.toISOString(),
  };
  await ensureConfigDir(harborDir());
  await writeFileAtomic(cliReleaseFile(), `${JSON.stringify(release, null, 2)}\n`);
  return { kind: 'checked', release };
}
