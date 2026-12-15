// `harbor init`: everything a terminal needs, in one idempotent command.
//
// Ordered so a failure never leaves a half-install that looks healthy:
//   0. check every agent config parses (a pure read; `providers/preflight.ts`)
//   1. sign in
//   2. mint a bearer per agent (which agents is decided first, and detection is
//      pure, so a failed second mint cannot follow an already-written config)
//   3. write the allowlist (hooks installed before it would fire and no-op)
//   4. install hooks and config
//   5. retire the old sync job (`retire-sync.ts`); never fails the init
//   6. pull the guardrails, so the first command is judged by them
// `harbor update` re-runs `init` from the new binary.

import {
  createSpace,
  createRepoBinding,
  listSpaces,
  listRepoBindings,
  mintMcpToken,
  type MintedToken,
  type Space,
  type RepoBinding,
} from '../api.js';
import { loginToHarbor } from '../edition.js';
import { bakedVersion, isCompiledBinary } from '../build-info.js';
import { CLI_PACKAGE } from '../cli-package.js';
import { readAuth, writeAuthKeepingRenewedToken } from '../auth/store.js';
import type { Endpoints } from '../endpoints.js';
import { authFile, displayPath, harborDir } from '../paths.js';
import { installHookScripts } from '../install-hooks.js';
import { syncGuardrails, type GuardrailSyncOutcome } from '../guardrail-sync.js';
import { describeRetirement, retireSync, type RetireSyncResult } from '../retire-sync.js';
import { writeInstallChoices } from '../install-choices.js';
import { OUTSIDE_REPOS_ORIGIN, gitRoot, isHomeFolder, repoOrigin } from '../origin.js';
import { homeFolderLine, outsideReposOffLine, outsideReposSpace } from '../outside-repos.js';
import { printable } from '../printable.js';
import { noteCheckout } from '../repos.js';
import * as claude from '../providers/claude.js';
import * as codex from '../providers/codex.js';
import * as copilot from '../providers/copilot.js';
import * as cursor from '../providers/cursor.js';
import * as antigravity from '../providers/antigravity.js';
import * as gemini from '../providers/gemini.js';
import { resolveGeminiPaths } from '../providers/gemini-paths.js';
import * as opencode from '../providers/opencode.js';
import { stampAndVerify } from '../providers/codex-trust.js';
import {
  detectAgents,
  selectAgents,
  MINT_PROVIDER,
  type AgentId,
  type AgentSelection,
} from '../providers/detect.js';
import { RECEIPT_GAP } from '../providers/hook-coverage.js';
import { assertAgentConfigsWritable } from '../providers/preflight.js';
import {
  commandStatus,
  offerUserPath,
  systemCommandDeps,
  type CommandStatus,
} from '../harbor-command.js';
import { classifyInstall } from '../install-kind.js';
import { pickSpace, type SpacePromptIo } from '../space-choice.js';
import { buildSyncReport, postSyncReport } from '../sync-report.js';
import {
  askToSendRules,
  joinNames,
  rulesLine,
  sendRepoRules,
  shouldSendRepoRules,
  type RulesImportSummary,
} from '../rules-send.js';
import { renderRevocations, revokeOnServer, type Revocation } from '../revoke.js';
import {
  allowlistFromBindings,
  outsideReposState,
  updateSyncedConfig,
} from '../state.js';
import { debugNote } from '../debug-note.js';

export interface InitOptions {
  readonly cwd: string;
  readonly endpoints: Endpoints;
  /** Bind the current repo as part of init (default true when it is a git repo). */
  readonly bind?: boolean;
  /**
   * Sign in to a local app with the install secret instead of the browser
   * (`init --local`). `endpoints` are then the local app's.
   */
  readonly local?: boolean;
  readonly workspaceId?: string;
  readonly json?: boolean;
  /**
   * Whether this repo's committed `CLAUDE.md` / `AGENTS.md` go to review, once
   * per file; see {@link RulesImportSummary}.
   *   - `true`, `--import-rules`: send without asking (a script's way to say yes);
   *   - `false`, `--no-import-rules`: send nothing and ask nothing. `harbor
   *     update` always passes it (`install-choices.ts`);
   *   - absent: on the local edition send nothing and ask nothing (the app
   *     reads rules files in place); elsewhere ask on a terminal, Enter is no,
   *     and send nothing when there is none to ask on.
   *
   * Never sent unasked: a first `harbor update` must not upload a repo's rules
   * file without a question.
   */
  readonly importRules?: boolean;
  /**
   * Asks whether to send these files: `true` or `false` for an answer, `null`
   * when there was nobody to ask. Left to {@link askToSendRules} on a terminal
   * unless given; a parameter only so a test can answer it.
   */
  readonly confirmRulesImport?: (files: readonly string[]) => Promise<boolean | null>;
  /** `--codex` / `--no-codex`. Absent, so detect. */
  readonly codex?: boolean;
  /** `--cursor` / `--no-cursor`. Absent, so detect. */
  readonly cursor?: boolean;
  /** `--copilot` / `--no-copilot`. Absent, so detect. */
  readonly copilot?: boolean;
  /** `--gemini` / `--no-gemini`. Absent, so detect. */
  readonly gemini?: boolean;
  /** `--opencode` / `--no-opencode`. Absent, so detect. */
  readonly opencode?: boolean;
  /** `--antigravity` / `--no-antigravity`. Absent, so detect. */
  readonly antigravity?: boolean;
  /**
   * Whether `harbor` works in a new terminal. Read from this machine's PATH
   * unless given; a parameter so a test does not depend on the PATH it runs
   * under. See {@link InitResult.harborCommand}.
   */
  readonly commandStatus?: (interactive: boolean) => Promise<CommandStatus>;
}

