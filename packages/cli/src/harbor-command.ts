// The `harbor` command, for a person whose only install was `npx harborloop init`.
//
// `npx harborloop init` runs the package out of a cache and installs nothing, so
// the `harbor` commands that `init` suggests afterwards would not exist.
//
// The install offered is an npm global install at the version that is running,
// the same one `harbor update` replaces. `init` is then handed to the installed
// binary, so the hooks link to the binary that stays rather than to npx's cache.
// Linking them from here would leave hooks on one binary and `harbor` on another.
//
// Every side effect is a seam (`run`, `capture`, `which`, `ask`) so the command
// can be tested without spawning a package manager.

import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { npmProgram, PACKAGE } from './commands/update.js';
import { askYesByDefault } from './console-prompt.js';
import { whichOnPath } from './providers/detect.js';

export interface CommandDeps {
  /** Run with the user's terminal attached; resolves to the exit code. */
  readonly run: (command: string, args: readonly string[]) => Promise<number>;
  /** Run and capture stdout, or `null` when it could not run or exited non-zero. */
  readonly capture: (command: string, args: readonly string[]) => Promise<string | null>;
  /** The `harbor` a new terminal would run, or `null`. Never one in npx's cache. */
  readonly which: () => Promise<string | null>;
  /** A yes or no. Enter is yes; Ctrl+C and a closed stdin are no. */
  readonly ask: (question: string) => Promise<boolean>;
  readonly platform: NodeJS.Platform;
  /** The version running, which is the version to install. */
  readonly version: string;
  /** Where a symlink really points, or `null`. Absent: the install is found through npm only. */
  readonly realpath?: (path: string) => Promise<string | null>;
}

export type CommandOffer =
  /** A `harbor` on PATH already answers with this version. Nothing was asked. */
  | { readonly kind: 'present' }
  | { readonly kind: 'declined' }
  /** Installed, and `init` ran from it. `code` is that run's exit code. */
  | { readonly kind: 'handed-off'; readonly code: number }
  /** A step exited non-zero. `step` is the command, verbatim. */
  | { readonly kind: 'failed'; readonly step: string; readonly code: number }
  /** npm said yes, and the installed copy did not answer with this version. */
  | { readonly kind: 'unconfirmed'; readonly path: string; readonly found: string };

/** A path inside npx's cache, which only the process npx started has on PATH. */
export function isNpxCacheDir(dir: string): boolean {
  return dir.replace(/\\/g, '/').includes('/_npx/');
}

/**
 * Install `harbor` if this machine has none at this version, then hand `argv`
 * (this very `init`) to it.
 *
 * Only `handed-off` means the caller is done. Every other answer leaves the
 * caller to carry on from npx, which still sets the machine up; it just cannot
 * leave a `harbor` behind.
 */
export async function offerHarborCommand(
  argv: readonly string[],
  deps: CommandDeps
): Promise<CommandOffer> {
  const onPath = await deps.which();
  const current = onPath === null ? null : ((await deps.capture(onPath, ['--version'])) ?? '').trim();
  if (current === deps.version) return { kind: 'present' };

  const spec = `${PACKAGE}@${deps.version}`;
  const question =
    current === null
      ? `Install the \`harbor\` command too, so it works in any terminal? (npm install -g ${spec}) [Y/n] `
      : `Your \`harbor\` command is ${current === '' ? 'a version that did not answer' : current}. ` +
        `Update it to ${deps.version}? (npm install -g ${spec}) [Y/n] `;
  if (!(await deps.ask(question))) return { kind: 'declined' };

  const npm = npmProgram(deps.platform);
  const install = ['install', '-g', spec];
  const code = await deps.run(npm, install);
  if (code !== 0) return { kind: 'failed', step: `${npm} ${install.join(' ')}`, code };

  // Run through `node` and the package's own shim, never through the
  // `harbor.cmd` npm wrote: a `.cmd` needs cmd.exe, and cmd.exe would re-read
  // the person's arguments and split a user name with a space in it.
  let shim = await shimOnPath(deps);
  if (shim === null) {
    const root = (await deps.capture(npm, ['root', '-g']))?.trim();
    if (root === undefined || root === '') return { kind: 'failed', step: `${npm} root -g`, code: 1 };
    shim = (deps.platform === 'win32' ? win32 : posix).join(root, PACKAGE, 'bin', 'harbor.mjs');
  }
  // Asked, not assumed, for the reason `update.ts` gives: npm writes to the
  // prefix of the npm that ran, which need not be the one this machine uses.
  const reported = ((await deps.capture('node', [shim, '--version'])) ?? '').trim();
  if (reported !== deps.version) {
    return { kind: 'unconfirmed', path: shim, found: reported === '' ? 'nothing' : reported };
  }
  return { kind: 'handed-off', code: await deps.run('node', [shim, ...argv]) };
}

