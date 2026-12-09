// `harbor local` on Windows (commands/local.ts): stopping through the
// launcher's stop file (a signal there kills the launcher outright and leaves
// its children holding the port), the administrator refusal, Windows on Arm,
// npm without a shell, and a `harbor.env` saved with CRLF. The platform, the
// processes and npm are seams; every file goes to a temp folder.

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  npmCommand,
  parseEnvFile,
  runLocalKeys,
  runLocalStop,
  runLocalUp,
  stopRequestFile,
  windowsElevated,
  type LocalDeps,
  type RunResult,
} from '../commands/local.js';

let root: string;
let cliDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harbor-local-windows-'));
  cliDir = join(root, 'cli');
  vi.stubEnv('HARBOR_HOME', cliDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const state = (): string => join(cliDir, 'local');

interface WinFake {
  readonly deps: LocalDeps;
  readonly calls: string[][];
  readonly signals: [number, NodeJS.Signals | 0][];
  readonly said: string[];
  readonly alive: Set<number>;
}

/**
 * A native install on `platform`. The launcher (pid 4242) "hears" the stop
 * file when `listens` is true: it is gone once the file exists. `taskkill`
 * ends it when `taskkillCode` is 0.
 */
function winFake(
  options: {
    platform?: NodeJS.Platform;
    listens?: boolean;
    taskkillCode?: number;
    isRoot?: boolean;
    nodeArch?: string;
    nodeVersion?: string;
  } = {}
): WinFake {
  const calls: string[][] = [];
  const signals: [number, NodeJS.Signals | 0][] = [];
  const said: string[] = [];
  const alive = new Set<number>();
  const pkg = join(cliDir, 'server', 'node_modules', 'harborloop-server');
  const deps: LocalDeps = {
    env: {},
    run: async (command, args): Promise<RunResult> => {
      calls.push([command, ...args]);
      if (command === 'taskkill') {
        const code = options.taskkillCode ?? 0;
        if (code === 0) alive.clear();
        return { code, stdout: '' };
      }
      if (args.includes('install')) {
        await mkdir(pkg, { recursive: true });
        await writeFile(join(pkg, 'package.json'), JSON.stringify({ version: '9.9.9' }));
      }
      if (args.at(-1) === 'prepare') await writeFile(join(pkg, '.prepared'), '9.9.9\n');
      return { code: 0, stdout: '' };
    },
    askHidden: async () => 'sk-test',
    fetchImpl: (async () => new Response('{}', { status: 503 })) as typeof fetch,
    say: (line) => said.push(line),
    sleep: async () => undefined,
    version: '9.9.9',
    command: 'harbor',
    startDetached: () => 4242,
    signal: (pid, signal) => {
      signals.push([pid, signal]);
      if (signal === 0 && options.listens === true && existsSync(stopRequestFile(state()))) alive.delete(pid);
      if (signal !== 0 && (options.platform ?? 'win32') !== 'win32') alive.delete(pid);
      return alive.has(pid);
    },
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    nodeVersion: options.nodeVersion ?? '22.12.0',
    platform: options.platform ?? 'win32',
    fileExists: () => true,
    isRoot: options.isRoot ?? false,
    ...(options.nodeArch ? { nodeArch: options.nodeArch } : {}),
  };
  return { deps, calls, signals, said, alive };
}

/** A native install that is set up and running as pid 4242. */
async function installed(): Promise<void> {
  await mkdir(state(), { recursive: true });
  await writeFile(join(state(), 'harbor.env'), 'HARBOR_INSTALL_SECRET=s\r\nHARBOR_DB_PASSWORD=p\r\n');
  await writeFile(join(state(), 'server.pid'), '4242\n');
}

describe('harbor local stop on Windows', () => {
  it('asks the launcher to stop through its stop file, never by a signal, and cleans the file up', async () => {
    await installed();
    const { deps, alive, signals, calls, said } = winFake({ listens: true });
    alive.add(4242);
    await runLocalStop(deps);
    expect(signals.some(([, signal]) => signal !== 0)).toBe(false);
    expect(calls.some((call) => call[0] === 'taskkill')).toBe(false);
    expect(existsSync(stopRequestFile(state()))).toBe(false);
    expect(said.join('\n')).toContain('stopped. Your rules are kept');
  });

  it('ends the whole process tree with taskkill when the launcher does not answer (one from before the stop file)', async () => {
    await installed();
    const { deps, alive, calls } = winFake({ listens: false });
    alive.add(4242);
    await runLocalStop(deps);
    expect(calls).toContainEqual(['taskkill', '/PID', '4242', '/T', '/F']);
    expect(alive.has(4242)).toBe(false);
    expect(existsSync(stopRequestFile(state()))).toBe(false);
  });

  it('says what to end in Task Manager when taskkill cannot, and leaves no stop file behind', async () => {
    await installed();
    const { deps, alive } = winFake({ listens: false, taskkillCode: 128 });
    alive.add(4242);
    await expect(runLocalStop(deps)).rejects.toThrow(/did not stop, and taskkill could not end it \(exit 128\).*Task Manager.*postgres\.exe/);
    expect(existsSync(stopRequestFile(state()))).toBe(false);
  });

  it('harbor local keys stops the running app the same way, so it restarts on the new keys', async () => {
    await installed();
    const { deps, alive, signals } = winFake({ listens: true });
    alive.add(4242);
    await expect(runLocalKeys(deps)).resolves.toBe(true);
    expect(alive.has(4242)).toBe(false);
    expect(signals.some(([, signal]) => signal !== 0)).toBe(false);
  });

  it('on macOS and Linux stop is still a SIGTERM, with no stop file and no taskkill', async () => {
    await installed();
    const { deps, alive, signals, calls } = winFake({ platform: 'darwin' });
    alive.add(4242);
    await runLocalStop(deps);
    expect(signals).toContainEqual([4242, 'SIGTERM']);
    expect(calls).toEqual([]);
    expect(existsSync(stopRequestFile(state()))).toBe(false);
  });
});

describe('harbor local on Windows, before anything is installed', () => {
  it('refuses an administrator terminal in plain words, and installs nothing', async () => {
    const { deps, calls } = winFake({ isRoot: true });
    await expect(runLocalUp(deps)).rejects.toThrow(/does not run as an administrator.*Open a normal terminal.*harbor local --docker/);
    expect(calls).toEqual([]);
  });

  it('keeps the root wording off Windows', async () => {
    const { deps } = winFake({ isRoot: true, platform: 'linux' });
    await expect(runLocalUp(deps)).rejects.toThrow(/does not run as the root user/);
  });

  it('refuses the Arm build of Node on Windows on Arm and names the x64 one', async () => {
    const { deps, calls } = winFake({ nodeArch: 'arm64' });
    await expect(runLocalUp(deps)).rejects.toThrow(/no build for Windows on Arm.*x64 Node for Windows/);
    expect(calls).toEqual([]);
  });

  // An old Node fails the next check, which shows the Arm check let it through.
  it('takes an Arm Node everywhere else (macOS and Linux have Arm Postgres)', async () => {
    const { deps } = winFake({ nodeArch: 'arm64', platform: 'darwin', nodeVersion: '20.0.0' });
    await expect(runLocalUp(deps)).rejects.toThrow(/needs Node 22\.12\.0 or newer/);
  });
});

describe('npm on Windows', () => {
  // Built inside each test: HARBOR_HOME is set per test.
  const deps = (): LocalDeps => winFake().deps;

  it('runs npm-cli.js beside node.exe when it is there', () => {
    const base = deps();
    expect(npmCommand(base)).toEqual({
      command: base.nodePath,
      prefix: [join(base.nodePath, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js')],
    });
  });

  it('falls back to npm.cmd when a Node manager keeps npm elsewhere', () => {
    expect(npmCommand({ ...deps(), fileExists: () => false })).toEqual({ command: 'npm.cmd', prefix: [] });
  });

  it('is plain npm on macOS and Linux', () => {
    expect(npmCommand({ ...deps(), platform: 'darwin' })).toEqual({ command: 'npm', prefix: [] });
  });
});

describe('the Windows details', () => {
  it('reads a harbor.env saved with Windows line endings without a carriage return on any value', () => {
    const values = parseEnvFile('HARBOR_INSTALL_SECRET=abc\r\nJWT_SECRET=def\r\n');
    expect(values.get('HARBOR_INSTALL_SECRET')).toBe('abc');
    expect(values.get('JWT_SECRET')).toBe('def');
  });

  it('knows an elevated terminal by net session succeeding, and a normal one by it failing', () => {
    expect(windowsElevated(() => undefined)).toBe(true);
    expect(
      windowsElevated(() => {
        throw new Error('System error 5 has occurred. Access is denied.');
      })
    ).toBe(false);
  });

  it('keeps the stop request in the state folder, beside server.pid', () => {
    expect(stopRequestFile(join('C:', 'Users', 'a', '.harbor', 'local'))).toBe(join('C:', 'Users', 'a', '.harbor', 'local', 'server.stop'));
  });
});