/** What `init` did for one agent. */
export interface AgentInstall {
  readonly agent: AgentId;
  /**
   * The backend provider this agent's bearer was minted under - the thing that
   * gives it a connection row of its own. Reported because "which agents is the
   * loop actually serving" is otherwise unanswerable from the outside, and was
   * answered wrongly for as long as both agents shared one token.
   */
  readonly provider: string;
  /** The connection row this agent's bearer belongs to. */
  readonly connectionId: string;
  /** The file a human should look at - the one holding this agent's bearer. */
  readonly configPath: string;
  /**
   * Codex only: hooks Codex confirms are registered, enabled and trusted.
   *
   * `null` means the trust probe could not run, and the reason is in
   * `trustSkipped`. It is not the same as zero: zero means Codex answered and
   * honoured none of them.
   */
  readonly verifiedHooks: number | null;
  /** Why the trust probe was skipped. Must be printed - see `renderInit`. */
  readonly trustSkipped: string | null;
}

export interface InitResult {
  readonly workspaceName: string;
  readonly settingsPath: string;
  readonly hooksDir: string;
  /**
   * Modules a previous install left in the hook directory that this one
   * deleted. Empty except on the run that crosses from the copied build to the
   * compiled one.
   */
  readonly removedHooks: readonly string[];
  readonly origins: readonly string[];
  readonly boundRepo: string | null;
  /**
   * The Space this repo's rules land in, or `null` at workspace scope. Bound
   * by `init` itself: a workspace's only Space needs no question, several get
   * one when there is a terminal to ask on, and the names are carried in
   * `spaceChoices` when there was not, so the summary can print the command
   * that picks.
   */
  readonly boundSpace: string | null;
  /**
   * `boundSpace` when this person is not in it, else `null`. Recall then serves
   * them workspace items only and their machine gets none of that Space's
   * guardrails, so "is on, Space X" would be false.
   */
  readonly notInSpace: string | null;
  readonly spaceChoices: readonly string[];
  /**
   * Why Harbor is off in this folder after `init`, or `null` when it is on:
   * no git origin here, `--no-bind`, the person said no to binding this repo, or
   * the workspace has several Spaces and there was nobody to ask which
   * (`spaceChoices` names them). Each gets its own line, because each has its
   * own next step.
   */
  readonly repoOff: 'not-a-repo' | 'no-bind' | 'declined' | 'needs-space' | null;
  /**
   * In a folder with no git remote (`repoOff: 'not-a-repo'`), where its work goes:
   * `on` to the Space someone with manage rights chose for work outside a repo (`outsideReposSpace`),
   * `paused` on this machine, `off` for the workspace, `home` in the home folder
   * itself, which stays off while the folders inside it go to that Space. `null` in
   * a repo.
   */
  readonly outsideRepos: 'on' | 'off' | 'paused' | 'home' | null;
  /** The Space work outside a repo goes to, when the server named it. */
  readonly outsideReposSpace: string | null;
  /**
   * Whether this machine's report reached the server as `init` finished. It is
   * what ticks Get started's install step; carried for `--json`.
   */
  readonly machineReported: boolean;
  /** The repo's `CLAUDE.md` / `AGENTS.md` rules sent to review, or `null`. */
  readonly rulesImport: RulesImportSummary | null;
  /** Wall time of this run, so a person can read the number the bar is about. */
  readonly elapsedMs: number;
  readonly installs: readonly AgentInstall[];
  /**
   * What the retired sync left on this machine, and was taken back.
   *
   * Carried out rather than printed here so `--json` can see it, and so a file a
   * person edited is named rather than counted away.
   */
  readonly retired: RetireSyncResult;
  /** The workspace's guardrails, pulled once. Carried for `--json`. */
  readonly guardrails: GuardrailSyncOutcome;
  /** Nothing was detected, so Claude was configured as the default. */
  readonly fellBackToClaude: boolean;
  /**
   * Whether `harbor` works in a new terminal. Every hint below the summary
   * names a `harbor` command, and after `npx harborloop init` there may be none,
   * so the summary says so and names what does run.
   */
  readonly harborCommand: CommandStatus;
}

// The Space question lives beside `harbor bind`'s, in one module. Re-exported so
// an `init` caller keeps the name it had.
export { pickSpace, type SpacePromptIo };

// The rules question and line moved to `rules-send.ts`, shared with `bind`.
// Re-exported so an `init` caller keeps the names it had.
export { askToSendRules, rulesLine, type RulesImportSummary };

