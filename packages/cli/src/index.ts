#!/usr/bin/env node
// `harbor` - installer and health check for the knowledge loop in your terminal.
//
// Scope: an installer and a health check, not a product surface. No `ask`,
// `learnings` or `sources`: the agent reaches those over MCP and a human in the webapp.
//
// Argument parsing is hand-rolled: it is thirty lines against a dependency the `npx`
// cold-start path would pay for on every invocation. The grammar is
// `verb [--flag] [--flag=value] [--flag value]` with nothing nested, so
// `--workspace <id>` is accepted as well as `--workspace=<id>`.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ApiError } from './api.js';
import { bakedVersion, isCompiledBinary } from './build-info.js';

import {
  runBind,
  renderBind,
  NotARepoError,
  SpaceNeededError,
  NotSignedInError,
} from './commands/bind.js';
import { contextToJson, renderContext, runContext } from './commands/context.js';
import { renderScan, runScan, scanToJson } from './commands/scan.js';
import { runDoctor } from './commands/doctor.js';
import { renderInit, renderLogout, runInit, runLogout } from './commands/init.js';
import { openBrowser } from './auth/browser.js';
import { loginToHarbor, runHostedInit } from './edition.js';
import { helpForVerb, mistypedFlag, suggestVerb } from './help-text.js';
import {
  renderUninstall,
  runUninstall,
  uninstallExitCode,
} from './commands/uninstall.js';
import { runStatus } from './commands/status.js';
import { renderToggle, runOff, runOn } from './commands/toggle.js';
import { AllowOnceError, renderAllowOnce, runAllowOnce } from './commands/allow-once.js';
import { NoCommandError, renderCheck, runCheck } from './commands/check.js';
import { DisputeError, renderDispute, runDispute } from './commands/dispute.js';
import { OpenError } from './commands/open.js';
import { renderGuardrailTest, runGuardrailTest } from './commands/guardrail-test.js';
import {
  renderUpdate,
  runUpdate,
  systemUpdateDeps,
  updateExitCode,
} from './commands/update.js';
import { renderReview, runReview, type ReviewAction } from './commands/review.js';
import { RULES_ACTIONS, RULES_USAGE, RulesUsageError, renderRules, runRules, type RulesAction } from './commands/rules.js';
import { SPACES_ACTIONS, SPACES_USAGE, SpacesUsageError, renderSpaces, runSpaces, type SpacesAction } from './commands/spaces.js';
import { HOWTOS_ACTIONS, HOWTOS_USAGE, renderHowTos, runHowTos, type HowTosAction } from './commands/howtos.js';
import { GUARDRAILS_ACTIONS, GUARDRAILS_USAGE, renderGuardrails, runGuardrails, type GuardrailsAction } from './commands/guardrails.js';
import { HANDOFFS_ACTIONS, HANDOFFS_USAGE, renderHandoffs, runHandoffs, type HandoffsAction } from './commands/handoffs.js';
import { HOME_WINDOWS, renderHome, runHome, type HomeWindow } from './commands/home.js';
import { SETTINGS_USAGE, renderSettings, runSettings } from './commands/settings.js';
import { ConsoleUsageError } from './console-format.js';
import { ConfirmNeededError } from './console-prompt.js';
import { IdNotFoundError } from './console-format.js';
import { CLI_PACKAGE } from './cli-package.js';
import { exitCodeForDaily, renderDaily, runDaily } from './daily.js';
import { DEFAULT_LOCAL_SERVER, initEndpoints, localEndpoints, resolveEndpointsWithSaved } from './endpoints.js';
import { offerHarborCommand, renderOffer, systemCommandDeps } from './harbor-command.js';
import { classifyInstall } from './install-kind.js';
import { printable, printableLines } from './printable.js';
import { checksToJson, exitCodeFor, renderChecks } from './render.js';

/**
 * Every verb this CLI answers.
 *
 * **Exported for `surface-contract.test.ts`, which pins it against the
 * surface contract** the CLI owns the config lifecycle and never a product
 * verb (`ask`, `learnings`, `sources`), because those belong to MCP and the
 * webapp. Adding a row here is a contract change, and the test says so.
 */
