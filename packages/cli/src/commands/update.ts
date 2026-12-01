// `harbor update`: make this machine current.
//
// It installs the latest release if this machine is behind, then re-runs `init`
// from the newly installed binary so the hooks point at it. `init` hardlinks the
// hooks to the binary that runs it, so running it from the old process would
// re-link the old binary. `npm install -g` alone leaves the hooks behind.
//
// Every step is a seam (`run`, `capture`, `release`, `hooksCurrent`) so the
// command can be tested without spawning a package manager.

import { spawn } from 'node:child_process';

import { isCompiledBinary } from '../build-info.js';
import { CLI_PACKAGE } from '../cli-package.js';
import { refreshCliRelease, type ReleaseCheck } from '../cli-release.js';
import { hookScriptsAreCurrent } from '../install-hooks.js';
import { initArgv, readInstallChoices } from '../install-choices.js';
import { classifyInstall, type InstallKind } from '../install-kind.js';
import { anyHookRegistered } from '../providers/registration.js';

/** The wrapper package. The six platform packages come with it. */
export const PACKAGE = CLI_PACKAGE;

export interface UpdateOptions {
  /** Report the verdict and change nothing. */
  readonly check: boolean;
}

export interface UpdateDeps {
  /** Run with the user's terminal attached; resolves to the exit code. */
  readonly run: (command: string, args: readonly string[]) => Promise<number>;
  /** Run and capture stdout, or `null` when the command could not run at all. */
  readonly capture: (command: string, args: readonly string[]) => Promise<string | null>;
  readonly release: () => Promise<ReleaseCheck>;
  readonly hooksCurrent: () => Promise<boolean>;
  /**
   * Whether any agent config on this machine registers one of our hooks.
   *
   * A separate seam from `hooksCurrent`, because the two can disagree.
   * `hooksCurrent` compares files in `~/.harbor/bin` against the ones this
   * build ships; an agent that never learned to run them is invisible to it. A
   * machine whose `init` failed halfway has perfect scripts and no registration.
   */
  readonly hooksRegistered: () => Promise<boolean>;
  /**
   * The argv to re-run `init` with: `['init']` plus whatever the last `init`
   * on this machine was told to leave alone.
   *
   * Not a constant: re-running `init` with no flags would wire Codex into a
   * machine set up with `--no-codex`. An update is not the moment to re-open a
   * decision the person already made.
   */
  readonly initArgs: () => Promise<readonly string[]>;
  readonly execPath: string;
  readonly platform: NodeJS.Platform;
  readonly compiled: boolean;
}

export type UpdateResult =
  /** `--check`. Nothing was installed and nothing was re-wired. */
  | {
      readonly kind: 'checked';
      readonly current: string;
      readonly latest: string;
      readonly behind: boolean;
      readonly install: InstallKind;
      readonly hooksCurrent: boolean;
      /** Whether any agent will actually run them. See `UpdateDeps`. */
      readonly hooksRegistered: boolean;
    }
  /** Installed and re-wired. The only fully successful outcome. */
  | { readonly kind: 'updated'; readonly from: string; readonly to: string }
  /** Already latest, but the hooks pointed elsewhere; `init` fixed that. */
  | { readonly kind: 'rewired'; readonly version: string }
  /** Latest, hooks current. Nothing to do. */
  | { readonly kind: 'current'; readonly version: string }
  /** Behind, and this install is not one npm can replace. */
  | {
      readonly kind: 'manual';
      readonly install: InstallKind;
      readonly current: string;
      readonly latest: string;
    }
  /** Latest, hooks stale, and no binary we can name to re-run `init` with. */
  | { readonly kind: 'rewire-needed'; readonly version: string; readonly install: InstallKind }
  /** The registry could not be read, or this build cannot say its own version. */
  | { readonly kind: 'unreachable' }
  /** npm installed the new version and a DIFFERENT harbor still answers. */
  | {
      readonly kind: 'shadowed';
      readonly wanted: string;
      readonly found: string;
      readonly path: string;
    }
  /** A step exited non-zero. `step` is the command, verbatim. */
  | { readonly kind: 'failed'; readonly step: string; readonly code: number };

/** npm is a `.cmd` shim on Windows and a shell script everywhere else. */
export function npmProgram(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'npm.cmd' : 'npm';
}

/**
 * Where `npm install -g` just put the `harbor` command.
 *
 * Asked of npm rather than derived: the global prefix moves with nvm, with
 * Homebrew, with `npm config set prefix`, and guessing it is how you end up
 * running the binary you were trying to replace.
 */
async function globalHarbor(deps: UpdateDeps): Promise<string | null> {
  const prefix = (await deps.capture(npmProgram(deps.platform), ['prefix', '-g']))?.trim();
  if (prefix === undefined || prefix === '') return null;
  // npm's global bin is `<prefix>/bin` on unix and `<prefix>` itself on Windows.
  const sep = deps.platform === 'win32' ? '\\' : '/';
  return deps.platform === 'win32'
    ? `${prefix}${sep}harbor.cmd`
    : `${prefix}${sep}bin${sep}harbor`;
}