export async function runInit(opts: InitOptions): Promise<InitResult> {
  const startedAt = Date.now();
  const { endpoints } = opts;

  // Decide the agents first - see the ordering note in the header. `selectAgents`
  // and `detectAgents` only read, so nothing on disk depends on this yet.
  const selection: AgentSelection = selectAgents(await detectAgents(), {
    codex: opts.codex,
    cursor: opts.cursor,
    copilot: opts.copilot,
    gemini: opts.gemini,
    opencode: opts.opencode,
    antigravity: opts.antigravity,
  });

  /**
   * Checks every agent config can be read, before anything else runs. An
   * unreadable `settings.json` would otherwise throw while installing hooks,
   * after a token was minted, the repo bound and the MCP entry written, and
   * fail the same way on every retry.
   *
   * A pure read, so it runs before the browser opens and before `~/.harbor`
   * exists: an `init` that stops here changed nothing, and its message says so.
   * See `providers/preflight.ts`.
   */
  await assertAgentConfigsWritable(selection.agents);

  const { auth } = await loginToHarbor(endpoints, opts);

  // One bearer per agent, so each gets its own backend connection row. Serial
  // rather than concurrent: two mints is not a latency problem, and a failure
  // that names which agent it was beats a rejected Promise.all that does not.
  const minted = new Map<AgentId, MintedToken>();
  for (const agent of selection.agents) {
    minted.set(
      agent,
      await mintMcpToken(
        endpoints.apiUrl,
        auth.runnerToken,
        auth.workspaceId,
        MINT_PROVIDER[agent]
      )
    );
  }

  // `mcpConnectionId` is singular and stays that way: it is a breadcrumb for
  // support, never read back by this CLI. It names the PRIMARY agent's row -
  // Claude's when Claude was configured - and `installs[].connectionId` below
  // carries all of them, which is what `--json` consumers should read instead.
  const primary = selection.agents.includes('claude') ? 'claude' : selection.agents[0]!;
  // The token on disk, not `auth`'s: a hook may have renewed it during the mints.
  await writeAuthKeepingRenewedToken({
    ...auth,
    mcpMintedAt: new Date().toISOString(),
    mcpConnectionId: minted.get(primary)?.connectionId,
  });

  // Bind the repo we are standing in, unless told not to. A CLI installed in a
  // repo the user then has to go and bind elsewhere is the "bind a repo on the
  // web, the terminal never learns" gap from the other direction.
  const origin = repoOrigin(opts.cwd);
  // The GIT ROOT, not `opts.cwd`: `~/.claude.json`'s `projects` map is keyed by
  // the directory Claude Code was launched from, which for the ordinary case is
  // the repo root. `harbor init` may legitimately be run from a subdirectory.
  const repoRoot = gitRoot(opts.cwd);
  let bound: RepoBinding | null = null;
  let space: Space | null = null;
  let spaceChoices: readonly string[] = [];
  const shouldBind = opts.bind ?? origin !== '';
  let repoOff: InitResult['repoOff'] =
    origin === '' ? 'not-a-repo' : shouldBind ? null : 'no-bind';
  if (shouldBind && origin !== '') {
    const existing = await listRepoBindings(
      endpoints.apiUrl,
      auth.runnerToken,
      auth.workspaceId
    );
    bound = existing.find((b) => b.originUrl === origin) ?? null;
    if (bound === null) {
      const spaces = await listSpaces(
        endpoints.apiUrl,
        auth.runnerToken,
        auth.workspaceId
      );
      const interactive = process.stdin.isTTY === true && opts.json !== true;
      const turnOn = true;
      if (turnOn) {
        space = await pickSpace(spaces, interactive, undefined, (name) =>
          createSpace(endpoints.apiUrl, auth.runnerToken, auth.workspaceId, name)
        );
        if (space === null && spaces.length > 1) spaceChoices = spaces.map((p) => p.name);
        if (space === null && spaces.length > 1 && !interactive) {
          // With no terminal (an agent running `init` for someone) the repo
          // stays off until someone names its Space: moving a bound repo needs
          // `repo.bind`, which a Person does not hold, but creating a binding
          // is open to them. The summary prints the line that does it.
          repoOff = 'needs-space';
        } else {
          bound = await createRepoBinding(endpoints.apiUrl, auth.runnerToken, auth.workspaceId, {
            originUrl: origin,
            ...(space ? { spaceId: space.id } : {}),
          });
        }
      } else {
        repoOff = 'declined';
      }
    }
  }
  // A repo Harbor is on goes in this Mac's registry, as `harbor bind` puts it there, so the
  // knowledge scan (and the app's Projects page) lists it before its first agent session.
  // Never fails init: see `noteCheckout`.
  if (bound !== null && repoRoot !== null) await noteCheckout(origin, repoRoot);

  // Only an EXISTING binding can be in a Space this person is not in: one
  // `init` just made took its Space from `listSpaces`, which lists the Spaces
  // they can read. That same list answers the question here.
  const notInSpace =
    bound !== null && bound.spaceId !== null && space === null
      ? await spaceIfNotIn(endpoints.apiUrl, auth.runnerToken, auth.workspaceId, bound)
      : null;

  const bindings = await listRepoBindings(
    endpoints.apiUrl,
    auth.runnerToken,
    auth.workspaceId
  );
  const config = await updateSyncedConfig((current) => ({
    ...current,
    apiBase: endpoints.apiUrl,
    ...allowlistFromBindings(bindings),
  }));

  // One copy of the three scripts, shared by every agent. They are
  // provider-agnostic - `_shared.mjs` already reads the bearer from either
  // config - so what differs per agent is only where they get REGISTERED.
  const install = await installHookScripts();

  const installs: AgentInstall[] = [];

  for (const agent of selection.agents) {
    // Non-null by construction: every selected agent was minted for above.
    const token = minted.get(agent)!;
    const provider = MINT_PROVIDER[agent];
    if (agent === 'claude') {
      // Two files, and the reported one is the MCP entry - same rule as Cursor
      // and Codex, where `configPath` names the file holding the bearer. That is
      // the file to open when an agent "does not see harbor", and it is a
      // different file from the hooks block on Claude alone.
      const configPath = await claude.installMcpServer({
        mcpUrl: endpoints.mcpUrl,
        token: token.token,
        // WC-R1 - this repo's identity, filed under its own project entry so
        // the remote MCP transport stops being blind to which repo a capture
        // came from. Both fields or neither; `installMcpServer` skips the
        // project write when either is missing, and the user-scope entry that
        // makes the server reachable lands regardless.
        repoPath: repoRoot ?? undefined,
        originUrl: origin !== '' ? origin : undefined,
      });
      await claude.installHooks(install.paths);
      installs.push({
        agent,
        provider,
        connectionId: token.connectionId,
        configPath,
        verifiedHooks: null,
        trustSkipped: null,
      });
      continue;
    }
    // An explicit arm, not a fall-through to the Codex one: a new `AgentId`
    // person is not a compile error here, and would otherwise get its bearer
    // written into `~/.codex/config.toml`.
    if (agent === 'cursor') {
      const cursorConfigPath = await cursor.installMcpServer({
        mcpUrl: endpoints.mcpUrl,
        token: token.token,
      });
      await cursor.installHooks(install.paths);
      installs.push({
        agent,
        provider,
        connectionId: token.connectionId,
        configPath: cursorConfigPath,
        // Cursor has no trust step at all - a written hook runs. `null` here is
        // "not applicable", the same value Claude reports, and `renderInit`
        // prints nothing for it.
        verifiedHooks: null,
        trustSkipped: null,
      });
      continue;
    }
    // Copilot CLI: its own hook file and an MCP entry, and no trust step. A
    // user-level hook file runs in any folder; only a repository's needs trust.
    if (agent === 'copilot') {
      const copilotConfigPath = await copilot.installMcpServer({
        mcpUrl: endpoints.mcpUrl,
        token: token.token,
      });
      await copilot.installHooks(install.paths);
      installs.push({
        agent,
        provider,
        connectionId: token.connectionId,
        configPath: copilotConfigPath,
        verifiedHooks: null,
        trustSkipped: null,
      });
      continue;
    }
    // Gemini CLI: hooks and the MCP entry both merge into `~/.gemini/settings.json`.
    // No trust step: Gemini asks to trust a project's hooks, never the person's own.
    if (agent === 'gemini') {
      const geminiConfigPath = await gemini.installMcpServer({
        mcpUrl: endpoints.mcpUrl,
        token: token.token,
      });
      await gemini.installHooks(install.paths);
      installs.push({
        agent,
        provider,
        connectionId: token.connectionId,
        configPath: geminiConfigPath,
        verifiedHooks: null,
        trustSkipped: null,
      });
      continue;
    }
    // OpenCode: no hook config. One plugin file it loads on its own runs the hooks,
    // and the MCP entry is spliced into its JSONC config, comments kept. No trust step.
    if (agent === 'opencode') {
      const openCodeConfigPath = await opencode.installMcpServer({
        mcpUrl: endpoints.mcpUrl,
        token: token.token,
      });
      await opencode.installPlugin(install.paths);
      installs.push({
        agent,
        provider,
        connectionId: token.connectionId,
        configPath: openCodeConfigPath,
        verifiedHooks: null,
        trustSkipped: null,
      });
      continue;
    }
    // Antigravity CLI: Harbor's named hook in `~/.gemini/config/hooks.json` (only the
    // `harbor` key) and its MCP entry in `mcp_config.json`, as `agy mcp add` writes it. No
    // trust step: agy runs the person's own hooks file as it is.
    if (agent === 'antigravity') {
      const antigravityConfigPath = await antigravity.installMcpServer({
        mcpUrl: endpoints.mcpUrl,
        token: token.token,
      });
      await antigravity.installHooks(install.paths);
      installs.push({
        agent,
        provider,
        connectionId: token.connectionId,
        configPath: antigravityConfigPath,
        verifiedHooks: null,
        trustSkipped: null,
      });
      continue;
    }
    const configPath = await codex.installMcpServer({
      mcpUrl: endpoints.mcpUrl,
      token: token.token,
    });
    // Registration is not installation on Codex: an unstamped hook is listed
    // and never runs. The probe is what turns that into a number, and its
    // failure into a sentence.
    await codex.installHooks(install.paths);
    // A neutral folder, never the user's: Codex lists a trusted repo's own
    // hooks alongside ours.
    const trust = await stampAndVerify({ probeCwd: harborDir() });
    installs.push({
      agent,
      provider,
      connectionId: token.connectionId,
      configPath,
      verifiedHooks: trust.skippedReason === null ? trust.verified : null,
      trustSkipped: trust.skippedReason,
    });
  }

  const claudeInstall = installs.find((i) => i.agent === 'claude');

  /** Never throws: `retireSync` reports what it could not remove. */
  const retired = await retireSync();

  /**
   * The workspace's guardrails, once, so the first command an agent runs on
   * this machine is judged by them. Without this the first pull is the
   * PreToolUse hook's background refresh, and that hook judges the command in
   * hand by the rules already on disk: none, on a new machine. Never throws; a
   * failure leaves the pull to that refresh.
   */
  const guardrails = await syncGuardrails({
    apiBase: endpoints.apiUrl,
    workspaceId: auth.workspaceId,
    bearerToken: auth.runnerToken,
  });

  /**
   * This machine reports in as `init` finishes, so Get started can say "Signed in
   * on <hostname>" before the first session. The daily job sends the same
   * report, but only starts from the first prompt. Never throws.
   */
  const machineReported = await reportMachine(
    endpoints.apiUrl,
    auth.workspaceId,
    auth.runnerToken
  );

  /**
   * What this run was told to leave alone, so the next `update` does not undo
   * it: `harbor update` re-runs `init` from the new binary, and a machine set up
   * with `--no-cursor` must not get Cursor wired. See `install-choices.ts`.
   *
   * Written last and never allowed to throw: everything above is already on
   * disk, and losing this file costs one re-detected agent, not an install.
   */
  await writeInstallChoices({
    codex: opts.codex !== false,
    cursor: opts.cursor !== false,
    copilot: opts.copilot !== false,
    gemini: opts.gemini !== false,
    opencode: opts.opencode !== false,
    antigravity: opts.antigravity !== false,
  });


  /**
   * The repo's own rules, sent to review. LAST of the network steps because it
   * is the slowest (the server reads each file with the model before it
   * answers) and the only one whose failure changes nothing on this machine.
   */
  const rulesImport =
    !shouldSendRepoRules(opts.importRules, opts.local === true || auth.edition === 'local' ? 'local' : undefined) ||
    bound === null ||
    bound.id === '' ||
    repoRoot === null
      ? null
      : await sendRepoRules({
          endpoints,
          runnerToken: auth.runnerToken,
          workspaceId: auth.workspaceId,
          binding: bound,
          repoRoot,
          importRules: opts.importRules,
          confirm:
            opts.confirmRulesImport ??
            (async (files) =>
              process.stdin.isTTY === true && opts.json !== true
                ? askToSendRules(files)
                : null),
        });

  const harborCommand = await (opts.commandStatus ?? readCommandStatus)(
    process.stdin.isTTY === true && opts.json !== true
  );

  return {
    workspaceName: auth.workspaceName,
    // Kept for the `--json` contract and for callers that predate multi-agent
    // init. It names Claude's file when Claude was configured, and the first
    // agent's otherwise - never an empty string, because a path that is
    // sometimes absent is a path every consumer has to branch on.
    settingsPath: claudeInstall?.configPath ?? installs[0]?.configPath ?? '',
    hooksDir: install.dir,
    removedHooks: install.removed,
    origins: config.origins,
    boundRepo: bound?.originUrl ?? null,
    boundSpace: bound?.spaceName ?? space?.name ?? null,
    notInSpace,
    spaceChoices,
    repoOff,
    outsideRepos: origin === '' ? outsideReposHere(opts.cwd, outsideReposState(config)) : null,
    outsideReposSpace: config.outsideReposSpace ?? null,
    machineReported,
    rulesImport,
    elapsedMs: Date.now() - startedAt,
    installs,
    fellBackToClaude: selection.fellBack,
    retired,
    guardrails,
    harborCommand,
  };
}