export const VERBS = [
  'init',
  // The inverse of `init`, and the verb whose absence meant `npm uninstall`
  // left five hooks firing on every prompt with a live bearer in the agent's
  // config. A partner who cannot cleanly leave will say so. See
  // `commands/uninstall.ts`.
  'uninstall',
  'login',
  'logout',
  // The web app in the browser, signed in. Against the local app it trades
  // this machine's credential for a one-time browser link.
  // See `commands/open.ts`.
  'open',
  // The local app serves no page until asked: `harbor ui` is that ask (the
  // same as `open`).
  'ui',
  // The free local edition in one command: `npx harborloop local` starts the
  // app on this machine (in Docker with `--docker`), then runs `init --local`. See
  // `commands/local.ts`.
  'local',
  'bind',
  // What the prompt hook starts once a day, and what a person can run by hand.
  'daily',
  'status',
  // The web app's Review, Knowledge and Spaces pages, in the terminal.
  'review',
  'rules',
  'spaces',
  // And the How-tos, Guardrails, Handoffs and Home pages.
  'howtos',
  'guardrails',
  'handoffs',
  'home',
  'settings',
  'doctor',
  'context',
  // Harbor Guard Part 1: the agents on this machine and the MCP servers each can reach,
  // from their config files. Free, no sign-in, sends nothing. See `commands/scan.ts`.
  'scan',
  'update',
  'on',
  'off',
  // Round 6: what a person does about a guardrail on THIS machine.
  // `check` and `guardrail test` ask the hook's own matcher, locally; `allow-once` lifts
  // one refusal this machine made; `dispute` tells a rule's author it refused wrongly.
  // See the surface contract's note on each.
  'check',
  'guardrail',
  'allow-once',
  'dispute',
  'help',
  'version',
] as const;
type Verb = (typeof VERBS)[number];

interface ParsedArgs {
  readonly verb: Verb;
  readonly flags: Readonly<Record<string, string | true>>;
  /** The words after the verb that are not flags: `allow-once <code>`, `dispute <code> "<why>"`. */
  readonly rest: readonly string[];
  /** Every word after a bare `--`, untouched: `harbor check -- git push --force`. */
  readonly afterDashes: readonly string[] | null;
}

/**
 * Flags that take a value, and so may be written `--flag value`.
 *
 * An explicit list rather than "consume the next word after any flag": every
 * other flag here is a boolean, and a greedy rule would turn `harbor bind --json
 * my-project` into `json: 'my-project'` with no project bound and no error.
 */
export const VALUE_FLAGS = new Set([
  'workspace', 'project', 'cwd', 'days', 'because', 'server', 'server-package', 'space',
]);

/**
 * The Space a command was given. `--project` is its name from before a project was
 * called a Space (0.7.0): it still works, so a script written then keeps running,
 * and the help offers only `--space`. `--space` wins when both are typed.
 */
export function spaceFlag(flags: Readonly<Record<string, string | true>>): string | undefined {
  if (typeof flags.space === 'string') return flags.space;
  return typeof flags.project === 'string' ? flags.project : undefined;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  let afterDashes: string[] | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    // After `check`, everything past a bare `--` is the command to check, flags and
    // all, so `harbor check -- git push --force` does not read `--force` as harbor's own.
    // Every other verb skips a bare `--` as it always did, so a wrapper that passes one
    // through (`harbor -- init`) still reaches its verb.
    if (arg === '--') {
      if (positional[0] !== 'check') continue;
      afterDashes = argv.slice(i + 1);
      break;
    }
    if (arg.startsWith('--')) {
      const [name, ...rest] = arg.slice(2).split('=');
      if (rest.length > 0) {
        flags[name!] = rest.join('=');
        continue;
      }
      const next = argv[i + 1];
      // A value that itself starts with `-` is not consumed: it is far more
      // likely the next flag than an id, and `--flag=-value` stays available
      // for the genuine case.
      if (VALUE_FLAGS.has(name!) && next !== undefined && !next.startsWith('-')) {
        flags[name!] = next;
        i += 1;
        continue;
      }
      flags[name!] = true;
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      flags[arg.slice(1)] = true;
      continue;
    }
    positional.push(arg);
  }
  const first = positional[0];
  // `harbor --version` is honoured only with no verb present, so `harbor doctor --json`
  // keeps its flags to itself and a future `--version` flag on a subcommand stays free.
  const rest = positional.slice(1);
  if (first === undefined) {
    if (flags.version === true || flags.v === true) return { verb: 'version', flags, rest, afterDashes };
  }
  // `--help` is honoured with a verb too: asking a command what its flags are must
  // never be the same keystrokes as running it (`harbor init --help` must not open a
  // browser, nor `harbor off --help` rewrite the pause state). `--version` stays
  // gated on the bare form: nobody expects `harbor doctor --version` to mean anything.
  if (flags.help === true || flags.h === true) {
    // `harbor init --help` prints init's part of the help, not all of it.
    if (first !== undefined && first !== 'help' && (VERBS as readonly string[]).includes(first)) {
      flags.helpFor = first;
    }
    return { verb: 'help', flags, rest, afterDashes };
  }
  const verb = (VERBS as readonly string[]).includes(first ?? '')
    ? (first as Verb)
    : first === undefined
      ? 'help'
      : ('help' as Verb);
  // A mistyped verb must not silently print help and exit 0 - that reads as
  // success to a script. `unknownVerb` is carried through as a flag so `main`
  // can exit non-zero while still showing the usage text.
  if (first !== undefined && !(VERBS as readonly string[]).includes(first)) {
    flags.unknownVerb = first;
  }
  // `bind --space x` and `bind x` should both work; the bare form is common.
  // `--project` is the flag's name from before 0.7.0, still read (`spaceFlag`).
  if (verb === 'bind' && positional[1] && flags.space === undefined && flags.project === undefined) {
    flags.space = positional[1];
  }
  return { verb, flags, rest, afterDashes };
}