/**
 * The package's shim behind the `harbor` npm just put on PATH (a symlink on
 * macOS and Linux), or `null` to ask npm where it installed.
 *
 * Found on PATH first because npm's own answer can be wrong: npm hides
 * anything shaped like an old npm token (a UUID) in what it prints, so
 * `npm root -g` under a folder with a UUID in its name says `.../***\/...`, a
 * path that does not exist. Found running `npx harborloop local` from such a
 * folder.
 */
async function shimOnPath(deps: CommandDeps): Promise<string | null> {
  if (deps.platform === 'win32' || deps.realpath === undefined) return null;
  const onPath = await deps.which();
  if (onPath === null) return null;
  const real = await deps.realpath(onPath);
  return real !== null && posix.basename(real) === 'harbor.mjs' && real.includes(`/${PACKAGE}/bin/`) ? real : null;
}

/** What to print when the offer leaves `init` to carry on from npx. */
export function renderOffer(offer: CommandOffer): string | null {
  switch (offer.kind) {
    case 'failed':
      return `\`${offer.step}\` exited ${offer.code}, so there is no \`harbor\` command yet. Setting up from npx instead.`;
    case 'unconfirmed':
      return (
        `npm installed ${PACKAGE}, but ${offer.path} answers ${offer.found}. Another node install is\n` +
        'probably ahead of it. Setting up from npx instead.'
      );
    case 'present':
    case 'declined':
    case 'handed-off':
      return null;
  }
}

/** Whether `harbor` works in a new terminal, which decides what `init`'s hints may name. */
export type CommandStatus =
  | { readonly kind: 'present' }
  /** Nothing named `harbor` on PATH, and nothing installed it. */
  | { readonly kind: 'missing' }
  /** This is npm's install, and PATH does not reach the folder it is in. */
  | { readonly kind: 'off-path'; readonly dir: string | null }
  /** It was off PATH, and the person said yes to adding the folder (Windows). */
  | { readonly kind: 'path-added'; readonly dir: string };

/**
 * @param npmInstalled whether the running binary is npm's global install, so
 *   the command exists and only PATH is wrong.
 */
export async function commandStatus(
  npmInstalled: boolean,
  deps: Pick<CommandDeps, 'which' | 'capture' | 'platform'>
): Promise<CommandStatus> {
  if ((await deps.which()) !== null) return { kind: 'present' };
  if (!npmInstalled) return { kind: 'missing' };
  // npm's global bin is `<prefix>/bin` on unix and `<prefix>` itself on Windows.
  const prefix = (await deps.capture(npmProgram(deps.platform), ['prefix', '-g']))?.trim();
  if (prefix === undefined || prefix === '') return { kind: 'off-path', dir: null };
  return {
    kind: 'off-path',
    dir: deps.platform === 'win32' ? prefix : posix.join(prefix, 'bin'),
  };
}

/**
 * PowerShell that appends `dir` to the current user's PATH, keeping what is there.
 *
 * Not `setx`, which cuts the value at 1,024 characters, and not
 * `[Environment]::SetEnvironmentVariable('Path', ...)`, which freezes entries such
 * as `%USERPROFILE%\AppData\...` and loses the expandable type. This reads the raw
 * value and writes it back with the type it had.
 *
 * The two writes to `HARBOR_PATH_REFRESH` are for their side effect: a user
 * variable set through .NET broadcasts WM_SETTINGCHANGE, which is how Explorer,
 * and every terminal it starts afterwards, learns the new PATH.
 */