/**
 * The binding's Space name when this person cannot read it, else `null`.
 *
 * `GET /spaces` lists the Spaces the caller can read (people, plus workspace
 * people with manage rights in every one), the same reach recall checks, so a Space missing from
 * it is one whose rules and guardrails stay off for them here.
 *
 * A failed read says nothing rather than failing `init`: the binding works
 * either way, and the line says the same thing on the first prompt.
 */
async function spaceIfNotIn(
  apiUrl: string,
  runnerToken: string,
  workspaceId: string,
  binding: RepoBinding
): Promise<string | null> {
  try {
    const readable = await listSpaces(apiUrl, runnerToken, workspaceId);
    if (readable.some((space) => space.id === binding.spaceId)) return null;
    return binding.spaceName ?? null;
  } catch (err) {
    debugNote('the check that this person can read the repo\'s Space', err);
    return null;
  }
}

/** Post this machine's report. `false` for anything but a stored report. */
async function reportMachine(
  apiBase: string,
  workspaceId: string,
  bearerToken: string
): Promise<boolean> {
  try {
    const report = await buildSyncReport();
    const posted = await postSyncReport({ apiBase, workspaceId, bearerToken, report });
    return posted.kind === 'ok';
  } catch (err) {
    debugNote("this machine's report", err);
    return false;
  }
}