/**
 * The help on a machine signed in to the Harbor app on this machine.
 */
const LOCAL_FOOTER = 'Points at the Harbor app on this machine.';
const NEW_MACHINE_FOOTER = 'Not set up on this machine yet: run harbor local.';
export const LOCAL_USAGE = `harbor: your coding agents' memory, on this machine

  harbor local           set Harbor up on this machine, or start it again: the app
                        (--docker runs it in Docker), your coding agents and this
                        repo; it opens no web page (harbor ui does)
                        (no account and no AI key needed; harbor local keys adds
                         one for a few extras; harbor local stop stops the app,
                         your rules stay)
  harbor init            connect your coding agents and turn Harbor on in this repo
                        (--local signs in to the app on this machine, no browser;
                         --server <url> when it is not at http://localhost:4100;
                         --codex/--no-codex, --cursor/--no-cursor,
                         --copilot/--no-copilot; --no-bind leaves this repo off)
                        (asks before sending this repo's committed CLAUDE.md and
                         AGENTS.md to your Review page once, as proposals you
                         approve; --import-rules sends without asking,
                         --no-import-rules neither asks nor sends)
  harbor ui              the web app in your browser, signed in with a one-time link;
                        the app serves no page until you ask (harbor open is the
                        same; --no-browser prints the link instead)
  harbor doctor          is it actually working?  (--offline, --json)
  harbor status          this repo, from local files only
  harbor context         what this machine pays for on every turn, and who put it there
                        (--verbose lists every skill, --json)
  harbor scan            the coding agents on this machine and the MCP servers each
                        one can reach; sends nothing  (--json)
  harbor bind [Space]    turn Harbor on in this repo, in a Space (the only one,
                        or it asks); on a bound repo, moves it to that Space
  harbor review          what waits for review, one at a time: approve, edit, dismiss
                        (--list; approve <id> ... or approve --all; dismiss <id> ...)
  harbor rules           what agents get: rules and memories  (--archived, --space <Space>, --all)
                        (search <words>; add "<text>" [--space <Space>];
                         edit <id> "<text>"; rm <id> archives; restore <id>)
  harbor spaces          your Spaces, with their repos and rules
                        (add <name>; rename <name> <new name>; rm <name>)
  harbor howtos          the how-tos agents saved  (show <id> with its versions;
                         revert <id> <version>; archive <id>)
  harbor guardrails      what stops an agent, and how often each caught something
                        (mode <id> observe|hold|block; rm <id>)
  harbor handoffs        the handoffs you left  (--to-me; withdraw <id>)
  harbor home            the Home page's numbers  (--days 7|30|90)
  harbor settings        how Harbor learns: capture mode, learning from corrections,
                        archiving unused rules, characters per lookup
                        (settings <name> <value>; settings help lists the values)
  harbor off             pause this repo   (--capture keeps recall, --global)
  harbor on              resume            (--global)
  harbor check "<cmd>"   which guardrail stops this command here, and what the agent
                        would read; runs nothing, sends nothing
  harbor guardrail test [rule]
                        how often each rule would have fired over this machine's
                        agent history  (--days 30)
  harbor allow-once <code> --because "<why>"
                        let the one call a guardrail just refused run once, with
                        your reason on the rule's record
  harbor update          bring this machine to the latest release, hooks included
                        (--check reports without installing anything)
  harbor login --local   sign in to the app on this machine again
  harbor logout          remove every credential on this machine, including the
                        one in each agent's config that the hooks read
  harbor uninstall       take Harbor off this machine: hooks, MCP entries and
                        ~/.harbor (the app and your rules stay; stop the app with
                        harbor local stop)

${LOCAL_FOOTER}
`;

/**
 * The command `harbor check` was asked about, written quoted or not.
 *
 * Read off the raw words, not the parsed flags: `harbor check git push --force` would
 * otherwise lose `--force` to the flag parser and report on `git push`, a different
 * command with a different answer. Only `check`'s own `--json` and `--cwd <dir>` are
 * taken out; after a bare `--` nothing is.
 */
export function checkedCommand(argv: readonly string[], afterDashes: readonly string[] | null): string {
  if (afterDashes !== null) return afterDashes.join(' ');
  const words = argv.slice(argv.indexOf('check') + 1);
  const kept: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === '--json' || word.startsWith('--cwd=')) continue;
    if (word === '--cwd') {
      i += 1;
      continue;
    }
    kept.push(word);
  }
  return kept.join(' ');
}