export async function runUpdate(opts: UpdateOptions, deps: UpdateDeps): Promise<UpdateResult> {
  const install = classifyInstall(deps.execPath, deps.compiled);
  const check = await deps.release();
  // `unknown-version` is a build that cannot read its own `package.json`.
  // Comparing that to a real version would make it permanently "behind", so it
  // is reported as no answer rather than as a reason to install something.
  if (check.kind === 'unreachable' || check.kind === 'unknown-version') {
    return { kind: 'unreachable' };
  }
  const { current, latest, behind } = check.release;

  if (opts.check) {
    return {
      kind: 'checked',
      current,
      latest,
      behind,
      install,
      hooksCurrent: await deps.hooksCurrent(),
      hooksRegistered: await deps.hooksRegistered(),
    };
  }

  if (behind) {
    if (install !== 'npm') return { kind: 'manual', install, current, latest };

    const npm = npmProgram(deps.platform);
    // Pinned to the version just resolved, not `@latest`, so the version check
    // below compares against the version that was installed.
    const args = ['install', '-g', `${PACKAGE}@${latest}`];
    const code = await deps.run(npm, args);
    if (code !== 0) return { kind: 'failed', step: `${npm} ${args.join(' ')}`, code };

    const installed = await globalHarbor(deps);
    if (installed === null) return { kind: 'failed', step: `${npm} prefix -g`, code: 1 };

    // Ask the new binary what it is before trusting it. Two node
    // installs on one PATH is ordinary (Homebrew's and nvm's), and `npm
    // install -g` writes to the prefix of the npm that ran, which is not
    // necessarily the one that owns the `harbor` the user's shell finds. That
    // is a silent no-op dressed as a successful install, and it is the single
    // most likely way this command fails on a real machine.
    const reported = (await deps.capture(installed, ['version']))?.trim() ?? '';
    if (reported !== latest) {
      return {
        kind: 'shadowed',
        wanted: latest,
        found: reported === '' ? 'nothing' : reported,
        path: installed,
      };
    }

    // The half that `npm install -g` does not do, run from the NEW binary so
    // the hardlinks it writes point at the new inode.
    // Carrying the last init's opt-outs - see `initArgs` on `UpdateDeps`.
    const initArgs = await deps.initArgs();
    const initCode = await deps.run(installed, initArgs);
    if (initCode !== 0) {
      return { kind: 'failed', step: `${installed} ${initArgs.join(' ')}`, code: initCode };
    }
    return { kind: 'updated', from: current, to: latest };
  }

  // On the latest release, but "wired" needs two facts: the hooks in the Harbor
  // bin folder are hardlinks made at `init` time, so they can point at an older
  // binary; and an agent has to register them. `init` repairs both.
  if ((await deps.hooksCurrent()) && (await deps.hooksRegistered())) {
    return { kind: 'current', version: current };
  }

  // Re-running `init` needs a binary to run it FROM, and in a source checkout
  // `execPath` is whichever node launched us, not harbor. Naming that would
  // spawn `node init`.
  if (!deps.compiled) return { kind: 'rewire-needed', version: current, install };

  const initArgs = await deps.initArgs();
  const initCode = await deps.run(deps.execPath, initArgs);
  if (initCode !== 0) {
    return { kind: 'failed', step: `${deps.execPath} ${initArgs.join(' ')}`, code: initCode };
  }
  return { kind: 'rewired', version: current };
}

/**
 * What a person who cannot update through npm should do instead.
 *
 * Each of these is a different situation with a different answer, and the one
 * thing none of them may say is `npx harborloop@latest init` on its own, which
 * is the half-update this command exists to replace.
 */
function manualAdvice(install: InstallKind): string {
  switch (install) {
    case 'npx':
      return (
        'You are running harbor through `npx`, which is a cache rather than an install,\n' +
        'so there is nothing here for `update` to replace.\n' +
        `Install it once with:  npm install -g ${PACKAGE}\n` +
        'and `harbor update` works from then on.'
      );
    case 'source':
      return 'This is a source checkout. `git pull && npm run build`, then `harbor init`.';
    case 'npm':
    case 'unknown':
      return (
        `Could not tell how this harbor was installed, so it will not guess.\n` +
        `If you installed it with npm:  npm install -g ${PACKAGE}@latest && harbor init`
      );
  }
}