/**
 * The machine's answer. A source checkout is a developer's own setup, so it is
 * not judged: `present`. On a terminal, a Windows npm folder missing from PATH
 * is offered the fix rather than only described.
 */
async function readCommandStatus(interactive: boolean): Promise<CommandStatus> {
  if (!isCompiledBinary()) return { kind: 'present' };
  const npmInstalled = classifyInstall(process.execPath, true) === 'npm';
  const deps = systemCommandDeps(bakedVersion() ?? '');
  const status = await commandStatus(npmInstalled, deps);
  return interactive ? offerUserPath(status, deps) : status;
}


/** How an agent is named to a person, where `AgentId` is how it is typed. */
const AGENT_NAME: Record<AgentId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  antigravity: 'Antigravity CLI',
};

/** `a`, `a or b`, `a, b or c`. */
function joinOr(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}

/** Fold a paragraph to the terminal width the rest of this summary is written to. */
function wrap(text: string, width = 76): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line !== '' && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line === '' ? word : `${line} ${word}`;
    }
  }
  if (line !== '') lines.push(line);
  return lines;
}

/** The summary's label column: wide enough for `other repos`, so the values line up. */
const LABEL_WIDTH = 12;
const row = (label: string, value: string): string => `  ${label.padEnd(LABEL_WIDTH)}${value}`;
/** A continuation line under a row's value. */
const SUB = ' '.repeat(2 + LABEL_WIDTH);

/**
 * Where work in a folder with no git remote goes, from `outsideReposState`. The home
 * folder itself stays off whatever the workspace chose (`isHomeFolder`), so there `on`
 * and `paused` read as `home`: `init` names the folders inside it instead.
 */
function outsideReposHere(
  cwd: string,
  state: 'on' | 'off' | 'paused'
): InitResult['outsideRepos'] {
  return state !== 'off' && isHomeFolder(cwd) ? 'home' : state;
}