function output(json: boolean, jsonValue: unknown, text: string): void {
  process.stdout.write(json ? `${JSON.stringify(jsonValue, null, 2)}\n` : `${text}\n`);
}

/**
 * `--import-rules` / `--no-import-rules`, for `init` and `bind` alike. Absent
 * asks on a terminal and sends nothing without one.
 */
function importRulesFlag(flags: ParsedArgs['flags']): boolean | undefined {
  if (flags['no-import-rules'] === true) return false;
  return flags['import-rules'] === true ? true : undefined;
}

/**
 * The Node the local app runs on. From source that is this process; the
 * compiled binary is not Node, so it is the `node` on PATH, or none (empty).
 */
function nodeForApp(
  find: () => import('./commands/local.js').NodeRuntime | null
): { nodePath: string; nodeVersion: string } {
  if (!isCompiledBinary()) return { nodePath: process.execPath, nodeVersion: process.versions.node };
  const found = find();
  return found ? { nodePath: found.path, nodeVersion: found.version } : { nodePath: '', nodeVersion: '' };
}

/** What `commands/local.ts` runs on: this process, this terminal, this machine. */
async function localDeps(flags: ParsedArgs['flags']): Promise<import('./commands/local.js').LocalDeps> {
  const local = await import('./commands/local.js');
  const { readCliVersion } = await import('./machine.js');
  const version = await readCliVersion();
  // `--docker` picks Docker for a new install; an existing one keeps its own.
  const env = flags.docker === true ? { ...process.env, HARBOR_LOCAL_DOCKER: '1' } : process.env;
  return {
    env,
    run: local.systemRun(local.composeEnv(env, version)),
    askHidden: local.terminalAskHidden(),
    fetchImpl: fetch,
    say: (line) => process.stderr.write(`harbor: ${line}\n`),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    version,
    command: classifyInstall(process.execPath, isCompiledBinary()) === 'npx' ? `npx ${CLI_PACKAGE}` : 'harbor',
    startDetached: local.systemStartDetached(env),
    signal: local.systemSignal,
    isRoot: process.getuid?.() === 0,
    // The compiled binary is not Node: the app runs on the `node` on PATH. An
    // empty path tells `harbor local` there is none.
    ...nodeForApp(() => local.pathNode(env)),
  };
}

/**
 * `harbor local [keys|stop]` (`commands/local.ts`). Setting up ends in the
 * same `init --local` a person would type, run here in-process. It opens no
 * browser: `harbor ui` does that.
 */
async function runLocalVerb(rest: readonly string[], flags: ParsedArgs['flags']): Promise<number> {
  const local = await import('./commands/local.js');
  const deps = await localDeps(flags);
  const env = deps.env;
  const options = { serverPackage: typeof flags['server-package'] === 'string' ? flags['server-package'] : null };
  const sub = rest[0] ?? 'setup';
  let server: string;
  try {
    server = local.localServerUrl(env);
    if (sub === 'keys') {
      if (await local.runLocalKeys(deps)) await local.runLocalUp(deps);
      return 0;
    }
    if (sub === 'stop') {
      await local.runLocalStop(deps);
      return 0;
    }
    if (sub !== 'setup') {
      process.stderr.write(`harbor local takes keys or stop, or nothing to set up; not "${sub}".\n`);
      return 2;
    }
    await local.runLocalUp(deps, options);
  } catch (err) {
    if (err instanceof local.LocalSetupError) {
      process.stderr.write(`harbor: ${err.message}\n`);
      return 1;
    }
    throw err;
  }
  deps.say('connecting your coding agents and this repo');
  const passed = ['codex', 'cursor', 'copilot', 'import-rules']
    .flatMap((name) => [flags[name] === true ? `--${name}` : null, flags[`no-${name}`] === true ? `--no-${name}` : null])
    .filter((flag): flag is string => flag !== null);
  if (flags['no-bind'] === true) passed.push('--no-bind');
  const initCode = await main(['init', '--local', ...(server === DEFAULT_LOCAL_SERVER ? [] : ['--server', server]), ...passed]);
  if (initCode !== 0) return initCode;
  // No browser: the app runs for the agents, and its web page waits for `ui`.
  deps.say('done. Start a session in your coding agent: what it learns is saved in Harbor and recalled next time.');
  deps.say(`to see your rules in the browser: ${deps.command} ui`);
  return 0;
}

