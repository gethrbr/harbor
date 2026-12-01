// Arm in a minute: the PreToolUse hook keeps this machine's synced guardrails fresh.
//
// A guardrail a lead armed on /guardrails reaches this machine through the refresh, which
// rides the guardrail check itself. While an agent works, the rules on disk are never older
// than GUARDRAIL_REFRESH_INTERVAL_MS plus one fetch. While no agent runs, this sends nothing.
// The fetch never runs in front of the tool call, since the backend's latency would sit in
// front of every Bash call. The hook starts a copy of itself in the background and answers
// from the file it has: the command in hand is judged by the rules on disk, the next one by
// the refreshed set.
//
// Fails toward refusing less, like every other writer of this file: a refresh that did not
// get a 200 with a rule list leaves the last set where it is.

import { spawn } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { GUARDRAIL_SYNCED_PATH } from './_guardrail.mjs';
import { repoSpacesOf, rulesEditedSince, syncedFileBody } from './_guardrail-sync.mjs';
import {
  HARBOR_DIR,
  getJsonRaw,
  normalizeOriginUrl,
  readAuthHeader,
  readJsonFile,
  readSyncedConfig,
  readUsableAuth,
  writeAtomicSync,
} from './_shared.mjs';

/**
 * At most one refresh per this interval, per machine.
 *
 * Thirty seconds, chosen against the bar rather than the cost: the target is a refused
 * command on another laptop under 60 seconds from the arm, and the worst case is the interval
 * plus one fetch plus the wait for the agent's next tool call. The cost is one small GET per
 * 30 seconds of agent work, and none while nobody's agent is working.
 */
export const GUARDRAIL_REFRESH_INTERVAL_MS = 30 * 1000;

/**
 * Written BEFORE the child starts, not after it lands, for the reason `refreshSyncedOrigins`
 * gives its own stamp: a server that is down would otherwise be asked on every tool call.
 */
export const GUARDRAIL_REFRESH_STAMP_PATH = join(HARBOR_DIR, 'guardrails-refreshed-at');

/**
 * The argument that turns the hook into its own background refresh.
 *
 * An argument, not an environment variable. An environment variable is inherited by
 * everything the process starts, so one that leaked into an agent's environment would turn
 * every later PreToolUse hook into a refresh and switch the guardrails off with no error. No
 * host passes arguments to a hook, so this one can only come from `startGuardrailRefresh`.
 */
export const GUARDRAIL_REFRESH_FLAG = '--harbor-guardrail-refresh';

/** The child is in the background, so it can wait longer than a hook ever could. */
const REFRESH_TIMEOUT_MS = 10 * 1000;

/** True when this process is the background refresh rather than a hook a host started. */
export function isGuardrailRefresh(argv = process.argv) {
  return argv.includes(GUARDRAIL_REFRESH_FLAG);
}

/**
 * Whether the last refresh is old enough to start another.
 *
 * A stamp from the future (a clock moved backwards) is due, not "not yet": the price of
 * the other answer is a machine that stops refreshing until its clock catches up.
 */
export function guardrailRefreshDue(now = Date.now()) {
  try {
    const age = now - statSync(GUARDRAIL_REFRESH_STAMP_PATH).mtimeMs;
    return age < 0 || age >= GUARDRAIL_REFRESH_INTERVAL_MS;
  } catch {
    // Never refreshed from here: the first guarded tool call on this machine asks.
    return true;
  }
}

/**
 * Where to ask, and with which credential. Null when this machine holds neither.
 *
 * The runner token first, which a signed-in laptop holds and `harbor daily` renews.
 * Without one, the hooks' own bearer reads the token-scoped route. That route takes a
 * person's local MCP token and refuses any other client (`getAgentGuardrails`), and both
 * routes answer in one shape.
 */
function refreshTarget() {
  const auth = readUsableAuth();
  if (auth) {
    const base = `${auth.apiUrl.replace(/\/+$/, '')}/workspaces/${encodeURIComponent(auth.workspaceId)}/context/guardrails`;
    return {
      url: `${base}/sync?spaces=1`,
      header: `Bearer ${auth.runnerToken}`,
      workspaceId: auth.workspaceId,
    };
  }
  const header = readAuthHeader();
  const apiBase = readSyncedConfig()?.apiBase;
  if (!header || typeof apiBase !== 'string' || apiBase === '') return null;
  return {
    url: `${apiBase.replace(/\/+$/, '')}/context/guardrails?spaces=1`,
    header,
    // The hook never reads this field, so the file keeps the one it holds.
    workspaceId: readJsonFile(GUARDRAIL_SYNCED_PATH)?.workspaceId ?? '',
  };
}

/**
 * How to start this same hook again.
 *
 * The compiled binary is invoked as the hook. `~/.harbor/bin/session-toolcontext.mjs` is a
 * hardlink to it and `binary-entry.mjs` dispatches on that basename, so `process.execPath`
 * alone re-enters this file. Under node, `execPath` is node and the hook is `argv[1]`.
 */
function selfCommand() {
  // On Windows the hook may run as its `.exe` twin (`windowsHookName`). Under node there,
  // `execPath` is `node.exe`, which the name test keeps on the second line.
  const self = basename(process.execPath);
  if (self.endsWith('.mjs') || /^session-[a-z]+\.exe$/i.test(self)) return [GUARDRAIL_REFRESH_FLAG];
  return [...process.execArgv, process.argv[1], GUARDRAIL_REFRESH_FLAG];
}

/**
 * Start a background refresh when one is due. Returns whether it started one.
 *
 * Never throws and never waits: this runs in front of a tool call, and the whole point of
 * starting a child is that the call does not pay for the fetch.
 */
export function startGuardrailRefresh({ now = Date.now(), spawnImpl = spawn } = {}) {
  try {
    if (!guardrailRefreshDue(now)) return false;
    if (refreshTarget() === null) return false;
    mkdirSync(HARBOR_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(GUARDRAIL_REFRESH_STAMP_PATH, '', { encoding: 'utf8', mode: 0o600 });
    const child = spawnImpl(process.execPath, selfCommand(), {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    // A spawn that fails (a binary replaced mid-update) reports asynchronously, after this
    // hook may have answered. Unhandled, that event would crash the hook it never concerned.
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * The background half: fetch the set and write the file the hook reads.
 *
 * Returns what happened, for the tests; the process that runs it prints nothing.
 */
export async function runGuardrailRefresh() {
  const target = refreshTarget();
  if (target === null) return 'no-credential';
  const fetched = await getJsonRaw(target.url, target.header, REFRESH_TIMEOUT_MS);
  // A 404 is a backend without the route, a 401 a credential it refuses, null the network:
  // each leaves the last set in force.
  if (fetched?.status !== 200 || !Array.isArray(fetched.body?.data)) return 'kept';
  // Read before it is overwritten: rules that do not match the fingerprint Harbor wrote
  // them with were edited outside Harbor.
  const edited = rulesEditedSince(readJsonFile(GUARDRAIL_SYNCED_PATH));
  const { body } = syncedFileBody(
    target.workspaceId,
    fetched.body.data,
    repoSpacesOf(fetched.body.repoSpaces),
    normalizeOriginUrl,
    new Date().toISOString()
  );
  try {
    writeAtomicSync(GUARDRAIL_SYNCED_PATH, `${JSON.stringify(body, null, 2)}\n`);
  } catch {
    return 'kept';
  }
  if (!edited) return 'synced';
  return 'restored';
}