/** The `this repo` row in a folder with no git remote. */
function noRemoteRow(state: InitResult['outsideRepos'], spaceName: string | null): string {
  const space = outsideReposSpace(spaceName ?? undefined);
  if (state === 'home') return `none: your home folder stays off; folders inside it go to ${space}`;
  if (state === 'on') return `none: this folder isn't a repo, so work here goes to ${space}`;
  if (state === 'paused') {
    return "none: this folder isn't a repo, and Harbor is paused in such folders on this machine";
  }
  return 'none: this folder is not a git repo with an origin';
}

/** The closing paragraph in a folder with no git remote. */
function noRemoteParagraph(state: InitResult['outsideRepos'], spaceName: string | null): string {
  if (state === 'home') return homeFolderLine(spaceName ?? undefined);
  if (state === 'on') {
    return `Harbor is set up. This folder isn't a repo, so work here goes to ${outsideReposSpace(spaceName ?? undefined)}.`;
  }
  if (state === 'paused') {
    return (
      "Harbor is set up. This folder isn't a repo, and Harbor is paused in such " +
      'folders on this machine. Run `harbor on` here to turn it back on.'
    );
  }
  return (
    'Harbor is set up, but it is on in no repo yet: this folder is not a git repo ' +
    'with an origin. Go to the repo you work in and run `harbor bind` there.'
  );
}

/**
 * Human output. `--json` is handled by the caller so this stays a pure render.
 *
 * It says what is on, what is off, and what to do next, in that order.
 */
export function renderInit(
  result: InitResult,
  platform: NodeJS.Platform = process.platform
): string {
  // The workspace and every Space are named by someone with manage rights, off the server, so they are
  // printed clean.
  const workspace = printable(result.workspaceName);
  const spaceChoices = result.spaceChoices.map(printable);
  const lines = [`Harbor is set up. Workspace "${workspace}".`, ''];

  for (const install of result.installs) {
    // The agent id, lower-case, as the user would type it after `--`.
    lines.push(row(install.agent, install.configPath));
    // The two Codex lines that must never be silent. A registered-but-
    // untrusted hook is listed by Codex and never executed, so an install that
    // prints only a path is indistinguishable from one that works.
    if (install.trustSkipped !== null) {
      lines.push(
        `${SUB}⚠ hooks written but NOT trusted: ${install.trustSkipped}`,
        `${SUB}Codex will not run them. Install the Codex CLI (\`npm i -g @openai/codex\`) or Codex in VS Code or Cursor, then run \`harbor init\` again.`
      );
    } else if (install.verifiedHooks !== null && install.verifiedHooks === 0) {
      lines.push(`${SUB}⚠ Codex registered none of our hooks. \`harbor doctor\` has the detail.`);
    } else if (install.verifiedHooks !== null) {
      lines.push(`${SUB}${install.verifiedHooks} hooks trusted`);
    }
  }

  const space = result.boundSpace ? `Space "${printable(result.boundSpace)}"` : 'in no Space yet';
  // The reserved key for work outside a repo is a binding, not a repo anyone runs `bind` in.
  const others = result.origins.filter(
    (o) => o !== result.boundRepo && o !== OUTSIDE_REPOS_ORIGIN
  ).length;
  lines.push(
    row('hooks', result.hooksDir),
    row(
      'this repo',
      result.boundRepo
        ? result.notInSpace
          ? `${result.boundRepo} is connected, but you're not in its Space, see below`
          : `${result.boundRepo} is on, ${space}`
        : result.repoOff === 'declined'
          ? 'off, as you chose'
          : result.repoOff === 'no-bind'
            ? 'off (--no-bind)'
            : result.repoOff === 'needs-space'
              ? 'off until you pick its Space, see below'
              : noRemoteRow(result.outsideRepos, result.outsideReposSpace)
    ),
    row(
      'other repos',
      others > 0
        ? `${others} more on; the rest stay off until you run \`harbor bind\` in them`
        : 'off until you run `harbor bind` inside them'
    ),
    ...(result.harborCommand.kind === 'missing' ? [row('command', 'not installed, see below')] : []),
    ...(result.harborCommand.kind === 'off-path'
      ? [row('command', '⚠ installed, but not on your PATH, see below')]
      : []),
    ...(result.harborCommand.kind === 'path-added'
      ? [row('command', 'harbor, added to your PATH: open a new terminal')]
      : []),
    ...(result.rulesImport ? [row('rules', rulesLine(result.rulesImport))] : []),
    row('took', `${(result.elapsedMs / 1000).toFixed(1)} s`)
  );

  if (result.removedHooks.length > 0) {
    lines.push(
      `${SUB}swept ${result.removedHooks.length} module${
        result.removedHooks.length === 1 ? '' : 's'
      } left by an older install`
    );
  }

  // The `manual` commands inside are printed verbatim: a person has to paste them.
  const retirement = describeRetirement(result.retired);
  if (retirement.length > 0) lines.push('', ...retirement);

  if (result.fellBackToClaude) {
    lines.push(
      '',
      'No agent was detected on this machine, so Claude Code was configured as',
      'the default. Re-run `harbor init` after installing Claude Code or Codex.'
    );
  }
  if (!result.boundRepo) {
    lines.push(
      '',
      ...wrap(
        result.repoOff === 'needs-space'
          ? `Harbor is off in this repo for now: "${workspace}" has ` +
              `${spaceChoices.length} Spaces and there was no terminal to ask which ` +
              `one this repo belongs to. Your Spaces: ${spaceChoices
                .map((name) => `"${name}"`)
                .join(', ')}. Turn it on in the right one with ` +
              `\`${result.harborCommand.kind === 'present' ? 'harbor' : `npx ${CLI_PACKAGE}`} bind --space "<Space>"\`.`
          : result.repoOff === 'declined'
          ? 'Harbor is off in this repo, as you chose. Run `harbor bind` here to turn it on.'
          : result.repoOff === 'no-bind'
            ? 'Harbor is off in this repo. Run `harbor bind` here to turn it on.'
            : noRemoteParagraph(result.outsideRepos, result.outsideReposSpace)
      ),
      // Folders outside a repo are off by default, and this is where a person who
      // ran `init` in one learns the option exists and who turns it on.
      ...(result.outsideRepos === 'off' ? wrap(outsideReposOffLine()) : [])
    );
  }
  if (result.boundRepo && !result.boundSpace) {
    // On, but in no Space: what its sessions learn has no Space to go live in,
    // so it waits in Review. The one consequence nobody would guess from "on".
    lines.push(
      '',
      ...wrap(
        'This repo is on, but in no Space yet, so what its sessions learn waits in Review.' +
          (spaceChoices.length > 0
            ? ` Your Spaces: ${spaceChoices.join(', ')}. Pick one with \`harbor bind --space <Space>\`.`
            : ' Pick one with `harbor bind --space <Space>`, or make one under Get started in the app.')
      )
    );
  }
  if (result.rulesImport?.refused === 'no_space') {
    lines.push(
      '',
      ...wrap(
        `${joinNames(result.rulesImport.files)} ${
          result.rulesImport.files.length === 1 ? 'was' : 'were'
        } not sent to review: a repo's rules belong to its Space. Pick one with ` +
          '`harbor bind --space <Space>`, then run `harbor init` again.'
      )
    );
  }
  lines.push(...commandLines(result.harborCommand, platform));
  // The agent names are words, never one backtick span, so `claude or codex`
  // does not read as a single command.
  const agents = joinOr(result.installs.map((i) => AGENT_NAME[i.agent])) || 'agent';
  const doctor =
    result.harborCommand.kind === 'present'
      ? '`harbor doctor`'
      : result.harborCommand.kind === 'path-added'
        ? '`harbor doctor` in a new terminal'
        : `\`npx ${CLI_PACKAGE} doctor\``;
  // Restart, because a session already open read its hooks and MCP servers
  // when it started, and does not see the ones written a minute ago. The line
  // is shown by the prompt hook where the host has a line for the person: Claude
  // Code and Codex, never Cursor or Copilot (`RECEIPT_GAP`).
  // Named when an agent without one was wired beside them, or the sentence reads as
  // a promise about every agent in the list before it.
  const shown = result.installs.filter((i) => RECEIPT_GAP[i.agent] === null);
  const anchor =
    shown.length === 0
      ? ''
      : shown.length === result.installs.length
        ? ' On your first prompt, Harbor shows a line that starts with ⚓.'
        : ` In ${joinOr(shown.map((i) => AGENT_NAME[i.agent]))}, your first prompt shows a line that starts with ⚓.`;
  // VS Code lists the MCP server init wrote for Copilot, but starts it only when the
  // person does, so until then its agent has hooks and no Harbor tools. Copilot
  // CLI starts it by itself.
  const vscode = result.installs.some((i) => i.agent === 'copilot')
    ? ' In VS Code, start the harbor MCP server once: MCP: List Servers, harbor, Start Server.'
    : '';
  lines.push(
    '',
    ...wrap(
      (result.boundRepo
        ? `Next: open a new ${agents} session in this repo, and restart any that is already open.`
        : `Next: in a repo where Harbor is on, open a new ${agents} session.`) +
        `${anchor}${vscode} Check it any time with ${doctor}.`
    )
  );
  return lines.join('\n');
}