export async function main(argv: readonly string[]): Promise<number> {
  const { verb, flags, rest, afterDashes } = parseArgs(argv);
  // A near-miss flag (`--josn`) would otherwise be ignored and the command run without it.
  const typo = mistypedFlag(flags);
  if (typo !== null) {
    process.stderr.write(`harbor: there is no flag --${typo.typed}. Did you mean --${typo.meant}?\n`);
    return 2;
  }
  const json = flags.json === true;
  const cwd = typeof flags.cwd === 'string' ? flags.cwd : process.cwd();
  // `--local` / `--server <origin>` name a local app.
  // Without them the server is the one this machine's sign-in saved, so a
  // machine signed in to a local app keeps using it with nothing exported.
  const namedLocal = flags.local === true || typeof flags.server === 'string';
  const local = namedLocal;
  const endpoints = namedLocal
    ? localEndpoints(typeof flags.server === 'string' ? flags.server : DEFAULT_LOCAL_SERVER)
    : resolveEndpointsWithSaved(await (await import('./auth/store.js')).readAuth());

  switch (verb) {
    case 'version': {
      // Prefer the version fixed at compile time (`bakedVersion`, fed from
      // `package.json` at build time), then fall back to reading `package.json`
      // beside `dist`. See build-info.ts.
      const baked = bakedVersion();
      if (baked !== undefined) {
        output(json, { version: baked }, baked);
        return 0;
      }
      const { readFile } = await import('node:fs/promises');
      const { fileURLToPath } = await import('node:url');
      const { dirname, join } = await import('node:path');
      const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { version: string };
      output(json, { version: pkg.version }, pkg.version);
      return 0;
    }

    case 'help': {
      const { readAuth } = await import('./auth/store.js');
      const auth = await readAuth().catch(() => null);
      const text = auth === null ? LOCAL_USAGE.replace(LOCAL_FOOTER, NEW_MACHINE_FOOTER) : LOCAL_USAGE;
      // A mistyped command gets one line with the nearest real one, not the
      // whole help, and a non-zero exit so a script sees it failed.
      if (typeof flags.unknownVerb === 'string') {
        const near = suggestVerb(flags.unknownVerb, VERBS);
        process.stderr.write(
          `harbor: there is no command "${flags.unknownVerb}".` +
            (near !== null ? ` Did you mean: harbor ${near}?` : '') +
            ' harbor help lists every command.\n'
        );
        return 2;
      }
      const verbHelp = typeof flags.helpFor === 'string' ? helpForVerb(text, flags.helpFor) : null;
      process.stdout.write(verbHelp ?? text);
      return 0;
    }

    case 'init': {
      const hostedInit = await runHostedInit({
        cwd, endpoints, flags, local, output: (data, line) => output(json, data, line),
      });
      if (hostedInit !== null) return hostedInit;

      // Run through npx, `init` leaves no `harbor` behind, and every hint it
      // prints names one (`harbor-command.ts`). Offered on a terminal only.
      const version = bakedVersion();
      if (
        !json &&
        process.stdin.isTTY === true &&
        version !== undefined &&
        classifyInstall(process.execPath, isCompiledBinary()) === 'npx'
      ) {
        const offer = await offerHarborCommand(argv, systemCommandDeps(version));
        if (offer.kind === 'handed-off') return offer.code;
        const said = renderOffer(offer);
        if (said !== null) process.stderr.write(`${said}\n\n`);
      }
      const initLocal = true;
      const result = await runInit({
        cwd,
        endpoints: initEndpoints(endpoints, { named: local, local: initLocal }),
        local: initLocal,
        workspaceId: typeof flags.workspace === 'string' ? flags.workspace : undefined,
        bind: flags['no-bind'] === true ? false : undefined,
        // Absent, so detect. Either flag is absolute: naming an agent tells us
        // something detection cannot know (it is about to be installed; it is
        // installed and they do not want it wired).
        codex:
          flags['no-codex'] === true ? false : flags.codex === true ? true : undefined,
        cursor:
          flags['no-cursor'] === true ? false : flags.cursor === true ? true : undefined,
        copilot:
          flags['no-copilot'] === true ? false : flags.copilot === true ? true : undefined,
        // Absent, so ask on a terminal, send nothing without one. A bound repo's
        // committed CLAUDE.md / AGENTS.md go to review once, as proposals
        // nobody sees live until a person approves.
        importRules: importRulesFlag(flags),
      });
      output(json, result, renderInit(result));
      return 0;
    }

    case 'login': {
      const workspaceId = typeof flags.workspace === 'string' ? flags.workspace : undefined;
      const { auth, reused } = await loginToHarbor(endpoints, { local, workspaceId });
      output(
        json,
        { workspace: auth.workspaceName, reused },
        reused
          ? `Already signed in to "${printable(auth.workspaceName)}".`
          : `Signed in to "${printable(auth.workspaceName)}".`
      );
      return 0;
    }

    // It clears `~/.harbor/auth.json` AND the MCP entry every agent config
    // holds, because the hooks read their bearer from the latter: a logout that
    // left it behind printed "Credential removed" over a machine that kept
    // pulling and pushing the workspace's knowledge. See `runLogout`.
    case 'open':
    case 'ui': {
      const { runOpen, renderOpen, savedLocalToken } = await import('./commands/open.js');
      const result = await runOpen({
        endpoints,
        localToken: () => savedLocalToken(endpoints),
        openBrowser,
        noBrowser: flags['no-browser'] === true,
        // A stopped app on this machine is started first, not reported.
        startLocalApp: async () => {
          const local = await import('./commands/local.js');
          if (!(await local.localAppInstalled(process.env))) {
            throw new OpenError('The Harbor app is not set up on this machine yet. Run harbor local to set it up.');
          }
          try {
            await local.runLocalUp(await localDeps(flags));
          } catch (err) {
            if (err instanceof local.LocalSetupError) throw new OpenError(err.message);
            throw err;
          }
        },
      });
      output(json, result, renderOpen(result));
      return 0;
    }

    case 'local': {
      return runLocalVerb(rest, flags);
    }

    case 'logout': {
      const result = await runLogout();
      output(json, result, renderLogout(result));
      // A bearer we could not remove is a credential still live on this
      // machine, and a script that only reads the exit code has to learn that.
      return result.failures.length > 0 ? 1 : 0;
    }

    /**
     * Finding 40 - the exit. `init` installs the hooks as HARDLINKS to the
     * binary, so `npm uninstall -g harborloop` takes the `harbor` command away
     * and leaves everything it installed running. This is the command that was
     * missing, and every function it calls has existed for weeks.
     */
    case 'uninstall': {
      const result = await runUninstall();
      output(json, result, renderUninstall(result));
      return uninstallExitCode(result);
    }

    case 'bind': {
      const command =
        classifyInstall(process.execPath, isCompiledBinary()) === 'npx' ? `npx ${CLI_PACKAGE}` : 'harbor';
      const result = await runBind({
        cwd,
        endpoints,
        space: spaceFlag(flags),
        // `--json` is a script reading the answer: it is never asked a question.
        interactive: !json && process.stdin.isTTY === true,
        command,
        importRules: importRulesFlag(flags),
      });
      output(json, result, renderBind(result, command));
      return 0;
    }

    case 'daily': {
      const report = await runDaily({ endpoints });
      output(json, report, renderDaily(report));
      return exitCodeForDaily(report);
    }

    case 'status': {
      const checks = await runStatus({ cwd });
      output(json, checksToJson(checks), renderChecks(checks));
      return exitCodeFor(checks);
    }

    /**
     * Exits 0 even when the stored workspace is stale. The command answered
     * the question it was asked - "what can I reach?" - and the stale line is
     * the answer, not a failure of the listing. `doctor` is what fails on a
     * broken credential; two commands reporting the same fault as an error code
     * is how a script ends up retrying the wrong one.
     */

    case 'review': {
      const sub = rest[0];
      const action: ReviewAction =
        sub === 'approve' || sub === 'dismiss'
          ? sub
          : flags.list === true || json || process.stdin.isTTY !== true
            ? 'list'
            : 'walk';
      if (sub !== undefined && action !== 'approve' && action !== 'dismiss') {
        process.stderr.write('harbor review [--list] | approve <id> ... | approve --all | dismiss <id> ...\n');
        return 1;
      }
      const ids = rest.slice(1);
      if ((action === 'approve' && ids.length === 0 && flags.all !== true) || (action === 'dismiss' && ids.length === 0)) {
        process.stderr.write(`harbor review ${action} <id> [<id> ...]${action === 'approve' ? '   or   --all' : ''}\n`);
        return 1;
      }
      const result = await runReview({ endpoints, action, ids, all: flags.all === true });
      output(json, result, renderReview(result, { all: action === 'list' && flags.all === true }));
      return result.failures.length > 0 ? 1 : 0;
    }

    case 'rules': {
      const sub = rest[0] ?? 'list';
      if (!(RULES_ACTIONS as readonly string[]).includes(sub)) {
        process.stderr.write(`${RULES_USAGE}\n`);
        return 1;
      }
      const space = spaceFlag(flags);
      const result = await runRules({
        endpoints,
        action: sub as RulesAction,
        args: rest.slice(1),
        archived: flags.archived === true,
        ...(space === undefined ? {} : { space }),
      });
      output(json, result, renderRules(result, { all: flags.all === true }));
      return 0;
    }

    case 'howtos': {
      const sub = rest[0] ?? 'list';
      if (!(HOWTOS_ACTIONS as readonly string[]).includes(sub)) {
        process.stderr.write(`${HOWTOS_USAGE}\n`);
        return 1;
      }
      const result = await runHowTos({
        endpoints,
        action: sub as HowTosAction,
        args: rest.slice(1),
        interactive: !json && process.stdin.isTTY === true,
        yes: flags.yes === true,
      });
      output(json, result, renderHowTos(result, { all: flags.all === true }));
      return 0;
    }

    case 'guardrails': {
      const sub = rest[0] ?? 'list';
      if (!(GUARDRAILS_ACTIONS as readonly string[]).includes(sub)) {
        process.stderr.write(`${GUARDRAILS_USAGE}\n`);
        return 1;
      }
      const result = await runGuardrails({
        endpoints,
        action: sub as GuardrailsAction,
        args: rest.slice(1),
        interactive: !json && process.stdin.isTTY === true,
        yes: flags.yes === true,
      });
      output(json, result, renderGuardrails(result, { all: flags.all === true }));
      return 0;
    }

    case 'handoffs': {
      const sub = rest[0] ?? 'list';
      if (!(HANDOFFS_ACTIONS as readonly string[]).includes(sub)) {
        process.stderr.write(`${HANDOFFS_USAGE}\n`);
        return 1;
      }
      const result = await runHandoffs({
        endpoints,
        action: sub as HandoffsAction,
        args: rest.slice(1),
        toMe: flags['to-me'] === true,
      });
      output(json, result, renderHandoffs(result, { all: flags.all === true }));
      return 0;
    }

    case 'home': {
      const days = typeof flags.days === 'string' ? Number.parseInt(flags.days, 10) : 30;
      if (!(HOME_WINDOWS as readonly number[]).includes(days)) {
        process.stderr.write('harbor home [--days 7|30|90]\n');
        return 1;
      }
      const result = await runHome({ endpoints, days: days as HomeWindow });
      output(json, result, renderHome(result));
      return 0;
    }

    case 'settings': {
      // The values are fixed, so `settings help` answers offline, with no sign-in.
      if (rest[0] === 'help') {
        output(json, { usage: SETTINGS_USAGE }, SETTINGS_USAGE);
        return 0;
      }
      const result = await runSettings({
        endpoints,
        ...(rest[0] === undefined ? {} : { name: rest[0] }),
        ...(rest[1] === undefined ? {} : { value: rest.slice(1).join(' ') }),
        interactive: !json && process.stdin.isTTY === true,
        yes: flags.yes === true,
      });
      output(json, result, renderSettings(result));
      return 0;
    }

    case 'spaces': {
      const sub = rest[0] ?? 'list';
      if (!(SPACES_ACTIONS as readonly string[]).includes(sub)) {
        process.stderr.write(`${SPACES_USAGE}\n`);
        return 1;
      }
      const result = await runSpaces({
        endpoints,
        action: sub as SpacesAction,
        args: rest.slice(1),
        interactive: !json && process.stdin.isTTY === true,
        yes: flags.yes === true,
      });
      output(json, result, renderSpaces(result));
      return 0;
    }

    // The half of an update that `npm install -g` does not do. `init`
    // hardlinks the hooks to the binary running it, so installing a new version
    // without re-running `init` leaves the hooks on the old one, and running
    // `init` from the old binary re-links the old one. Only a verb that does
    // both, in that order, converges the machine. See `commands/update.ts`.
    case 'update': {
      const result = await runUpdate({ check: flags.check === true }, systemUpdateDeps());
      output(json, result, renderUpdate(result));
      return updateExitCode(result);
    }

    case 'doctor': {
      const report = await runDoctor({
        cwd,
        endpoints,
        offline: flags.offline === true,
        windowDays:
          typeof flags.days === 'string' ? Number.parseInt(flags.days, 10) : undefined,
      });
      output(
        json,
        { checks: checksToJson(report.checks), metrics: report.metrics },
        renderChecks(report.checks)
      );
      return exitCodeFor(report.checks);
    }

    // The always-on budget. `doctor`'s sibling: a health check for what
    // a session COSTS rather than for whether it is wired up, read off this
    // machine's own disk with no server in the loop.
    // Not a product verb - it answers a question about THIS MACHINE, not
    // about the workspace's knowledge, so it raises no authorization question and
    // `surface-contract.test.ts` lists it under the config lifecycle.
    case 'context': {
      const result = await runContext({ cwd, verbose: flags.verbose === true });
      output(json, contextToJson(result), renderContext(result));
      // Always 0. There is no failing budget - a large one is a finding, not
      // an error, and a CLI that exits non-zero over `you have 134 skills` is one
      // people learn to run with `|| true`.
      return 0;
    }

    case 'scan': {
      const result = await runScan({ cwd });
      output(json, scanToJson(result), renderScan(result));
      // Always 0, like `context`: what is on the machine is a finding, not an error, and
      // a broken config file is a line in the output.
      return 0;
    }

    case 'off': {
      const result = await runOff({
        cwd,
        captureOnly: flags.capture === true,
        receiptOnly: flags.receipt === true,
        global: flags.global === true,
      });
      output(json, result, renderToggle(result));
      return 0;
    }

    case 'check': {
      const result = await runCheck({ cwd, command: checkedCommand(argv, afterDashes) });
      output(json, result, renderCheck(result));
      return 0;
    }

    case 'guardrail': {
      if (rest[0] !== 'test') {
        process.stderr.write('harbor guardrail test [rule] [--days 30] [--share]\n');
        return 1;
      }
      const days = typeof flags.days === 'string' ? Number.parseInt(flags.days, 10) : 30;
      const result = await runGuardrailTest({
        cwd,
        ...(rest[1] === undefined ? {} : { rule: rest[1] }),
        days: Number.isFinite(days) && days > 0 ? Math.min(days, 365) : 30,
        share: flags.share === true,
        endpoints,
      });
      output(json, result, renderGuardrailTest(result));
      return result.unknownRule === null ? 0 : 1;
    }

    case 'allow-once': {
      const result = runAllowOnce({
        code: rest[0] ?? '',
        because: typeof flags.because === 'string' ? flags.because : '',
      });
      output(json, result, renderAllowOnce(result));
      return 0;
    }

    case 'dispute': {
      const result = await runDispute({
        cwd,
        target: rest[0] ?? '',
        reason: rest.slice(1).join(' '),
        endpoints,
      });
      output(json, result, renderDispute(result));
      return 0;
    }

    case 'on': {
      const result = await runOn({
        cwd,
        receiptOnly: flags.receipt === true,
        global: flags.global === true,
      });
      output(json, result, renderToggle(result));
      return 0;
    }
    default:
      throw new Error(`No handler for ${verb}`);
  }
}