export function renderUpdate(result: UpdateResult): string {
  switch (result.kind) {
    case 'checked': {
      const lines = [
        result.behind
          ? `${PACKAGE} ${result.latest} is available (this machine runs ${result.current}).`
          : `${PACKAGE} ${result.current} is the latest release.`,
      ];
      // Reported whether or not the version is behind, because "current version,
      // stale hooks" is invisible from the version alone.
      if (!result.hooksCurrent) {
        lines.push('The installed hooks do not point at this binary. `harbor update` re-wires them.');
      }
      // A different sentence, because it is a different machine. The scripts
      // can be perfect and no agent configured to run them, which is what an
      // `init` that failed halfway leaves behind. Saying "they do not point at
      // this binary" there would send somebody to look at the wrong file.
      if (!result.hooksRegistered) {
        lines.push(
          'No agent on this machine is set up to run the hooks, so nothing is recalled or recorded.',
          '`harbor update` re-runs `harbor init`, which registers them. `harbor doctor` has the detail.'
        );
      }
      if (result.behind) {
        lines.push(
          '',
          result.install === 'npm'
            ? 'Run `harbor update` to install it and re-wire the hooks.'
            : manualAdvice(result.install)
        );
      }
      return lines.join('\n');
    }
    case 'updated':
      return `harbor is now ${result.to} (was ${result.from}), and the hooks point at it.`;
    case 'rewired':
      return `${PACKAGE} ${result.version} was already current; the hooks now point at it.`;
    case 'current':
      return `${PACKAGE} ${result.version} is the latest release, and the hooks point at it.`;
    case 'manual':
      return `${PACKAGE} ${result.latest} is available (this machine runs ${result.current}).\n\n${manualAdvice(
        result.install
      )}`;
    case 'rewire-needed':
      return `${PACKAGE} ${result.version} is current, but the hooks on this machine are not wired to it.\n\n${manualAdvice(
        result.install
      )}`;
    case 'unreachable':
      return 'Could not read the registry, so there is nothing to compare against. Nothing was changed.';
    case 'shadowed':
      return (
        `npm installed ${PACKAGE}@${result.wanted}, but ${result.path} still reports ${result.found}.\n` +
        'Another harbor is ahead of it on your PATH, commonly a second node install\n' +
        '(Homebrew and nvm both, say). Nothing was re-wired, because re-wiring to the\n' +
        `wrong binary is worse than leaving it.\n` +
        'Run `which -a harbor` to see which one your shell finds.'
      );
    case 'failed':
      return `Update stopped: \`${result.step}\` exited ${result.code}. Nothing after it ran.`;
  }
}

/** Exit code. Anything that did not leave the machine current is non-zero. */
export function updateExitCode(result: UpdateResult): number {
  switch (result.kind) {
    case 'checked':
    case 'updated':
    case 'rewired':
    case 'current':
      return 0;
    case 'failed':
      return result.code === 0 ? 1 : result.code;
    case 'manual':
    case 'rewire-needed':
    case 'unreachable':
    case 'shadowed':
      return 1;
  }
}

/**
 * The real world: spawns, the live registry, and the hook directory on disk.
 *
 * Kept here rather than in `index.ts` so the process-spawning lives beside the
 * only thing that asks for it, and so `runUpdate` can be handed a fake without
 * `index.ts` growing a test seam it has no other use for.
 */
export function systemUpdateDeps(): UpdateDeps {
  // `shell` is true on Windows only, and only because npm's global entry
  // points there are `.cmd` shims that `spawn` refuses to execute directly.
  // Every argument passed through here is a literal this module composed
  // itself, never anything a user typed, so the shell has nothing to expand.
  const shell = process.platform === 'win32';
  return {
    run: (command, args) =>
      new Promise((resolve) => {
        // `stdio: inherit` because `npm install -g` draws a progress bar and
        // `harbor init` opens a browser and prints a URL. Neither survives a
        // parent that buffers.
        const child = spawn(command, [...args], { stdio: 'inherit', shell });
        // 127 is what a shell reports for "command not found", which is the
        // overwhelmingly likely cause: npm is not on PATH.
        child.on('error', () => resolve(127));
        child.on('close', (code) => resolve(code ?? 1));
      }),
    capture: (command, args) =>
      new Promise((resolve) => {
        const child = spawn(command, [...args], {
          stdio: ['ignore', 'pipe', 'ignore'],
          shell,
        });
        let out = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
        });
        child.on('error', () => resolve(null));
        // A non-zero exit means the output is not an answer, whatever it says.
        child.on('close', (code) => resolve(code === 0 ? out : null));
      }),
    // Forced: a cached verdict up to six hours old is fine for a background nag
    // and wrong for someone who just typed `update`.
    release: () => refreshCliRelease({ force: true }),
    hooksCurrent: () => hookScriptsAreCurrent(),
    hooksRegistered: () => anyHookRegistered(),
    initArgs: async () => initArgv(await readInstallChoices()),
    execPath: process.execPath,
    platform: process.platform,
    compiled: isCompiledBinary(),
  };
}