/**
 * Why `harbor` will not run, and what to do. Nothing when it will.
 *
 * One paragraph instead of rewriting every hint above it: each still names
 * the `harbor` command a person will have once this is done.
 */
function commandLines(status: CommandStatus, platform: NodeJS.Platform): string[] {
  if (status.kind === 'present') return [];
  if (status.kind === 'path-added') {
    return [
      '',
      `Added ${status.dir} to your PATH. A terminal reads PATH when it starts,`,
      'so `harbor` works in a new one, not in this one.',
    ];
  }
  if (status.kind === 'missing') {
    return [
      '',
      'There is no `harbor` command on this machine yet, so until there is, each',
      `\`harbor ...\` above runs as \`npx ${CLI_PACKAGE} ...\`. To install it:`,
      '',
      `  npm install -g ${CLI_PACKAGE}`,
    ];
  }
  const dir = status.dir ?? "npm's global folder (`npm prefix -g` names it)";
  if (platform === 'win32') {
    return [
      '',
      `\`harbor\` is installed in ${dir}, but that folder is not on your PATH,`,
      'so a terminal cannot find it. Add it: Start, "Edit environment variables for',
      'your account", Path, Edit, New, paste the folder, OK. Then open a new terminal.',
    ];
  }
  return [
    '',
    `\`harbor\` is installed in ${dir}, but that folder is not on your PATH,`,
    'so a terminal cannot find it. Add this line to your shell profile, then open',
    'a new terminal:',
    '',
    `  export PATH="${status.dir ?? '$(npm prefix -g)/bin'}:$PATH"`,
  ];
}


/** Which credentials `logout` actually took off the machine. */
export interface LogoutResult {
  /** Whether `~/.harbor/auth.json` held a credential, which was cleared. */
  readonly browserCredential: boolean;
  /**
   * Agent config files whose MCP entry (and with it the live workspace bearer)
   * we deleted. Empty when no agent is wired.
   */
  readonly agentConfigs: readonly string[];
  /** Files we could not rewrite, with the reason. Printed, never swallowed. */
  readonly failures: readonly { readonly path: string; readonly error: string }[];
  /** #8 - what Harbor's server said about each credential, asked before deleting. */
  readonly revocations: readonly Revocation[];
}