/**
 * Turn a thrown error into one useful line.
 *
 * Stack traces are for us; a user who typed `harbor bind` in the wrong directory
 * needs a sentence, and `--debug` is there for the times that is not enough.
 *
 * A message can quote the server (a Space list, a name, an error body), so every
 * line printed here is cleaned of escape codes, lines kept. Exported for
 * `cli-terminal-escapes.test.ts`, which prints through it as the bin does.
 */
export async function reportError(err: unknown, debug: boolean): Promise<void> {
  const say = (text: string): boolean => process.stderr.write(`${printableLines(text)}\n`);
  if (debug) {
    say((err as Error).stack ?? String(err));
    return;
  }
  if (
    err instanceof NotSignedInError ||
    err instanceof NotARepoError ||
    err instanceof SpaceNeededError ||
    err instanceof AllowOnceError ||
    err instanceof DisputeError ||
    err instanceof OpenError ||
    err instanceof NoCommandError ||
    err instanceof IdNotFoundError ||
    err instanceof RulesUsageError ||
    err instanceof SpacesUsageError ||
    err instanceof ConsoleUsageError ||
    err instanceof ConfirmNeededError
  ) {
    say(err.message);
    return;
  }
  // The server's own 401 sentence, "Please include a valid session token in
  // your request", says neither what happened nor what to do. The commands that
  // reach here all send this machine's credential, so say which one was
  // refused and why. See `auth/refused.ts`.
  if (err instanceof ApiError && err.kind === 'unauthorized') {
    const { refusedCredentialMessage, statedReason } = await import('./auth/refused.js');
    say(await refusedCredentialMessage(process.env, new Date(), statedReason(err.body, err.message)));
    return;
  }
  say((err as Error).message ?? String(err));
}

