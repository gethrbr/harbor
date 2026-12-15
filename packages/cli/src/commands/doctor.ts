// `harbor doctor`: turns each silent failure of the loop (a dead token, an
// unbound repo, a hook that cannot resolve) into a printed sentence.
//
// Rules it is written against:
//   - It can say no. Every check has a real failing branch, exercised by
//     `src/__tests__/doctor.test.ts`.
//   - A paused repo is not a problem. It renders `⏸ paused, on purpose`.
//
// The second block, `Recall · Fit · Attribution · Contributed`, is the loop
// numbers. They are computed server-side and every one carries a denominator.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  claudeManagedSettingsPath,
  claudeSandboxVerdict,
  codexSandboxVerdict,
} from '../agent-sandbox.js';
import { ApiError, fetchLoopMetrics, type LoopMetrics } from '../api.js';
import {
  decodeJwtClaims,
  jwtExpiry,
  readAuth,
} from '../auth/store.js';
// @ts-expect-error - a plain `.mjs` with no types. Imported rather than reimplemented
// so `doctor` reports what the HOOK would do, not a second opinion about it.
// `../../hooks/`, not `../hooks/`: this resolves to the package-root `hooks/`
// directory from BOTH `src/commands/` and `dist/commands/`. `tsc` does not copy
// `.mjs` into `dist`, so `../hooks/` compiles and then fails at runtime.
// Kept on one line. Wrapping it puts the `@ts-expect-error` above on
// `import {` instead of on the specifier, and tsc then reports the directive
// itself as unused while the untyped import goes unsuppressed.
// prettier-ignore
import { GUARDRAIL_RULES_PATH, GUARDRAIL_SYNCED_PATH, allRules, effectiveCandidates, loadRules, spaceRulesFor } from '../../hooks/_guardrail.mjs';
// The same rule the Stop hook uses to decide an old Cursor dropped the note
// Imported for the reason above. One line.
// @ts-expect-error: a plain `.mjs` with no types, imported for its one rule.
// prettier-ignore
import { OLD_CURSOR_NOTICE, cursorDropsNotes } from '../../hooks/_spoken-rule.mjs';
import { RECALL_REFUSED_FIX } from '../edition-words.js';
import { isLocalEndpoint, type Endpoints } from '../endpoints.js';
import { issueUrlFor, reportLine, type FailedCheck } from '../issue-link.js';
import { localAppAnswers } from '../local-app-ready.js';
import { CLI_PACKAGE } from '../cli-package.js';
import { refreshCliRelease } from '../cli-release.js';
import { hookScriptsAreCurrent } from '../install-hooks.js';
import { OUTSIDE_REPOS_ORIGIN, displayOrigin, effectiveOrigin, gitRoot, isHomeFolder, repoOrigin } from '../origin.js';
import { SCOPE_SOURCE, readClaudeMcpScopes, readOtherHarborCheck, type ClaudeMcpScopes } from '../other-harbor.js';
import { outsideReposCheck, outsideReposFix } from '../outside-repos.js';
import {
  displayPath,
  harborDir,
  hooksBinDir,
  recallOutcomesFile,
  syncedOriginsFile,
} from '../paths.js';
import * as claude from '../providers/claude.js';
import * as codex from '../providers/codex.js';
import { askCodexHookTrust, type CodexProbeHost } from '../providers/codex-trust.js';
import * as copilot from '../providers/copilot.js';
import * as cursor from '../providers/cursor.js';
import { detectAgents, type AgentId, type AgentPresence } from '../providers/detect.js';
import * as antigravity from '../providers/antigravity.js';
import * as gemini from '../providers/gemini.js';
import * as opencode from '../providers/opencode.js';
import {
  CODEX_FEATURE_BY_EVENT,
  COPILOT_FEATURE_BY_EVENT,
  CURSOR_FEATURE_BY_EVENT,
  GEMINI_FEATURE_BY_EVENT,
  RECEIPT_GAP,
  describePartialHooks,
  joinWords,
} from '../providers/hook-coverage.js';
import { detectOtherAgents, otherAgentChecks } from '../providers/other-agents.js';
import { anyMcpServerRegistered } from '../providers/registration.js';
import { AGENT_LABEL } from '../providers/surfaces.js';
import { NOT_SET_UP_FIX, ratio, relativeTime, renderChecks, type Check } from '../render.js';
import {
  readSyncedConfigWithHealth,
  resolveArms,
  type SyncedConfig,
} from '../state.js';

export interface DoctorOptions {
  readonly cwd: string;
  readonly endpoints: Endpoints;
  /** Skip the network entirely - the plumbing block still answers. */
  readonly offline?: boolean;
  readonly windowDays?: number;
  readonly fetchImpl?: typeof fetch;
  /**
   * The `codex` asked to confirm a trust stamp Harbor reads as changed
   * (`askCodexHookTrust`). Absent: the one `cliHost` finds, which is what the
   * person's own Codex runs. A seam so a test never reaches this machine's Codex.
   */
  readonly codexHost?: CodexProbeHost;
  /** Test seam so a run never reads the developer's real `~/.claude/skills`. */
  readonly home?: string;
}

export interface DoctorReport {
  readonly checks: readonly Check[];
  readonly metrics: LoopMetrics | null;
}

/**
 * Days of transcripts the `Other Harbor` line reads when `--days` is not given.
 * One day of a busy machine's transcripts is hundreds of megabytes, and the
 * question it answers ("is anything going elsewhere now") is about today.
 */
const OTHER_HARBOR_DEFAULT_DAYS = 1;

/** What to run when the local app is not answering. */
export const LOCAL_APP_START_FIX =
  'start it: harbor local';

export async function localAppCheck(endpoints: Endpoints, fetchImpl?: typeof fetch): Promise<Check> {
  const origin = endpoints.webUrl.replace(/\/+$/, '');
  if (await localAppAnswers(origin, fetchImpl)) {
    return { label: 'Local app', state: 'ok', detail: `answering at ${origin}` };
  }
  return {
    label: 'Local app',
    state: 'fail',
    detail: `nothing answers at ${origin}, so your agents get no recall and save nothing`,
    fix: LOCAL_APP_START_FIX,
  };
}

/**
 * Who does the model checks on this machine's Harbor. The
 * local app answers `aiKey` on `/v1/health`; with none, the person's own agent
 * judges a save beside a similar rule, which is the design, not a fault. Null
 * when the app does not say (an older app, or it did not answer).
 */