/**
 * `harbor logout`: remove every credential on this machine, and nothing else.
 *
 * The hooks read their bearer from the MCP entry in the agent's own config
 * (`hooks/_shared.mjs` `readAuthHeader`), not from `auth.json`, so this removes
 * both. It is a logout, not an uninstall: the hooks stay registered, the scripts
 * stay in `~/.harbor/bin`, and the allowlist and synced files stay. `harbor init`
 * signs back in and re-mints; `harbor uninstall` is the other intention.
 *
 * The entry is the bearer, so there is no way to remove the bearer and keep the
 * agent working.
 */
export async function runLogout(
  opts: { readonly fetchImpl?: typeof fetch } = {}
): Promise<LogoutResult> {
  // #8 - cancel on the server FIRST, while the credentials are still here to
  // name themselves. Best effort: the deletion below runs whatever it answers.
  const revocations = await revokeOnServer({ fetchImpl: opts.fetchImpl });

  const auth = await readAuth();
  const browserCredential = auth !== null;
  if (browserCredential) {
    const { clearAuth } = await import('../auth/store.js');
    await clearAuth();
  }

  const agentConfigs: string[] = [];
  const failures: { path: string; error: string }[] = [];

  // Every agent, regardless of what is installed TODAY. An agent the user
  // uninstalled last week still has a live bearer in its config, and that file
  // outlives the app; "we only clear the agents you still run" is exactly how a
  // working credential is left behind by a command called logout.
  const claudeMcp = await claude.readClaudeMcpConfig();
  await strip(
    claude.resolveClaudePaths().mcpConfigPath,
    // Either scope: a repo's copy of the entry carries its own live bearer.
    claude.carriesOurMcpEntry(claudeMcp),
    () => claude.uninstallMcpServer(),
    agentConfigs,
    failures
  );
  const codexConfig = await codex.readCodexConfig();
  await strip(
    codex.resolveCodexPaths().configTomlPath,
    codex.hasMcpServer(codexConfig),
    () => codex.uninstallMcpServer(),
    agentConfigs,
    failures
  );
  const cursorMcpJson = await cursor.readCursorMcpJson();
  await strip(
    cursor.resolveCursorPaths().mcpJsonPath,
    cursor.hasMcpServer(cursorMcpJson),
    () => cursor.uninstallMcpServer(),
    agentConfigs,
    failures
  );
  const copilotMcpConfig = await copilot.readCopilotMcpConfig();
  await strip(
    copilot.resolveCopilotPaths().mcpConfigPath,
    copilot.hasMcpServer(copilotMcpConfig),
    () => copilot.uninstallMcpServer(),
    agentConfigs,
    failures
  );
  const geminiSettings = await gemini.readGeminiSettings();
  await strip(
    resolveGeminiPaths().settingsFile,
    gemini.hasMcpServer(geminiSettings),
    () => gemini.uninstallMcpServer(),
    agentConfigs,
    failures
  );
  const openCodeConfig = await opencode.readOpenCodeConfig();
  await strip(
    await opencode.configPath(),
    opencode.hasMcpServer(openCodeConfig),
    () => opencode.uninstallMcpServer(),
    agentConfigs,
    failures
  );

  return { browserCredential, agentConfigs, failures, revocations };
}

/** One config's removal, recorded either way. Never throws. */
async function strip(
  path: string,
  present: boolean,
  remove: () => Promise<string>,
  removed: string[],
  failures: { path: string; error: string }[]
): Promise<void> {
  if (!present) return;
  try {
    await remove();
    removed.push(path);
  } catch (err) {
    // Collected rather than thrown: a `config.toml` we cannot rewrite must
    // not stop the other two agents being signed out, and a bearer we failed to
    // remove is the one fact this command must never be quiet about.
    failures.push({ path, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * What logout did, and what it deliberately left alone.
 *
 * The "still installed" line is not a footnote. Somebody who signs out
 * and sees nothing else will reasonably assume Harbor is gone; the hooks are
 * still registered and will run on the next prompt, find no bearer, and no-op.
 * That is the correct behaviour and it is invisible, so it gets a sentence.
 */
export function renderLogout(result: LogoutResult): string {
  const lines: string[] = [];
  const removedSomething =
    result.browserCredential || result.agentConfigs.length > 0;

  lines.push(
    removedSomething
      ? 'Signed out. Every credential on this machine is gone:'
      : 'Nothing to sign out of: this machine held no credential.'
  );
  if (result.browserCredential) {
    lines.push(`  ${displayPath(authFile())}`);
  }
  for (const path of result.agentConfigs) {
    lines.push(`  the MCP entry in ${displayPath(path)}`);
  }
  const server = renderRevocations(result.revocations);
  if (server.length > 0) lines.push('', ...server);

  for (const failure of result.failures) {
    lines.push(
      '',
      `⚠ ${displayPath(failure.path)} still holds a live workspace token: ${failure.error}`,
      '  Remove the "harbor" entry from that file by hand, or run `harbor uninstall`.'
    );
  }

  if (removedSomething) {
    lines.push(
      '',
      'The hooks are still installed and will simply do nothing until you sign in',
      'again. `harbor init` signs in and re-wires the agents; `harbor uninstall`',
      'removes Harbor from this machine altogether.'
    );
  }
  return lines.join('\n');
}