/**
 * Was this module run as the program, rather than imported?
 *
 * `npm` installs a bin as a symlink, so `argv[1]` is the symlink as invoked while
 * `import.meta.url` is the path Node resolved it to: a plain string compare never
 * matches once installed. Both sides are resolved through `realpath`, so a symlink,
 * a `pnpm` store hardlink and a `file:` install agree. `fileURLToPath` handles paths
 * with a space or `#` and Windows paths, which a `file://${path}` template does not.
 */
export function isProgramEntry(
  argv1: string | undefined,
  moduleUrl: string,
  resolve: (path: string) => string = realpathSync
): boolean {
  if (argv1 === undefined) return false;
  let modulePath: string;
  try {
    modulePath = fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
  try {
    return resolve(argv1) === resolve(modulePath);
  } catch {
    // The compiled binary runs from a virtual filesystem (bun's `/$bunfs/root/harbor`),
    // where `realpath` throws ENOENT on both paths even though they are already the
    // same string. Falling back to the literal comparison keeps the symlink case:
    // resolving is how a symlinked bin is recognised, never what makes two paths equal.
    return argv1 === modulePath;
  }
}

// The compiled binary never asks. `binary-entry.mjs` imports this module only
// when it is running as the CLI, so there is nothing to work out, and working it out
// from paths fails on Windows (`harbor.exe --version` printed nothing and exited 0).
if (isCompiledBinary() || isProgramEntry(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch(async (err: unknown) => {
      process.exitCode = 1;
      await reportError(err, process.argv.includes('--debug'));
    });
}