export async function localAiKeyCheck(
  endpoints: Endpoints,
  fetchImpl: typeof fetch = fetch
): Promise<Check | null> {
  const origin = endpoints.webUrl.replace(/\/+$/, '');
  let aiKey: unknown;
  try {
    const res = await fetchImpl(`${origin}/v1/health`, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return null;
    aiKey = ((await res.json()) as { aiKey?: unknown }).aiKey;
  } catch {
    return null;
  }
  const detail =
    aiKey === 'none'
      ? 'none; your agent does the checks'
      : aiKey === 'some'
        ? 'set for some checks; your agent does the rest'
        : aiKey === 'all'
          ? 'set; Harbor runs its own checks'
          : null;
  return detail === null ? null : { label: 'AI key', state: 'ok', detail };
}

/** The checks that failed, named as a bug report names them. */
export function failedChecks(checks: readonly Check[]): FailedCheck[] {
  return checks.filter((c) => c.state === 'fail').map((c) => ({ name: c.label, message: c.detail }));
}

/** The line doctor leads with on a machine where Harbor was never set up. */
export const NOT_SET_UP_LEAD =
  'Harbor is not set up on this machine yet, so the checks below fail. Run harbor local to set it up.';

/**
 * Whether Harbor was never set up here: no credential at all. Then every
 * failure below is the missing setup, not a bug, so doctor says so first and
 * offers no bug report (a new user read the "Report it" link as Harbor being
 * broken, 2026-12-09).
 */
export function notSetUp(checks: readonly Check[]): boolean {
  return checks.some((c) => c.label === 'Signed in' && c.state === 'fail' && c.fix === NOT_SET_UP_FIX);
}

/**
 * The "Report it" link for a doctor run, or null when nothing failed or
 * Harbor is not set up yet. `home` is a test seam: agents are looked for under it.
 */
export async function doctorIssueUrl(checks: readonly Check[], home?: string): Promise<string | null> {
  if (notSetUp(checks)) return null;
  const failures = failedChecks(checks);
  if (failures.length === 0) return null;
  return issueUrlFor('harbor doctor', failures, home === undefined ? {} : { home });
}

/**
 * `harbor doctor`'s text: the checks, then one "Report it" line when any
 * failed. On a machine not set up yet it leads with how to set it up.
 */
export function renderDoctorText(checks: readonly Check[], issueUrl: string | null): string {
  const text = renderChecks(checks);
  const lead = notSetUp(checks) ? `${NOT_SET_UP_LEAD}\n\n` : '';
  return issueUrl === null ? `${lead}${text}` : `${lead}${text}\n\n${reportLine(issueUrl)}`;
}

export async function runDoctor(opts: DoctorOptions): Promise<DoctorReport> {
  const checks: Check[] = [];

  checks.push({
    label: 'Endpoint',
    state: 'ok',
    detail: isLocalEndpoint(opts.endpoints)
      ? `${opts.endpoints.apiUrl} (local)`
      : opts.endpoints.apiUrl,
  });

  const home = opts.home ?? homedir();
  const mcpScopes = await readClaudeMcpScopes(home, gitRoot(opts.cwd) ?? opts.cwd, opts.cwd);
  await appendMcpTargetCheck(checks, mcpScopes, home, opts.endpoints);
  const otherHarbor = await readOtherHarborCheck({
    home,
    scopes: mcpScopes,
    endpoints: opts.endpoints,
    windowDays: opts.windowDays ?? OTHER_HARBOR_DEFAULT_DAYS,
  });
  if (otherHarbor !== null) checks.push(otherHarbor);

  const auth = await readAuth();
  // The Harbor app on this machine: the first thing
  // to know is whether it is running at all, and how to start it if not.
  if (auth?.edition === 'local' && opts.offline !== true) {
    const app = await localAppCheck(opts.endpoints, opts.fetchImpl);
    checks.push(app);
    const aiKey = app.state === 'ok' ? await localAiKeyCheck(opts.endpoints, opts.fetchImpl) : null;
    if (aiKey !== null) checks.push(aiKey);
  }
  if (!auth) {
    checks.push({
      label: 'Signed in',
      state: 'fail',
      detail: 'no credential on this machine',
      fix: NOT_SET_UP_FIX,
    });
  } else if (auth.apiUrl !== opts.endpoints.apiUrl) {
    checks.push({
      label: 'Signed in',
      state: 'fail',
      detail: `credential is for ${auth.apiUrl}, not ${opts.endpoints.apiUrl}`,
      fix: 'harbor init',
    });
  } else {
    const expiry = jwtExpiry(auth.runnerToken);
    const expired = expiry !== null && expiry.getTime() <= Date.now();
    checks.push({
      label: 'Signed in',
      state: expired ? 'fail' : 'ok',
      detail: expired
        ? `workspace "${auth.workspaceName}": sign-in expired ${relativeTime(expiry)}`
        : `workspace "${auth.workspaceName}"`,
      ...(expired ? { fix: 'harbor login' } : {}),
    });
  }

  // Every agent-shaped read this command does, taken once.
  const [
    settings,
    claudeMcpConfig,
    present,
    codexConfig,
    codexHooksJson,
    cursorMcpJson,
    cursorHooksJson,
    copilotMcpConfig,
    copilotHooksJson,
    vscodeHooksOff,
    geminiSettings,
    openCodeConfig,
    openCodePlugin,
    antigravityHooks,
    antigravityMcp,
  ] = await Promise.all([
    claude.readClaudeSettings(),
    claude.readClaudeMcpConfig(),
    detectAgents(),
    codex.readCodexConfig(),
    codex.readCodexHooksJson(),
    cursor.readCursorMcpJson(),
    cursor.readCursorHooksJson(),
    copilot.readCopilotMcpConfig(),
    copilot.readCopilotHooksJson(),
    copilot.vscodeHooksTurnedOff(opts.home ?? homedir()),
    gemini.readGeminiSettings(opts.home),
    opencode.readOpenCodeConfig(opts.home).catch(() => ''),
    opencode.readOpenCodePlugin(opts.home).catch(() => ''),
    antigravity.readHooksFile(opts.home).catch(() => ''),
    antigravity.readMcpFile(opts.home).catch(() => ''),
  ]);

  // The installed bearer, read from the same place the hooks read it, not our
  // stored copy (the hook does not use `auth.json`).
  //
  // Claude first, then Codex: `hooks/_shared.mjs`'s `readAuthHeader` resolves in
  // this order, so any other order could diagnose a credential no hook sends.
  const installedToken =
    claude.readInstalledToken(claudeMcpConfig) ??
    codex.readInstalledToken(codexConfig) ??
    cursor.readInstalledToken(cursorMcpJson) ??
    copilot.readInstalledToken(copilotMcpConfig) ??
    gemini.readInstalledToken(geminiSettings) ??
    opencode.readInstalledToken(openCodeConfig) ??
    antigravity.readInstalledToken(antigravityMcp);
  if (!installedToken) {
    // Name every file the hook would have looked in, and only those. Listing a
    // config for an agent the user does not run sends them to a file they should
    // not create.
    const searched = [
      '~/.claude.json',
      ...(present.codex ? ['~/.codex/config.toml'] : []),
      ...(present.cursor ? ['~/.cursor/mcp.json'] : []),
      ...(present.copilot ? ['~/.copilot/mcp-config.json'] : []),
      ...(present.gemini ? ['~/.gemini/settings.json'] : []),
      ...(present.opencode ? ['~/.config/opencode/opencode.json'] : []),
      ...(present.antigravity ? ['~/.gemini/config/mcp_config.json'] : []),
    ];
    checks.push({
      label: 'Token',
      state: 'fail',
      detail: `no MCP bearer in ${searched.join(' or ')}`,
      fix: 'harbor init',
    });
  } else {
    const expiry = jwtExpiry(installedToken);
    const claims = decodeJwtClaims(installedToken);
    const wrongWorkspace =
      auth !== null &&
      typeof claims?.workspaceId === 'string' &&
      claims.workspaceId !== auth.workspaceId;
    if (expiry !== null && expiry.getTime() <= Date.now()) {
      checks.push({
        label: 'Token',
        state: 'fail',
        detail: `expired ${relativeTime(expiry)}`,
        // Not `harbor init` - the hook re-mints on the next prompt by itself.
        // Saying "re-run init" here would teach the user to do work the product
        // already does, and hide it when it stops doing it.
        fix: 'the next prompt re-mints it; run `harbor init` if this persists',
      });
    } else if (wrongWorkspace) {
      checks.push({
        label: 'Token',
        state: 'fail',
        detail: 'installed bearer is scoped to a different workspace',
        fix: 'harbor init',
      });
    } else {
      // Provisional: this is a local read of `exp` and the workspace claim, and
      // a bearer can be both well-formed and rejected (revoked, wrong secret).
      // `markTokenRejected` overwrites this line when the measurement call -
      // made with this same bearer - comes back 401.
      checks.push({
        label: 'Token',
        state: 'ok',
        detail: expiry ? `valid, expires ${relativeTime(expiry)}` : 'valid',
      });
    }
  }

  // The Claude line is conditional. `init` writes the
  // agents it FINDS, so a Codex-only machine is a correct install, and an
  // unconditional read of `~/.claude/settings.json` called it
  // `Hooks not installed`, exit 1, with a fix (`harbor init`) that
  // `selectAgents` would never have acted on. An agent that is neither present
  // nor configured gets no line, exactly as `appendCodexChecks` already did.

  const agentChecks: Check[] = [];
  const hooks = claude.readInstalledHooks(settings);
  const missingClaudeEvents = claude.MANAGED_HOOK_EVENTS.filter(
    (event) => !hooks.events.includes(event)
  );
  const claudeWired = claude.readInstalledToken(claudeMcpConfig) !== null || hooks.installed;
  if (!present.claude && !claudeWired) {
    // Nothing to say about Claude.
  } else if (!hooks.installed) {
    agentChecks.push(claudeHooksMissing());
  } else {
    const stale = hooks.commands.filter((c) => !c.startsWith(hooksBinDir()));
    const current = await hookScriptsAreCurrent();
    if (claude.readInstalledToken(claudeMcpConfig) === null) {
      // Without this line a machine where Claude Code lost its entry (`claude mcp
      // remove harbor`, a rewritten ~/.claude.json) reads all green while Claude's
      // sessions get recall and no Harbor tools. `update` does not rewrite agent
      // configs on a current machine, so the repair is `init`.
      agentChecks.push({
        label: 'Hooks',
        state: 'fail',
        detail: 'hooks are registered, but ~/.claude.json has no Harbor MCP entry for them to use',
        fix: 'harbor init',
      });
    } else if (stale.length > 0) {
      const dir = stale[0]!.replace(/\/[^/]+$/, '');
      agentChecks.push(staleHooksCheck(dir));
    } else if (!current) {
      agentChecks.push({
        label: 'Hooks',
        state: 'warn',
        // The check only learns that the installed hooks differ from this build,
        // not which side is newer, so the sentence does not claim a direction.
        detail: 'installed hooks do not match this CLI',
        // `update` rather than `init` for the same reason: it settles which of
        // the two is behind before rewriting anything.
        fix: 'harbor update',
      });
    } else if (missingClaudeEvents.length > 0) {
      // A count is not a set: `hooks.installed` means any one of ours is live, so
      // a settings.json carrying only `UserPromptSubmit` must not read as complete.
      agentChecks.push({
        label: 'Hooks',
        state: 'warn',
        detail: describePartialHooks(
          hooks.events.length,
          claude.MANAGED_HOOK_EVENTS.length,
          missingClaudeEvents
        ),
        fix: 'harbor init  (registers the events that are missing)',
      });
    } else {
      agentChecks.push({
        label: 'Hooks',
        state: 'ok',
        detail: `${hooks.commands.length} installed from ${hooksBinDir()}`,
      });
    }
  }

  await appendCodexChecks(agentChecks, present, codexConfig, codexHooksJson, {
    cwd: opts.cwd,
    ...(opts.codexHost === undefined ? {} : { host: opts.codexHost }),
  });
  await appendCursorChecks(
    agentChecks,
    present,
    cursorMcpJson,
    cursorHooksJson,
    opts.home ?? homedir()
  );
  appendCopilotChecks(agentChecks, present, copilotMcpConfig, copilotHooksJson, vscodeHooksOff);
  appendGeminiChecks(agentChecks, present, geminiSettings);
  appendOpenCodeChecks(agentChecks, present, openCodeConfig, openCodePlugin);
  appendAntigravityChecks(agentChecks, present, antigravityHooks, antigravityMcp);
  // Neither agent said anything: nothing detected, nothing configured.
  // `selectAgents` falls back to Claude in exactly this case, so the report does
  // too - a `doctor` that prints no agent line at all would go green on a
  // machine that recalls nothing, which is the absence-PASS in the quietest
  // hat available.
  if (agentChecks.length === 0) agentChecks.push(claudeHooksMissing());
  checks.push(...agentChecks);
  // The agents `init` does not wire, each named, so a Copilot CLI with no
  // guardrails is a printed line and not a silence (`other-agents.ts`). After
  // the fallback above, because none of these is the Claude install it means.
  checks.push(
    ...otherAgentChecks(await detectOtherAgents(opts.home ?? homedir()), hooks.installed)
  );

  const { config, health: configHealth } = await readSyncedConfigWithHealth();
  const origin = repoOrigin(opts.cwd);
  const bound = origin !== '' && Boolean(config?.origins.includes(origin));
  // What the hooks key this folder on: its origin, or for a folder with no remote the
  // reserved key when the workspace sends such work to a Space, else nothing.
  const scope = effectiveOrigin(opts.cwd, config?.origins ?? []);
  if (origin === '') {
    // Work outside a repo: on, paused here, or off for the workspace. Off is a warn
    // with the person's fix, never a failure, as in `status`.
    checks.push(outsideReposCheck('This repo', config, isHomeFolder(opts.cwd)));
  } else if (!bound) {
    /**
     * A damaged allowlist is not an unbound repo. `~/.harbor/synced-origins.json`
     * truncated by an interrupted write stops recall in every repo on the
     * machine. `harbor bind` repairs both (it rewrites the file whole from the
     * server's bindings), but the message must say which case this is.
     */
    checks.push({
      label: 'This repo',
      state: 'fail',
      detail:
        configHealth === 'damaged'
          ? `${displayPath(syncedOriginsFile())} is damaged, so no repo is readable: ${origin} included`
          : `Harbor is off here: ${origin} is not bound`,
      // A repo can be off on purpose (personal, a client's), so the fix says when
      // it applies rather than telling everyone to turn Harbor on everywhere.
      fix:
        configHealth === 'damaged' ? 'harbor bind' : 'harbor bind (if this repo should use Harbor)',
    });
  } else {
    checks.push({ label: 'This repo', state: 'ok', detail: origin });
  }

  appendPayloadCheck(checks, isLocalEndpoint(opts.endpoints));

  // A paused arm shows as paused (⏸), never as a warning.
  const arms = config ? resolveArms(config.pause, origin === '' ? OUTSIDE_REPOS_ORIGIN : origin) : null;
  if (origin === '' && isHomeFolder(opts.cwd)) {
    // No Recording line: the home folder runs nothing whatever that pause says, and
    // `harbor on` there does not lift it. The This repo line says what holds here.
  } else if (arms && !arms.recall) {
    checks.push({
      label: 'Recording',
      state: 'paused',
      detail: 'paused, on purpose: no context in, nothing recorded',
      fix: 'harbor on',
    });
  } else if (arms && !arms.capture) {
    checks.push({
      label: 'Recording',
      state: 'paused',
      detail: 'recall on, recording paused on purpose',
      fix: 'harbor on',
    });
  } else if (config === null) {
    // Nothing is set up to record, so `on` would be a claim about nothing.
    // Same words as `status`.
    checks.push({ label: 'Recording', state: 'unknown', detail: 'not configured' });
  } else {
    checks.push({ label: 'Recording', state: 'ok', detail: 'on' });
  }

  appendReceiptCheck(checks, config, present);
  if (appendGuardrailCheck(checks, config, scope) > 0) {
    await appendAgentSandboxChecks(
      checks,
      present,
      opts.cwd,
      opts.home ?? homedir(),
      settings,
      codexConfig
    );
  }
  await appendVersionCheck(checks, opts);

  const metrics = await appendLoopChecks(checks, opts, {
    installedToken,
    origin: scope,
    paused: arms !== null && !arms.recall,
  });

  await appendRecallDeliveryCheck(checks);

  return { checks, metrics };
}

/**
 * The outcomes the read hook can end a prompt on, split into the ones that mean
 * *the loop worked* and the ones that mean *this machine is misconfigured*.
 *
 * `no-shift` is a SUCCESS. It is the steady-state of the per-turn delta gate: the
 * turn stayed on topic, so no bundle was fetched and no tokens were spent. A
 * reader that scored it as a miss would report the token-thrift feature as a
 * reliability failure and tempt someone to "fix" it by injecting on every turn.
 * Same for `recall-off` (the user said so).
 */
const RECALL_HEALTHY = new Set([
  'delivered',
  'delivered-delta',
  // A SUCCESS, and the only one that is also
  // evidence of a problem elsewhere: the host threw this session's context away
  // and the loop noticed and put it back. Its counterpart `context-lost` is
  // deliberately absent from this set - that is the same event where we could
  // not re-serve, and it is the number this whole wave exists to drive to zero.
  'redelivered-after-compact',
  'no-shift',
  // `no-query` is the same event as `no-shift`, one gate earlier: the turn
  // carried no rankable signal (a greeting, a "thanks"), so the hook injected
  // nothing. That is the loop working as designed, not a failure.
  'no-query',
  'recall-off',
  'empty-bundle',
]);

/**
 * Outcomes the hook logs for a turn nobody typed, left out of every count here.
 *
 * `host-notice` is the host speaking (a background task finishing, another
 * session's message), which the hook rightly answers with nothing. Counting it
 * as a prompt made it the largest "unhealthy" row on a machine with nothing
 * wrong: 176 of 647 rows on the Mac this was measured on.
 */
const NOT_A_PROMPT = new Set(['host-notice']);

/**
 * `https://github.com/acme/api` → `acme/api`. Anything that does not take that
 * shape is returned unchanged - a diagnostics line must never be the thing that
 * throws, and an unparsed origin is still more useful than no origin. The
 * reserved key for work outside a repo reads as the folders it stands for.
 */
function shortRepoName(origin: string): string {
  if (origin === OUTSIDE_REPOS_ORIGIN) return displayOrigin(origin);
  const match = /([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(origin);
  return match?.[1] ?? origin;
}

/** Outcomes a user can act on, mapped to the command that fixes them. */
const RECALL_FIXES: Readonly<Record<string, string>> = {
  'no-auth': NOT_SET_UP_FIX,
  'no-config': 'harbor bind',
  'not-allowlisted': 'harbor bind',
};

/**
 * The fix for a recall outcome, or undefined. `no-origin` (a folder with no git
 * remote, with the workspace sending such work nowhere) is read at call time,
 * because its words depend on the edition this machine is signed in to.
 */
function recallFix(outcome: string): string | undefined {
  return outcome === 'no-origin' ? outsideReposFix() : RECALL_FIXES[outcome];
}

/**
 * `Recall delivery` - what actually happened on recent prompts.
 *
 * Each prompt's recall outcome is written as one line by `recordRecallOutcome`
 * and read back here, so a missed delivery has a cause instead of a silence (a
 * server `204`, a timeout, a dead token and an unbound repo all exit the hook
 * the same way).
 *
 * Renders `warn`, never `fail`: this is a recent window of local diagnostics,
 * not a fault, and a non-zero exit code for a non-fault gets the command run
 * with `|| true`.
 */
/**
 * What leaves this machine, printed on this machine.
 *
 * `doctor` prints exactly what is sent, because a telemetry payload nobody on
 * the machine can read is one nobody can consent to. The daily job sends the
 * machine's facts (`sync-report.ts`) and each connected repo's facts
 * (`repo-facts.ts`), and nothing else, so this line is static.
 */
function appendPayloadCheck(checks: Check[], local: boolean): void {
  checks.push({
    label: 'Sent to harbor',
    state: 'ok',
    detail:
      // The local edition's daily job posts to the app on this machine; said
      // here so the line cannot read as data leaving it.
      (local ? 'to the Harbor app on this machine, ' : '') +
      "once a day: this machine's id, hostname, OS and harborloop version, and the tools, " +
      'scripts and deny rules each connected repo commits. Never file contents.',
  });
}

/**
 * Which brain the `harbor_*` MCP tools actually talk to.
 *
 * A project-scoped `.mcp.json` `harbor` entry shadows the user-scope one in
 * `~/.claude.json`, and nothing at call time says so. The hooks never read
 * `.mcp.json`; they read the credential in `~/.harbor/auth.json`. A project
 * override therefore points the tools at one backend while recall reads
 * another, and every surface looks green on its own. This check compares the
 * two configs side by side.
 */
async function appendMcpTargetCheck(
  checks: Check[],
  scopes: ClaudeMcpScopes,
  home: string,
  endpoints: Endpoints
): Promise<void> {
  // Claude Code's precedence: a local-scope entry (`claude mcp add -s local`,
  // kept per folder inside `~/.claude.json`) beats `.mcp.json`, which beats the
  // user-scope one. Reading only the last two reported a target Claude never used.
  const scope = (['local', 'project', 'user'] as const).find((s) => scopes[s][claude.MCP_KEY] !== undefined);
  const winner = scope === undefined ? undefined : scopes[scope][claude.MCP_KEY];

  if (scope === undefined || winner === undefined) {
    // Claude's two files are the only ones this check compares, so a machine
    // whose server lives in another agent's config (a Codex or Cursor plugin
    // install, or a Claude-less machine) is not "no server". Those agents' own
    // lines report their entry, and `harbor init` here would undo a plugin.
    // Every agent but Claude, from one table, so a new agent cannot be missed here
    // the way Copilot was (`registration.ts`).
    if (await anyMcpServerRegistered(home, ['claude'])) return;
    checks.push({
      label: 'MCP target',
      state: 'warn',
      detail: 'no harbor MCP server registered: tool calls reach no graph',
      fix: 'harbor init',
    });
    return;
  }

  // A `url` entry names its backend outright; a `command` entry is a local
  // stdio server whose target lives in whatever env file it loads, so the
  // honest reading is "local process", never a guessed URL.
  const url = winner.url;
  const isStdio = winner.stdio;
  const source = SCOPE_SOURCE[scope];

  if (scope !== 'user' && isStdio && !isLocalEndpoint(endpoints)) {
    checks.push({
      label: 'MCP target',
      state: 'fail',
      detail:
        `SPLIT BRAIN: ${source} runs harbor as a local stdio server, but ` +
        `recall reads ${endpoints.apiUrl}. Learnings you record go to the ` +
        'local graph; injections come from the remote one.',
      fix: `rename the ${scope === 'project' ? '.mcp.json' : 'local-scope'} entry (e.g. "harbor-dev") so the tool name says which graph`,
    });
    return;
  }

  if (url && url !== endpoints.mcpUrl) {
    checks.push({
      label: 'MCP target',
      state: 'warn',
      detail: `${url} from ${source}, but recall reads ${endpoints.apiUrl}`,
      fix: 'harbor init',
    });
    return;
  }

  checks.push({
    label: 'MCP target',
    state: 'ok',
    detail: isStdio
      ? `local stdio server from ${source} (recall is local too)`
      : `${url ?? endpoints.mcpUrl}: same graph recall reads`,
  });
}

async function appendRecallDeliveryCheck(checks: Check[]): Promise<void> {
  let text: string;
  try {
    text = await readFile(recallOutcomesFile(), 'utf8');
  } catch {
    // No log means the hook has not run yet. Say that rather than report a 0%
    // delivery rate from no rows: no prompt has been measured, so there is
    // nothing to call healthy.
    checks.push({
      label: 'Recall delivery',
      state: 'unknown',
      detail: 'no prompts recorded yet',
    });
    return;
  }

  const counts = new Map<string, number>();
  /**
   * Empty bundles per repo, so the headline number can name where they came
   * from. A row with no origin stamped on it does not count here.
   */
  const emptyByRepo = new Map<string, number>();
  let total = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const row: unknown = JSON.parse(line);
      const outcome =
        typeof (row as { outcome?: unknown }).outcome === 'string'
          ? (row as { outcome: string }).outcome
          : 'unknown';
      if (NOT_A_PROMPT.has(outcome)) continue;
      counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
      const origin = (row as { origin?: unknown }).origin;
      if (outcome === 'empty-bundle' && typeof origin === 'string' && origin !== '') {
        emptyByRepo.set(origin, (emptyByRepo.get(origin) ?? 0) + 1);
      }
      total += 1;
    } catch {
      // A torn last line is normal for an append-only log being written
      // concurrently; it is not evidence of anything.
    }
  }

  if (total === 0) {
    checks.push({
      label: 'Recall delivery',
      state: 'unknown',
      detail: 'no prompts recorded yet',
    });
    return;
  }

  const unhealthy = [...counts.entries()]
    .filter(([outcome]) => !RECALL_HEALTHY.has(outcome))
    .sort((a, b) => b[1] - a[1]);
  const healthy = total - unhealthy.reduce((sum, [, n]) => sum + n, 0);
  const restored = counts.get('redelivered-after-compact') ?? 0;
  const lost = counts.get('context-lost') ?? 0;
  const served =
    (counts.get('delivered') ?? 0) +
    (counts.get('delivered-delta') ?? 0) +
    restored;

  // The possession clause. Every number to its left measures what the hook
  // emitted; this one measures whether the agent still held what it was sent,
  // since a compaction can delete the delivered block.
  //
  // Printed only when a truncation was actually seen; a permanent
  // `0 of 0 restored` is noise.
  const truncations = restored + lost;
  const possession =
    truncations === 0
      ? ''
      : ` · ${restored} of ${truncations} restored after a compaction`;

  // The empty half, with a repo attached. An empty bundle is a legitimate
  // outcome, so it stays out of the breakdown; naming the repo that produces
  // most of them separates a thin corpus from a repo on the wrong brain.
  //
  // Printed only when a row carried an origin; inventing "unknown ×N" for
  // older rows would read as a fault.
  const topEmpty = [...emptyByRepo.entries()].sort((a, b) => b[1] - a[1])[0];
  const attribution = topEmpty
    ? ` · ${counts.get('empty-bundle') ?? 0} empty bundles, most in ${shortRepoName(topEmpty[0])}×${topEmpty[1]}`
    : '';

  const summary = `${ratio(healthy, total)} healthy over ${total} prompts: ${served} served context${possession}${attribution}`;
  if (unhealthy.length === 0) {
    checks.push({ label: 'Recall delivery', state: 'ok', detail: summary });
    return;
  }

  const worst = unhealthy[0];
  const breakdown = unhealthy.map(([o, n]) => `${o}×${n}`).join(', ');
  checks.push({
    label: 'Recall delivery',
    state: 'warn',
    detail: `${summary} · ${breakdown}`,
    ...(worst && recallFix(worst[0]) ? { fix: recallFix(worst[0]) } : {}),
  });
}

/**
 * The receipt: whether this machine will show the rules each answer used.
 *
 * A missing receipt is either switched off (`harbor off --receipt`) or the host
 * cannot render it. Neither is a fault, so neither is escalated and the Cursor
 * row has no `fix`.
 */
/**
 * What this machine will actually refuse, and whether it can refuse at all.
 *
 * The dangerous answer here is a confident wrong one. Enforcement has two
 * independent switches (`toolGuard` on the machine and a rule carrying an
 * enforcing mode), and without this check knowing which are on means reading
 * two files by hand. Somebody who believes they are protected and is not is
 * in a worse position than somebody who knows they are unprotected, so every state
 * below is named rather than collapsed into ok/not-ok.
 */
/** Returns how many rules this machine refuses with, so the sandbox check knows to speak. */
function appendGuardrailCheck(checks: Check[], config: SyncedConfig | null, origin: string): number {
  if (config === null) return 0; // not set up yet - earlier checks already said so

  const local = loadRules(GUARDRAIL_RULES_PATH) as Array<{ id: string; mode?: string }>;
  /**
   * Counted separately from the local file, because "why is my rule not
   * firing" has two different answers. A machine that has never
   * synced has an empty synced set and looks identical, in a merged count, to a
   * workspace that has promoted nothing, and the fix for the first is a prompt in
   * any agent (the hooks refresh the set), while the fix for the second is on the
   * `/guardrails` page.
   */
  const synced = loadRules(GUARDRAIL_SYNCED_PATH) as Array<{ id: string; mode?: string }>;
  // A Space's rules apply only in repos bound to that Space, so the count and the
  // enforcing list are for the repo doctor runs in, exactly as the hook sees it.
  const space = spaceRulesFor(origin) as Array<{ id: string; mode?: string }>;
  // Only rules somebody turned on: a built-in no rule names does nothing at all.
  const active = effectiveCandidates(undefined, allRules(origin)) as Array<{ id: string; mode?: string }>;
  const enforcing = active.filter((c) => c.mode === 'block' || c.mode === 'hold');
  const sources = [
    `${synced.length} from this workspace`,
    ...(space.length === 0
      ? []
      : [`${space.length} from ${origin === OUTSIDE_REPOS_ORIGIN ? "this folder's" : "this repo's"} Space`]),
    local.length === 0 ? 'none local' : `${local.length} local`,
  ];
  const carried = sources.join(', ');

  if (enforcing.length === 0) {
    checks.push({
      label: 'Guardrails',
      state: 'ok',
      // `ok`, not `warn`. Nothing on, or watching and refusing nothing, is a
      // choice the workspace makes, not a misconfiguration to nag about.
      detail:
        active.length === 0
          ? `none on, nothing counted (${carried})`
          : `watching ${active.length}, refusing nothing (${carried})`,
    });
    return 0;
  }

  const named = enforcing.map((c) => `${c.id}=${c.mode}`).join(', ');
  if (!config.toolGuard) {
    checks.push({
      label: 'Guardrails',
      state: 'warn',
      // Rules that look armed but cannot fire. The fix is to take the explicit
      // `toolGuard: false` back out, not to add anything.
      detail: `${enforcing.length} rule(s) ask to enforce but this machine has toolGuard off, so nothing will be refused (${named})`,
      fix: `remove "toolGuard": false from ${displayPath(syncedOriginsFile())}`,
    });
    return 0;
  }
  checks.push({
    label: 'Guardrails',
    state: 'ok',
    // The source split shows here too: a rule that is not firing is either
    // unsynced on this machine or never promoted by the workspace. The
    // off-switch is said here, to the person, not in the refusal text the
    // agent reads.
    detail: `enforcing ${enforcing.length} rule(s) (${carried}): ${named}. To stop refusing on this machine, set "toolGuard": false in ${displayPath(syncedOriginsFile())}`,
  });
  return enforcing.length;
}

/**
 * Can the agent switch these rules off itself? Every off-switch is a file in
 * the harbor directory, and the agent runs as the person, so only the agent's
 * own sandbox can refuse that write. Said only while rules are refusing: with
 * nothing enforced there is nothing to switch off.
 *
 * Claude Code and Codex only. Cursor documents no setting that refuses a write
 * outside the project, so nothing is claimed for it either way.
 */
async function appendAgentSandboxChecks(
  checks: Check[],
  present: AgentPresence,
  cwd: string,
  home: string,
  claudeUserSettings: string,
  codexUserConfig: string
): Promise<void> {
  const harbor = harborDir();
  const shown = displayPath(harbor);
  const root = gitRoot(cwd) ?? cwd;
  const read = (path: string): Promise<string> => readFile(path, 'utf8').catch(() => '');

  if (present.claude) {
    const verdict = claudeSandboxVerdict(
      [
        claudeUserSettings,
        await read(join(root, '.claude', 'settings.json')),
        await read(join(root, '.claude', 'settings.local.json')),
        await read(claudeManagedSettingsPath()),
      ],
      home,
      harbor
    );
    checks.push(
      verdict.guarded
        ? {
            label: 'Claude sandbox',
            state: 'ok',
            detail: `Claude Code cannot write ${shown}, so an agent cannot switch these rules off itself`,
          }
        : {
            label: 'Claude sandbox',
            state: 'warn',
            detail: `Claude Code can write ${shown}, so an agent can switch these rules off itself (${verdict.gaps.join(', ')})`,
            fix: `add to ~/.claude/settings.json: "sandbox": {"enabled": true, "allowUnsandboxedCommands": false, "filesystem": {"denyWrite": ["${shown}"]}} and "permissions": {"deny": ["Edit(${shown}/**)"]}. The sandbox also routes shell network through an allow-list; /sandbox in Claude Code shows it`,
          }
    );
  }

  if (present.codex) {
    const verdict = codexSandboxVerdict(
      [codexUserConfig, await read(join(root, '.codex', 'config.toml'))],
      home,
      harbor
    );
    checks.push(
      verdict.guarded
        ? {
            label: 'Codex sandbox',
            state: 'ok',
            detail: `Codex cannot write ${shown}, so an agent cannot switch these rules off itself (a session started with --dangerously-bypass-approvals-and-sandbox still can)`,
          }
        : {
            label: 'Codex sandbox',
            state: 'warn',
            detail: `Codex can write ${shown}, so an agent can switch these rules off itself (${verdict.gaps.join(', ')})`,
            fix: `set sandbox_mode = "workspace-write" in ~/.codex/config.toml and keep ${shown} out of [sandbox_workspace_write] writable_roots`,
          }
    );
  }
}

function appendReceiptCheck(
  checks: Check[],
  config: SyncedConfig | null,
  present: AgentPresence
): void {
  const check = receiptCheck(config, present);
  if (check !== null) checks.push(check);
}

/**
 * The receipt line, or `null` before Harbor is set up (earlier checks already say so).
 * Pure, so a test can hand it agents the machine running the test does not have.
 *
 * Every agent here that cannot show the line is named, from `RECEIPT_GAP`: the
 * check named Cursor alone, so a Copilot-only machine read "on".
 */
export function receiptCheck(config: SyncedConfig | null, present: AgentPresence): Check | null {
  if (config === null) return null;
  if (!config.receipt) {
    return {
      label: 'Receipt',
      state: 'paused',
      detail: 'off - rules still reach the agent; you do not see which ones it used',
      fix: 'harbor on --receipt',
    };
  }
  const agents = (Object.keys(RECEIPT_GAP) as AgentId[]).filter((agent) => present[agent]);
  const silent = agents.filter((agent) => RECEIPT_GAP[agent] !== null);
  const only = silent.length === 1 ? silent[0] : undefined;
  if (silent.length > 0 && silent.length === agents.length) {
    return {
      label: 'Receipt',
      state: 'paused',
      detail:
        only !== undefined
          ? `${AGENT_LABEL[only]} cannot show it - ${RECEIPT_GAP[only]}`
          : `${joinWords(silent.map((agent) => AGENT_LABEL[agent]))} cannot show it - their hooks have no line for the person`,
    };
  }
  return {
    label: 'Receipt',
    state: 'ok',
    detail:
      silent.length === 0
        ? 'on'
        : `on (not in ${joinWords(silent.map((agent) => AGENT_LABEL[agent]))} - ${only !== undefined ? 'that host has' : 'those hosts have'} no line for it)`,
  };
}

/**
 * Whether this machine is running the current `harborloop`.
 *
 * The only channel Cursor users have. The terminal notice rides
 * `systemMessage`, which Cursor's `sessionStart` discards, so for that host this
 * line is it. It also covers the machine whose daily job has not run yet.
 *
 * **`force`, so it asks the registry rather than reading the daily job's
 * cache.** `doctor` is the command a person runs when they already suspect
 * something, and an answer up to a day old is exactly the wrong thing to hand them. Under
 * `--offline` it says so instead, like every other network check here.
 */
async function appendVersionCheck(
  checks: Check[],
  opts: DoctorOptions
): Promise<void> {
  if (opts.offline) {
    checks.push({ label: 'Version', state: 'unknown', detail: 'not checked (--offline)' });
    return;
  }
  const check = await refreshCliRelease({
    force: true,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  if (check.kind === 'unreachable') {
    checks.push({
      label: 'Version',
      state: 'unknown',
      detail: 'could not reach the npm registry',
    });
    return;
  }
  if (check.kind === 'unknown-version') {
    checks.push({
      label: 'Version',
      state: 'unknown',
      detail: 'this build cannot read its own version',
    });
    return;
  }
  const { latest, current, behind, command } = check.release;
  // `warn`, not `fail`. An old CLI works; it is missing things. Failing here
  // would put a red line on a healthy machine and teach the reader that red is
  // survivable, which is the one lesson this screen cannot afford to teach.
  checks.push(
    behind
      ? { label: 'Version', state: 'warn', detail: `${current} - ${latest} is available`, fix: command }
      : { label: 'Version', state: 'ok', detail: current }
  );
}


/** The Claude hook failure - also the fallback line when no agent is wired. */
function claudeHooksMissing(): Check {
  return {
    label: 'Hooks',
    state: 'fail',
    detail: 'not installed: nothing runs on a prompt',
    fix: 'harbor init',
  };
}

/**
 * The Codex line.
 *
 * A Codex hook that is registered but not trusted is listed by Codex and never
 * executed: no error, and every other check in this file stays green. The
 * absent-Codex case is not a fault. `detectAgents` separates "you do not use
 * Codex" from "you use Codex and it is not wired", so Claude-only users are
 * not nagged.
 */
async function appendCodexChecks(
  checks: Check[],
  present: AgentPresence,
  config: string,
  hooksJson: string,
  probe: { readonly cwd: string; readonly host?: CodexProbeHost }
): Promise<void> {
  const hasMcp = codex.hasMcpServer(config);
  const hooks = codex.readInstalledHooks(hooksJson);


  // Not detected and not configured: say nothing. There is no problem here.
  if (!present.codex && !hasMcp && !hooks.installed) return;

  if (!hasMcp && !hooks.installed) {
    checks.push({
      label: 'Codex',
      state: 'warn',
      detail: 'installed on this machine, but not configured: its sessions get nothing',
      fix: 'harbor init',
    });
    return;
  }
  if (!hooks.installed) {
    checks.push({
      label: 'Codex',
      state: 'fail',
      detail: 'MCP tools are configured, but no hooks: nothing runs on a prompt',
      fix: 'harbor init',
    });
    return;
  }
  if (!hasMcp) {
    checks.push({
      label: 'Codex',
      state: 'fail',
      detail: 'hooks are registered, but there is no MCP bearer for them to use',
      fix: 'harbor init',
    });
    return;
  }

  const paths = codex.resolveCodexPaths();
  // Each hook judged at its current key with the hash Codex computes, never a
  // count of stamps: see `tallyHookTrust` for the two ways a count said 7 of 7.
  let trust = codex.tallyHookTrust(config, hooksJson, paths.hooksJsonPath);
  // A stamp that is there but reads as changed is confirmed with Codex first:
  // the local hash is a copy of Codex's, and if a release changes it, this line
  // would say NONE trusted for every Codex user while Codex runs every hook. When
  // no codex can be asked, the reading is reported as ours, and never as a .
  let unconfirmed: string | null = null;
  if (trust.changed > 0) {
    const asked = await askCodexHookTrust({ probeCwd: probe.cwd, host: probe.host });
    if ('unavailable' in asked) unconfirmed = asked.unavailable;
    else trust = { hooks: trust.hooks, ...asked };
  }
  const fix = 'harbor init  (stamps the trust hashes `codex` reports)';
  if (unconfirmed !== null && trust.trusted < trust.hooks) {
    checks.push({
      label: 'Codex',
      state: 'warn',
      detail: codex.describeUnconfirmedTrust(trust, unconfirmed),
      fix,
    });
    return;
  }
  if (trust.trusted === 0) {
    checks.push({
      label: 'Codex',
      state: 'fail',
      // The sentence this whole function exists to be able to print.
      detail: `${hooks.commands.length} hooks registered and NONE trusted: Codex will not run them`,
      fix,
    });
    return;
  }
  if (trust.trusted < trust.hooks) {
    checks.push({ label: 'Codex', state: 'warn', detail: codex.describeTrustTally(trust), fix });
    return;
  }

  const stale = hooks.commands.filter((c) => !c.startsWith(hooksBinDir()));
  if (stale.length > 0) {
    const dir = stale[0]!.replace(/\/[^/]+$/, '');
    checks.push(staleHooksCheck(dir, 'Codex'));
    return;
  }

  // Same coverage question as the Claude arm, and it matters more here: a Codex
  // event key that is subtly wrong registers ZERO hooks with no warning (see
  // this provider's header on the PascalCase trap), so a partial registration is
  // a state a typo can actually produce.
  const missing = codex.MANAGED_HOOK_EVENTS.filter(
    (event) => !hooks.events.includes(event)
  );
  if (missing.length > 0) {
    checks.push({
      label: 'Codex',
      state: 'warn',
      detail: describePartialHooks(
        hooks.events.length,
        codex.MANAGED_HOOK_EVENTS.length,
        missing,
        CODEX_FEATURE_BY_EVENT
      ),
      fix: 'harbor init  (registers the events that are missing)',
    });
    return;
  }

  checks.push({
    label: 'Codex',
    state: 'ok',
    detail: `${hooks.commands.length} hooks installed, ${trust.trusted} trusted`,
  });
}



/**
 * The Cursor line.
 *
 * Cursor's tool names differ from Claude's (`Bash` is `Shell`), so a wrong
 * matcher registers a hook that never fires. This check asserts the set of
 * events and the install path; `cursor-config.test.ts` pins the matcher. A
 * config with comments is one `init` refuses to write
 * (`providers/cursor.ts#assertRoundTrips`), so `doctor` names the file.
 * An agent that is neither present nor configured gets no line.
 */
async function appendCursorChecks(
  checks: Check[],
  present: AgentPresence,
  mcpJson: string,
  hooksJson: string,
  home: string
): Promise<void> {
  const hasMcp = cursor.hasMcpServer(mcpJson);
  const hooks = cursor.readInstalledHooks(hooksJson);


  // Not detected and not configured: say nothing. There is no problem here.
  if (!present.cursor && !hasMcp && !hooks.installed) return;

  if (!hasMcp && !hooks.installed) {
    checks.push({
      label: 'Cursor',
      state: 'warn',
      detail: 'installed on this machine, but not configured: its sessions get nothing',
      fix: 'harbor init',
    });
    return;
  }
  if (!hooks.installed) {
    checks.push({
      label: 'Cursor',
      state: 'fail',
      detail: 'MCP tools are configured, but no hooks: nothing runs on a session',
      fix: 'harbor init',
    });
    return;
  }
  if (!hasMcp) {
    checks.push({
      label: 'Cursor',
      state: 'fail',
      detail: 'hooks are registered, but there is no MCP bearer for them to use',
      fix: 'harbor init',
    });
    return;
  }

  const commented = [
    ...(cursor.stripJsonComments(mcpJson).hadComments ? ['~/.cursor/mcp.json'] : []),
    ...(cursor.stripJsonComments(hooksJson).hadComments ? ['~/.cursor/hooks.json'] : []),
  ];
  if (commented.length > 0) {
    checks.push({
      label: 'Cursor',
      state: 'warn',
      detail: `${commented.join(' and ')} contains comments: Harbor will not rewrite it`,
      fix: 'remove the comments so `harbor init` can update this file',
    });
    return;
  }

  const stale = hooks.commands.filter((c) => !c.startsWith(hooksBinDir()));
  if (stale.length > 0) {
    const dir = stale[0]!.replace(/\/[^/]+$/, '');
    checks.push(staleHooksCheck(dir, 'Cursor'));
    return;
  }

  const missing = cursor.MANAGED_HOOK_EVENTS.filter(
    (event) => !hooks.events.includes(event)
  );
  if (missing.length > 0) {
    checks.push({
      label: 'Cursor',
      state: 'warn',
      detail: describePartialHooks(
        hooks.events.length,
        cursor.MANAGED_HOOK_EVENTS.length,
        missing,
        CURSOR_FEATURE_BY_EVENT
      ),
      fix: 'harbor init  (registers the events that are missing)',
    });
    return;
  }

  checks.push({
    label: 'Cursor',
    state: 'ok',
    // Recall runs on every prompt, as under Claude and Codex, so a missing
    // `beforeSubmitPrompt` entry is a partial install above, not a property of
    // Cursor.
    detail: `${hooks.commands.length} hooks installed, recall at session start and on every prompt, restored after a compaction`,
  });
  const note = await cursorNoteCheck(home);
  if (note !== null) checks.push(note);
}

/**
 * The Copilot line: Harbor's own hook file and its MCP entry.
 *
 * Same ladder as Cursor's, shorter, because Copilot has no plugin and no JSONC:
 * not here and not wired says nothing; here and not wired says so; half wired
 * is a fault; whole is one line that also says what Copilot does not get.
 *
 * "Copilot", not "Copilot CLI": VS Code's agent mode runs the same hook file.
 */
function appendCopilotChecks(
  checks: Check[],
  present: AgentPresence,
  mcpConfig: string,
  hooksJson: string,
  vscodeHooksOff: boolean
): void {
  const label = 'Copilot';
  const hasMcp = copilot.hasMcpServer(mcpConfig);
  const hooks = copilot.readInstalledHooks(hooksJson);
  if (!present.copilot && !hasMcp && !hooks.installed) return;
  if (!hasMcp && !hooks.installed) {
    checks.push({
      label,
      state: 'warn',
      detail: 'installed on this machine, but not configured: its sessions get nothing',
      fix: 'harbor init',
    });
    return;
  }
  if (!hooks.installed) {
    checks.push({
      label,
      state: 'fail',
      detail: 'MCP tools are configured, but no hooks: nothing runs on a session',
      fix: 'harbor init',
    });
    return;
  }
  if (!hasMcp) {
    checks.push({
      label,
      state: 'fail',
      detail: 'hooks are registered, but there is no MCP bearer for them to use',
      fix: 'harbor init',
    });
    return;
  }
  const stale = hooks.commands.filter((c) => !c.startsWith(hooksBinDir()));
  if (stale.length > 0) {
    const dir = stale[0]!.replace(/\/[^/]+$/, '');
    checks.push(staleHooksCheck(dir, label));
    return;
  }
  const missing = copilot.MANAGED_HOOK_EVENTS.filter((event) => !hooks.events.includes(event));
  if (missing.length > 0) {
    checks.push({
      label,
      state: 'warn',
      detail: describePartialHooks(
        hooks.events.length,
        copilot.MANAGED_HOOK_EVENTS.length,
        missing,
        COPILOT_FEATURE_BY_EVENT
      ),
      fix: 'harbor init  (rewrites the hook file)',
    });
    return;
  }
  checks.push({
    label,
    state: 'ok',
    // The line rides `systemMessage`, which Copilot has no place for.
    detail: `${hooks.commands.length} hooks installed, recall on every prompt, guardrails and capture; no ⚓ line, Copilot has nowhere to show it`,
  });
  // VS Code's agent mode runs this same file, unless its hooks are turned off, and
  // then every line above still reads whole.
  if (vscodeHooksOff) {
    checks.push({
      label: 'VS Code',
      state: 'warn',
      detail: 'agent hooks are turned off ("chat.useHooks": false), so Harbor runs nothing in VS Code\'s agent mode',
      fix: 'set "chat.useHooks": true in VS Code\'s settings',
    });
  }
}

/**
 * Antigravity CLI: the same ladder, over its two files (`~/.gemini/config/hooks.json` and
 * `mcp_config.json`), plus the `enabled: false` agy reads on Harbor's named hook.
 */
function appendAntigravityChecks(checks: Check[], present: AgentPresence, hooksJson: string, mcpConfig: string): void {
  const label = 'Antigravity';
  const hasMcp = antigravity.hasMcpServer(mcpConfig);
  const hooks = antigravity.readInstalledHooks(hooksJson);
  if (!present.antigravity && !hasMcp && !hooks.installed) return;
  const fail = (detail: string, fix = 'harbor init'): void => {
    checks.push({ label, state: 'fail', detail, fix });
  };
  if (!hasMcp && !hooks.installed) {
    checks.push({
      label,
      state: 'warn',
      detail: 'installed on this machine, but not configured: its sessions get nothing',
      fix: 'harbor init --antigravity',
    });
    return;
  }
  if (!hooks.installed) return fail('MCP tools are configured, but no hooks: nothing runs on a session');
  if (!hasMcp) return fail('hooks are registered, but there is no MCP bearer for them to use');
  if (hooks.disabled) {
    return fail(
      'Harbor\'s hook says "enabled": false: its recall, guardrails and capture do not run',
      'remove "enabled": false from "harbor" in ~/.gemini/config/hooks.json'
    );
  }
  const stale = hooks.commands.filter((c) => !c.startsWith(hooksBinDir()));
  if (stale.length > 0) {
    checks.push(staleHooksCheck(stale[0]!.replace(/[\\/][^\\/]+$/, ''), label));
    return;
  }
  const missing = antigravity.MANAGED_HOOK_EVENTS.filter((event) => !hooks.events.includes(event));
  if (missing.length > 0) {
    checks.push({
      label,
      state: 'warn',
      detail: `${hooks.events.length} of ${antigravity.MANAGED_HOOK_EVENTS.length} hook events registered; missing ${missing.join(', ')}`,
      fix: 'harbor init  (rewrites Harbor\'s hook in hooks.json)',
    });
    return;
  }
  checks.push({
    label,
    state: 'ok',
    detail: `${hooks.commands.length} hooks installed, recall on every prompt, guardrails and capture`,
  });
}

/**
 * Gemini CLI: Copilot's ladder, plus the two switches in Gemini's own settings that turn
 * the hooks off while every file still reads as installed (`gemini.hooksSwitchedOff`).
 */
function appendGeminiChecks(checks: Check[], present: AgentPresence, settings: string): void {
  const label = 'Gemini CLI';
  const hasMcp = gemini.hasMcpServer(settings);
  const hooks = gemini.readInstalledHooks(settings);
  if (!present.gemini && !hasMcp && !hooks.installed) return;
  if (!hasMcp && !hooks.installed) {
    checks.push({
      label,
      state: 'warn',
      detail: 'installed on this machine, but not configured: its sessions get nothing',
      fix: 'harbor init',
    });
    return;
  }
  if (!hooks.installed) {
    checks.push({
      label,
      state: 'fail',
      detail: 'MCP tools are configured, but no hooks: nothing runs on a session',
      fix: 'harbor init',
    });
    return;
  }
  if (!hasMcp) {
    checks.push({
      label,
      state: 'fail',
      detail: 'hooks are registered, but there is no MCP bearer for them to use',
      fix: 'harbor init',
    });
    return;
  }
  const off = gemini.hooksSwitchedOff(settings);
  if (off !== null) {
    checks.push({
      label,
      state: 'fail',
      detail: `${off}: Harbor's recall, guardrails and capture do not run`,
      fix: 'turn hooks back on in ~/.gemini/settings.json (hooksConfig)',
    });
    return;
  }
  const stale = hooks.commands.filter((c) => !c.startsWith(hooksBinDir()));
  if (stale.length > 0) {
    checks.push(staleHooksCheck(stale[0]!.replace(/[\\/][^\\/]+$/, ''), label));
    return;
  }
  const missing = gemini.MANAGED_HOOK_EVENTS.filter((event) => !hooks.events.includes(event));
  if (missing.length > 0) {
    checks.push({
      label,
      state: 'warn',
      detail: describePartialHooks(
        hooks.events.length,
        gemini.MANAGED_HOOK_EVENTS.length,
        missing,
        GEMINI_FEATURE_BY_EVENT
      ),
      fix: 'harbor init  (rewrites the hooks in settings.json)',
    });
    return;
  }
  checks.push({
    label,
    state: 'ok',
    detail: `${hooks.commands.length} hooks installed, recall on every prompt, guardrails and capture`,
  });
}

/**
 * OpenCode: Harbor's plugin file (`plugins/harbor.js`) stands in for hooks. The ladder is
 * Gemini's, plus a `harbor.js` that is not Harbor's (init refuses to overwrite it) and a
 * plugin pointing at hook scripts that are not where this install keeps them.
 */
function appendOpenCodeChecks(checks: Check[], present: AgentPresence, config: string, pluginText: string): void {
  const label = 'OpenCode';
  const hasMcp = opencode.hasMcpServer(config);
  const plugin = opencode.readInstalledPlugin(pluginText);
  if (!present.opencode && !hasMcp && !plugin.installed && !plugin.foreign) return;
  if (plugin.foreign) {
    checks.push({
      label,
      state: 'fail',
      detail: "plugins/harbor.js is a file that is not Harbor's, so Harbor's plugin cannot be written",
      fix: 'rename that file, then run harbor init',
    });
    return;
  }
  if (!hasMcp && !plugin.installed) {
    checks.push({
      label,
      state: 'warn',
      detail: 'installed on this machine, but not configured: its sessions get nothing',
      fix: 'harbor init',
    });
    return;
  }
  if (!plugin.installed) {
    checks.push({
      label,
      state: 'fail',
      detail: "MCP tools are configured, but Harbor's plugin is missing: nothing runs on a session",
      fix: 'harbor init',
    });
    return;
  }
  if (!hasMcp) {
    checks.push({
      label,
      state: 'fail',
      detail: 'the plugin is installed, but there is no MCP bearer for it to use',
      fix: 'harbor init',
    });
    return;
  }
  if (opencode.mcpServerDisabled(config)) {
    checks.push({
      label,
      state: 'fail',
      detail: 'the Harbor MCP entry is switched off ("enabled": false)',
      fix: 'set "enabled": true on mcp.harbor in opencode.json, or run harbor init',
    });
    return;
  }
  const scripts = plugin.config === null ? [] : Object.values(plugin.config.hooks);
  const stale = scripts.filter((script) => !script.startsWith(hooksBinDir()));
  if (stale.length > 0) {
    checks.push(staleHooksCheck(stale[0]!.replace(/[\\/][^\\/]+$/, ''), label));
    return;
  }
  checks.push({
    label,
    state: 'ok',
    detail: 'plugin installed, recall on every prompt, guardrails and capture',
  });
}

/**
 * The Cursor app's version, said only when
 * it is too old to take the hidden note a hook adds to a prompt. Null otherwise,
 * and null when no app is found: a version we cannot read is not a fault we can
 * name.
 */
async function cursorNoteCheck(home: string): Promise<Check | null> {
  const version = await cursor.readCursorAppVersion(home);
  if (version === null || cursorDropsNotes(version) !== true) return null;
  return {
    label: 'Cursor',
    state: 'warn',
    detail: `app ${version}. ${String(OLD_CURSOR_NOTICE)}`,
    fix: 'update Cursor to 3.17 or later',
  };
}

/**
 * The `Hooks installed from <somewhere else>` line, for all three agents. An
 * app-bundle path and an unrecognised path are placement facts: the hooks
 * there are ours and current, so this warns rather than fails.
 */
function staleHooksCheck(dir: string, label = 'Hooks'): Check {
  return {
    label,
    state: 'warn',
    detail: `installed from ${dir}: ${
      isAppBundlePath(dir)
        ? 'a path that dies with the app'
        : 'not where this CLI installs them'
    }`,
    fix: 'harbor init  (re-points them at ~/.harbor/bin)',
  };
}

/**
 * Whether a hook path lives inside an application bundle, the case where
 * moving or deleting the app leaves a dead command behind: a packaged `.app`,
 * or a checkout's `resources/hooks` that a dev build registers.
 */
function isAppBundlePath(dir: string): boolean {
  return /\.app\//i.test(dir) || /resources\/hooks/i.test(dir);
}

/**
 * Move a 401 onto the line that talks about the credential.
 *
 * The `Token` check is a local read: it decodes `exp` and compares the
 * workspace claim, so it cannot say whether the server will accept the bearer.
 * A revoked token or a flipped signature character passes it. The measurement
 * call is made with that same bearer, so its 401 is the server's answer about
 * the token, and reporting it on this line costs no extra round trip.
 */
function markTokenRejected(checks: Check[]): void {
  const index = checks.findIndex((check) => check.label === 'Token');
  if (index === -1) return;
  checks[index] = {
    label: 'Token',
    state: 'fail',
    detail: 'the backend rejected it: well-formed, but not accepted',
    // Same fix as the expired case, and for the same reason: the hook re-mints
    // on 401 by itself, so telling the user to re-run `init` first would teach
    // them to do work the product already does.
    fix: 'the next prompt re-mints it; run `harbor init` if this persists',
  };
}

/**
 * The Token line when the measurement call never reached the backend.
 *
 * The local read only proves the bearer is present and not expired; the
 * backend accepting it is what makes it valid, and it did not answer. Not a
 * failure (a dead network says nothing against the credential, and a here
 * would send the user to re-mint a token that is fine), and not a either.
 */
function markTokenUnconfirmed(checks: Check[], token: string): void {
  const index = checks.findIndex((check) => check.label === 'Token');
  if (index === -1 || checks[index]?.state !== 'ok') return;
  const expiry = jwtExpiry(token);
  checks[index] = {
    label: 'Token',
    state: 'unknown',
    detail: `${expiry ? `not expired (expires ${relativeTime(expiry)})` : 'present'}, not confirmed: the backend did not answer`,
  };
}


/**
 * The four lines that answer *is it working*, as opposed to *am I
 * connected*.
 *
 * When they cannot be fetched the block does not silently vanish: an absent
 * measurement is itself a finding, and `Attribution this repo's sessions are
 * not being counted` is the specific sentence the attribution check asks for.
 */
async function appendLoopChecks(
  checks: Check[],
  opts: DoctorOptions,
  ctx: { installedToken: string | null; origin: string; paused: boolean }
): Promise<LoopMetrics | null> {
  const labels = ['Recall', 'Fit', 'Attribution', 'Contributed'];

  if (opts.offline) {
    for (const label of labels) {
      checks.push({ label, state: 'unknown', detail: 'not checked (--offline)' });
    }
    return null;
  }
  if (!ctx.installedToken) {
    for (const label of labels) {
      checks.push({
        label,
        state: 'unknown',
        detail: 'no bearer to ask with',
      });
    }
    return null;
  }

  let metrics: LoopMetrics;
  try {
    metrics = await fetchLoopMetrics(
      opts.endpoints.apiUrl,
      ctx.installedToken,
      { originUrl: ctx.origin || undefined, windowDays: opts.windowDays },
      opts.fetchImpl
    );
  } catch (err) {
    // A skew is not an outage. `shape` means the backend answered but this CLI
    // cannot read the answer, so "this repo's sessions are not being counted"
    // would be wrong. Two causes, two sentences: one is `--offline`, the other
    // is an update.
    const skewed = err instanceof ApiError && err.kind === 'shape';
    // A third cause with a third fix. `loop-metrics` is deliberately exempt
    // from the server (a refused workspace is exactly the one that
    // needs to be told why recall stopped), so this arm should be unreachable
    // from here, but the classification is shared, and "the backend said 402"
    // is not a sentence anyone can act on.
    const refused = err instanceof ApiError && err.kind === 'payment_required';
    const reason = skewed
      ? 'the backend answered, but not in a shape this CLI can read'
      : refused
        ? 'the server refused recall for this workspace (402)'
        : err instanceof ApiError && err.kind === 'network'
          ? 'the backend is unreachable'
          : err instanceof ApiError
            ? `the backend said ${err.status ?? err.kind}`
            : 'the measurement call failed';
    const unreachable = err instanceof ApiError && err.kind === 'network';
    if (err instanceof ApiError && (err.kind === 'unauthorized' || err.kind === 'forbidden')) {
      markTokenRejected(checks);
    }
    if (unreachable) markTokenUnconfirmed(checks, ctx.installedToken);
    checks.push({
      label: 'Recall',
      state: 'unknown',
      detail: reason,
    });
    // The one that must be loud. A loop whose numbers cannot be read is
    // indistinguishable from a loop that is not running, and the attribution
    // check exists to stop that reading as success. It stays loud for both
    // causes: only the diagnosis changes, never the volume.
    checks.push(
      skewed
        ? {
            label: 'Attribution',
            state: 'fail',
            detail: `the loop numbers are unreadable: this CLI and the backend disagree about their shape (${(err as ApiError).message})`,
            fix: `update this CLI: npx ${CLI_PACKAGE}@latest doctor`,
          }
        : refused
          ? {
              label: 'Attribution',
              state: 'fail',
              detail: (err as ApiError).message,
              fix: RECALL_REFUSED_FIX,
            }
          : unreachable
            ? {
                label: 'Attribution',
                state: 'fail',
                // What is known: the hooks reach the same backend, so nothing from
                // this machine is recalled or counted until it answers. `--offline`
                // skips the network, so it cannot show anything about it.
                detail: 'the backend did not answer, so this machine can neither recall nor count sessions until it does',
                fix: 'check the connection to the backend, then run `harbor doctor` again',
              }
            : {
                label: 'Attribution',
                state: 'fail',
                detail: `${reason}, so this repo's sessions could not be checked`,
                fix: 'run `harbor doctor` again; if it repeats, the backend is having trouble',
              }
    );
    for (const label of ['Fit', 'Contributed', 'Corpus']) {
      checks.push({ label, state: 'unknown', detail: reason });
    }
    return null;
  }


  // Say which scope these numbers cover. When the repo resolves to a Space
  // the counts are that Space's alone, and a reader who assumes otherwise is
  // reading a smaller number than they think - the silent narrowing this whole
  // command is written against. Cheap to state, so state it.
  const scope = metrics.spaceId ? 'this Space' : 'workspace-wide';
  const window = `last ${metrics.windowDays} days, ${scope}`;
  const { recall, fit, attribution, contributed } = metrics;

  checks.push({
    label: 'Recall',
    state:
      recall.sessions === 0 ? 'unknown' : recall.served === 0 ? 'warn' : 'ok',
    detail:
      recall.sessions === 0
        ? `${window}: no sessions yet`
        : `${window}   ${recall.sessions} sessions · ${ratio(recall.served, recall.sessions)} received context`,
    ...(recall.sessions > 0 && recall.served === 0
      ? { fix: 'nothing was served: check that this repo is bound, in a Space (`harbor bind`)' }
      : {}),
  });

  // `Fit` exists nowhere else in the product: precision is the
  // binding constraint and no surface renders a bundle.
  const uncited = fit.servedAtoms - fit.citedAtoms;
  checks.push({
    label: 'Fit',
    state:
      fit.servedAtoms === 0
        ? 'unknown'
        : fit.citedAtoms / fit.servedAtoms < 0.5
          ? 'warn'
          : 'ok',
    detail:
      fit.servedAtoms === 0
        ? 'nothing served yet'
        : `avg bundle ${fit.avgBundle?.toFixed(1) ?? '-'}   ${ratio(uncited, fit.servedAtoms)} served atoms went uncited`,
  });

  checks.push({
    label: 'Attribution',
    state: ctx.paused
      ? 'paused'
      : attribution.recalls === 0
        ? 'unknown'
        : attribution.keyed === attribution.recalls
          ? 'ok'
          : 'fail',
    detail: ctx.paused
      ? 'paused, on purpose: nothing to count'
      : attribution.recalls === 0
        ? 'no recalls to count yet'
        : attribution.keyed === attribution.recalls
          ? `${attribution.keyed}/${attribution.recalls} recalls counted`
          : `this repo's sessions are not all being counted: ${ratio(attribution.keyed, attribution.recalls)}`,
    ...(attribution.recalls > 0 && attribution.keyed < attribution.recalls
      ? { fix: 'an unkeyed recall is invisible to the loop: re-run `harbor init`' }
      : {}),
  });

  // Which surface those recalls arrived on, grouped by the backend's
  // `surfaceTransport` so this line, the fleet footer and `/insights` agree.
  // `undefined` is a backend older than the axis and an empty list is a window
  // with no recalls; neither may print as a fabricated row.
  const byTransport = metrics.byTransport;
  checks.push({
    label: 'Surfaces',
    state: !byTransport || byTransport.length === 0 ? 'unknown' : 'ok',
    detail: !byTransport
      ? 'this backend does not group recalls by surface yet'
      : byTransport.length === 0
        ? `${window}: no recalls to place`
        : byTransport
            .map(
              (row) =>
                `${row.label} ${ratio(row.keyed, row.recalls)}` +
                // Named only when the row is a GROUP - printing "CLI (cli-hook)"
                // for a single-arm row is noise, and the whole point of the row
                // is that the reader does not have to think about arms.
                (row.clients.length > 1 ? ` [${row.clients.join(' + ')}]` : '')
            )
            .join('   '),
  });

  checks.push({
    label: 'Contributed',
    state: contributed.total === 0 ? 'unknown' : 'ok',
    detail:
      contributed.total === 0
        ? `${window}: nothing recorded from this repo`
        : `${contributed.total} learnings   ${contributed.approved} approved · ${contributed.pending} pending review`,
  });

  // The corpus: how much the knowledge base grew or shrank.
  //
  // Three states: `undefined` is a backend without the ledger, `ledgerEmpty` is
  // a ledger with nothing in it yet, and `0 / 0` is a real still week. Printing
  // all three as "0 added, 0 retired" would show unmeasured as zero.
  // Always workspace-wide: standing rules live in the workspace manifest.
  const corpus = metrics.corpus;
  const topCause = corpus?.retiredByCause?.[0];
  checks.push({
    label: 'Corpus',
    state: !corpus || corpus.ledgerEmpty ? 'unknown' : 'ok',
    detail: !corpus
      ? 'this backend does not keep a corpus ledger yet'
      : corpus.ledgerEmpty
        ? `${corpus.liveAtoms} live atoms: nothing added or retired has been recorded yet`
        : `last ${metrics.windowDays} days, workspace-wide   ` +
          `+${corpus.admitted} / −${corpus.retired}   ` +
          `${corpus.liveAtoms} live` +
          (topCause
            ? `   (most retirements: ${topCause.cause} ${topCause.count})`
            : ''),
  });

  // Cost per cited atom, the only number here denominated in money.
  // `undefined` is a backend older than the number, and
  // `costPerCitedAtomUsd === null` is spend that bought nothing anyone cited.
  // `unpricedRows > 0` means some calls could not be priced, so the total is a
  // floor.
  const spend = metrics.spend;
  checks.push({
    label: 'Cost',
    state: !spend
      ? 'unknown'
      : spend.costPerCitedAtomUsd === null
        ? 'unknown'
        : 'ok',
    detail: !spend
      ? 'this backend does not price the corpus yet'
      : spend.costPerCitedAtomUsd === null
        ? spend.spendRows === 0
          ? `last ${metrics.windowDays} days, workspace-wide: no write-path calls`
          : `${spend.spendRows} write-path calls bought nothing anyone cited: no denominator`
        : `last ${metrics.windowDays} days, workspace-wide   ` +
          `$${spend.costPerCitedAtomUsd.toFixed(4)} per cited atom   ` +
          `($${spend.writeSpendUsd.toFixed(4)} over ${spend.citedAtoms} atoms` +
          (spend.unpricedRows > 0
            ? `, ${spend.unpricedRows}/${spend.spendRows} calls unpriced: a floor)`
            : ')'),
  });

  return metrics;
}