export function userPathScript(dir: string): string {
  const quoted = `'${dir.replace(/'/g, "''")}'`;
  return [
    "$ErrorActionPreference = 'Stop'",
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)",
    "$old = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
    `$dir = ${quoted}`,
    "$parts = @($old -split ';' | Where-Object { $_ -ne '' })",
    "if (@($parts | ForEach-Object { $_.TrimEnd('\\') }) -notcontains $dir.TrimEnd('\\')) {",
    "  $kind = if ($old -eq '') { [Microsoft.Win32.RegistryValueKind]::ExpandString } else { $key.GetValueKind('Path') }",
    "  $joined = (@($parts) + $dir) -join ';'",
    "  $key.SetValue('Path', $joined, $kind)",
    '}',
    '$key.Close()',
    "[Environment]::SetEnvironmentVariable('HARBOR_PATH_REFRESH', '1', 'User')",
    "[Environment]::SetEnvironmentVariable('HARBOR_PATH_REFRESH', $null, 'User')",
  ].join('\n');
}

/** `powershell -EncodedCommand` takes base64 of UTF-16LE, so no folder needs quoting. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * On Windows, offer to put npm's folder on the user's PATH. Anything else, or a
 * no, returns `status` unchanged, and the summary prints the steps by hand.
 */
export async function offerUserPath(
  status: CommandStatus,
  deps: Pick<CommandDeps, 'ask' | 'run' | 'platform'>
): Promise<CommandStatus> {
  if (status.kind !== 'off-path' || status.dir === null || deps.platform !== 'win32') return status;
  const yes = await deps.ask(
    `\`harbor\` is installed in ${status.dir}, which is not on your PATH.\n` +
      'Add it, so `harbor` works in every new terminal? [Y/n] '
  );
  if (!yes) return status;
  const code = await deps.run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    encodePowerShell(userPathScript(status.dir)),
  ]);
  return code === 0 ? { kind: 'path-added', dir: status.dir } : status;
}

/** Ask on the terminal. Enter is yes, as in every other `init` question. */
export async function askOnTerminal(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    rl.once('SIGINT', () => rl.close());
    const closed = new Promise<null>((resolve) => rl.once('close', () => resolve(null)));
    const yes = await askYesByDefault((prompt) => Promise.race([rl.question(prompt), closed]), question);
    if (yes === null) {
      process.stderr.write('\n');
      return false;
    }
    return yes;
  } finally {
    rl.close();
  }
}

/**
 * The real world.
 *
 * `shell` is true only for a Windows `.cmd`, which `spawn` refuses to run
 * directly; its path is quoted, since `%APPDATA%` holds the user name. Every
 * argument through a shell here is a literal this module composed.
 */
export function systemCommandDeps(version: string): CommandDeps {
  const platform = process.platform;
  const spawnable = (command: string): { readonly file: string; readonly shell: boolean } =>
    platform === 'win32' && /\.(cmd|bat)$/i.test(command)
      ? { file: command.includes(' ') ? `"${command}"` : command, shell: true }
      : { file: command, shell: false };
  return {
    run: (command, args) =>
      new Promise((resolve) => {
        const { file, shell } = spawnable(command);
        // `inherit`: npm draws progress, and the handed-off `init` opens a
        // browser and asks questions.
        const child = spawn(file, [...args], { stdio: 'inherit', shell });
        // 127 is a shell's "command not found", the likely cause here.
        child.on('error', () => resolve(127));
        child.on('close', (code) => resolve(code ?? 1));
      }),
    capture: (command, args) =>
      new Promise((resolve) => {
        const { file, shell } = spawnable(command);
        const child = spawn(file, [...args], { stdio: ['ignore', 'pipe', 'ignore'], shell });
        let out = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
        });
        child.on('error', () => resolve(null));
        child.on('close', (code) => resolve(code === 0 ? out : null));
      }),
    which: () => whichOnPath('harbor', { skip: isNpxCacheDir }),
    realpath: (path) => realpath(path).catch(() => null),
    ask: askOnTerminal,
    platform,
    version,
  };
}
