import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { renderInit, type InitResult } from '../commands/init.js';
import {
  commandStatus,
  encodePowerShell,
  isNpxCacheDir,
  offerHarborCommand,
  offerUserPath,
  renderOffer,
  userPathScript,
  type CommandDeps,
} from '../harbor-command.js';
import { whichOnPath } from '../providers/detect.js';
import { CLI_PACKAGE } from '../cli-package.js';

const VERSION = '0.5.18';
const ROOT = '/opt/homebrew/lib/node_modules';
const SHIM = `${ROOT}/${CLI_PACKAGE}/bin/harbor.mjs`;

interface Recorded {
  readonly calls: string[];
  readonly asked: string[];
  readonly deps: CommandDeps;
}

function fake(
  overrides: Partial<CommandDeps> & {
    readonly onPath?: string | null;
    readonly onPathVersion?: string | null;
    readonly installedVersion?: string;
    readonly answer?: boolean;
    readonly installCode?: number;
    readonly initCode?: number;
  } = {}
): Recorded {
  const calls: string[] = [];
  const asked: string[] = [];
  const onPath = overrides.onPath === undefined ? null : overrides.onPath;
  const deps: CommandDeps = {
    run: async (command, args) => {
      calls.push(`run ${command} ${args.join(' ')}`);
      if (args[0] === 'install') return overrides.installCode ?? 0;
      return overrides.initCode ?? 0;
    },
    capture: async (command, args) => {
      calls.push(`capture ${command} ${args.join(' ')}`);
      if (args[0] === 'root') return `${ROOT}\n`;
      if (command === 'node') return `${overrides.installedVersion ?? VERSION}\n`;
      if (command === onPath) return overrides.onPathVersion ?? null;
      return null;
    },
    which: async () => onPath,
    ask: async (question) => {
      asked.push(question);
      return overrides.answer ?? true;
    },
    platform: 'darwin',
    version: VERSION,
    ...overrides,
  };
  return { calls, asked, deps };
}

describe('offerHarborCommand', () => {
  it('asks nothing and runs nothing when a `harbor` on PATH is already this version', async () => {
    const { calls, asked, deps } = fake({ onPath: '/opt/homebrew/bin/harbor', onPathVersion: `${VERSION}\n` });

    expect(await offerHarborCommand(['init'], deps)).toEqual({ kind: 'present' });
    expect(asked).toEqual([]);
    expect(calls).toEqual([`capture /opt/homebrew/bin/harbor --version`]);
  });

  it('installs this version, proves it, then hands it the same init, in that order', async () => {
    const { calls, deps } = fake({ initCode: 3 });

    const offer = await offerHarborCommand(['init', '--no-browser', '--workspace', 'ws_1'], deps);

    // The child's exit code is the answer: the caller exits with it.
    expect(offer).toEqual({ kind: 'handed-off', code: 3 });
    expect(calls).toEqual([
      `run npm install -g ${CLI_PACKAGE}@${VERSION}`,
      'capture npm root -g',
      `capture node ${SHIM} --version`,
      `run node ${SHIM} init --no-browser --workspace ws_1`,
    ]);
  });

  it('finds the installed shim on PATH, not from npm, whose output hides a UUID in a folder name', async () => {
    const prefix = '/Users/x/c60ae49d-1916-4d3e-a400-23d4b2b664d2/npm';
    const realShim = `${prefix}/lib/node_modules/${CLI_PACKAGE}/bin/harbor.mjs`;
    const answers: Array<string | null> = [null, `${prefix}/bin/harbor`];
    const { calls, deps } = fake({
      which: async () => answers.shift() ?? null,
      realpath: async (path) => (path === `${prefix}/bin/harbor` ? realShim : null),
      capture: async (command, args) => {
        calls.push(`capture ${command} ${args.join(' ')}`);
        if (args[0] === 'root') return '/Users/x/***/npm/lib/node_modules\n';
        return command === 'node' && args[0] === realShim ? `${VERSION}\n` : null;
      },
    });

    expect(await offerHarborCommand(['init'], deps)).toEqual({ kind: 'handed-off', code: 0 });
    expect(calls).toEqual([
      `run npm install -g ${CLI_PACKAGE}@${VERSION}`,
      `capture node ${realShim} --version`,
      `run node ${realShim} init`,
    ]);
  });

  it('names the exact install in the question, and runs nothing on a no', async () => {
    const { calls, asked, deps } = fake({ answer: false });

    expect(await offerHarborCommand(['init'], deps)).toEqual({ kind: 'declined' });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(`npm install -g ${CLI_PACKAGE}@${VERSION}`);
    expect(calls).toEqual([]);
  });

  it('offers to update an older `harbor`, naming the version it found', async () => {
    const { asked, deps } = fake({ onPath: '/usr/local/bin/harbor', onPathVersion: '0.5.16\n', answer: false });

    await offerHarborCommand(['init'], deps);

    expect(asked[0]).toContain('Your `harbor` command is 0.5.16');
  });

  it('treats a `harbor` that prints no version as one to replace (0.5.16 on Windows printed nothing)', async () => {
    const { asked, deps } = fake({ onPath: 'C:\\npm\\harbor.cmd', onPathVersion: '\n', answer: false });

    await offerHarborCommand(['init'], deps);

    expect(asked[0]).toContain('a version that did not answer');
  });

  it('stops before the handoff when npm fails, and says so', async () => {
    const { calls, deps } = fake({ installCode: 243 });

    const offer = await offerHarborCommand(['init'], deps);

    expect(offer).toEqual({ kind: 'failed', step: `npm install -g ${CLI_PACKAGE}@${VERSION}`, code: 243 });
    expect(calls).toEqual([`run npm install -g ${CLI_PACKAGE}@${VERSION}`]);
    expect(renderOffer(offer)).toContain('Setting up from npx instead');
  });

  it('never hands off to an installed copy that answers with another version', async () => {
    const { calls, deps } = fake({ installedVersion: '0.5.17' });

    const offer = await offerHarborCommand(['init'], deps);

    expect(offer).toEqual({ kind: 'unconfirmed', path: SHIM, found: '0.5.17' });
    expect(calls.some((c) => c.startsWith(`run node ${SHIM} init`))).toBe(false);
  });

  it('on Windows runs npm.cmd for the install and node, not cmd.exe, for the handoff', async () => {
    const root = 'C:\\Users\\First Last\\AppData\\Roaming\\npm\\node_modules';
    const shim = `${root}\\${CLI_PACKAGE}\\bin\\harbor.mjs`;
    const calls: string[] = [];
    const { deps: base } = fake({ platform: 'win32' });
    const deps: CommandDeps = {
      ...base,
      run: async (command, args) => {
        calls.push(`run ${command} ${args.join(' ')}`);
        return 0;
      },
      capture: async (command, args) => {
        calls.push(`capture ${command} ${args.join(' ')}`);
        return args[0] === 'root' ? `${root}\r\n` : `${VERSION}\r\n`;
      },
    };

    expect(await offerHarborCommand(['init'], deps)).toEqual({ kind: 'handed-off', code: 0 });
    expect(calls).toEqual([
      `run npm.cmd install -g ${CLI_PACKAGE}@${VERSION}`,
      'capture npm.cmd root -g',
      `capture node ${shim} --version`,
      `run node ${shim} init`,
    ]);
  });
});

describe('finding `harbor` the way a new terminal would', () => {
  async function executable(path: string): Promise<void> {
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, '#!/bin/sh\n');
    await chmod(path, 0o755);
  }

  it('skips npx cache, which only the process npx started has on PATH', async () => {
    const home = await mkdtemp(join(tmpdir(), 'harbor-which-'));
    const npxBin = join(home, '.npm', '_npx', '8a1f', 'node_modules', '.bin');
    const globalBin = join(home, 'global', 'bin');
    await executable(join(npxBin, 'harbor'));
    await executable(join(globalBin, 'harbor'));
    const path = [npxBin, globalBin].join(':');

    expect(await whichOnPath('harbor', { path, platform: 'darwin', skip: isNpxCacheDir })).toBe(
      join(globalBin, 'harbor')
    );
    // Positive control: unskipped, npx's copy is first and would have answered.
    expect(await whichOnPath('harbor', { path, platform: 'darwin' })).toBe(join(npxBin, 'harbor'));
    expect(
      await whichOnPath('harbor', { path: npxBin, platform: 'darwin', skip: isNpxCacheDir })
    ).toBeNull();
  });

  it('recognises a Windows npx cache path', () => {
    expect(isNpxCacheDir('C:\\Users\\Dana\\AppData\\Local\\npm-cache\\_npx\\8a1f\\node_modules\\.bin')).toBe(true);
    expect(isNpxCacheDir('C:\\Users\\Dana\\AppData\\Roaming\\npm')).toBe(false);
  });
});

describe('commandStatus', () => {
  const capture = async (_command: string, args: readonly string[]): Promise<string | null> =>
    args[0] === 'prefix' ? '/opt/homebrew\n' : null;

  it('is present when PATH has a `harbor`', async () => {
    expect(
      await commandStatus(true, { which: async () => '/opt/homebrew/bin/harbor', capture, platform: 'darwin' })
    ).toEqual({ kind: 'present' });
  });

  it('is missing when nothing installed it', async () => {
    expect(await commandStatus(false, { which: async () => null, capture, platform: 'darwin' })).toEqual({
      kind: 'missing',
    });
  });

  it("names npm's bin folder when npm installed it and PATH misses it", async () => {
    expect(await commandStatus(true, { which: async () => null, capture, platform: 'darwin' })).toEqual({
      kind: 'off-path',
      dir: '/opt/homebrew/bin',
    });
    expect(
      await commandStatus(true, {
        which: async () => null,
        capture: async () => 'C:\\Users\\Dana\\AppData\\Roaming\\npm\r\n',
        platform: 'win32',
      })
    ).toEqual({ kind: 'off-path', dir: 'C:\\Users\\Dana\\AppData\\Roaming\\npm' });
  });
});

describe('offerUserPath, the Windows PATH fix', () => {
  const dir = 'C:\\Users\\Dana\\AppData\\Roaming\\npm';
  const offPath = { kind: 'off-path', dir } as const;

  function pathDeps(answer: boolean, code = 0) {
    const ran: string[][] = [];
    const asked: string[] = [];
    return {
      ran,
      asked,
      deps: {
        platform: 'win32' as const,
        ask: async (q: string) => {
          asked.push(q);
          return answer;
        },
        run: async (command: string, args: readonly string[]) => {
          ran.push([command, ...args]);
          return code;
        },
      },
    };
  }

  it('on a yes, runs PowerShell with the folder and reports it added', async () => {
    const { ran, asked, deps } = pathDeps(true);

    expect(await offerUserPath(offPath, deps)).toEqual({ kind: 'path-added', dir });
    expect(asked[0]).toContain(dir);
    expect(ran).toHaveLength(1);
    const [program, ...args] = ran[0]!;
    expect(program).toBe('powershell.exe');
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand']);
    const script = Buffer.from(args[3]!, 'base64').toString('utf16le');
    expect(script).toBe(userPathScript(dir));
  });

  it('changes nothing on a no, or when PowerShell fails', async () => {
    const no = pathDeps(false);
    expect(await offerUserPath(offPath, no.deps)).toEqual(offPath);
    expect(no.ran).toEqual([]);

    const failed = pathDeps(true, 1);
    expect(await offerUserPath(offPath, failed.deps)).toEqual(offPath);
  });

  it('asks nothing off Windows, or when there is nothing to fix', async () => {
    const mac = pathDeps(true);
    expect(await offerUserPath({ kind: 'off-path', dir: '/opt/npm/bin' }, { ...mac.deps, platform: 'darwin' })).toEqual({
      kind: 'off-path',
      dir: '/opt/npm/bin',
    });
    expect(await offerUserPath({ kind: 'present' }, mac.deps)).toEqual({ kind: 'present' });
    expect(await offerUserPath({ kind: 'off-path', dir: null }, mac.deps)).toEqual({ kind: 'off-path', dir: null });
    expect(mac.asked).toEqual([]);
  });

  it('writes the raw value back with its own type, never through setx or the expanding .NET call', () => {
    const script = userPathScript(dir);

    expect(script).toContain('DoNotExpandEnvironmentNames');
    expect(script).toContain("GetValueKind('Path')");
    expect(script).not.toMatch(/setx/i);
    expect(script).not.toContain("SetEnvironmentVariable('Path'");
  });

  it("quotes a folder with an apostrophe in it (a user named O'Brien)", () => {
    expect(userPathScript("C:\\Users\\O'Brien\\npm")).toContain("$dir = 'C:\\Users\\O''Brien\\npm'");
    expect(Buffer.from(encodePowerShell('é'), 'base64').toString('utf16le')).toBe('é');
  });
});

describe('what the init summary says about `harbor`', () => {
  const base: InitResult = {
    workspaceName: 'Acme',
    settingsPath: '/home/dana/.codex/config.toml',
    hooksDir: '/home/dana/.harbor/bin',
    removedHooks: [],
    origins: [],
    boundRepo: null,
    boundSpace: null,
    notInSpace: null,
    spaceChoices: [],
    rulesImport: null,
    elapsedMs: 0,
    installs: [],
    retired: { job: 'none', manual: [], removed: [], kept: [], pointerLinesRemoved: [] },
    guardrails: { kind: 'unsupported' },
    fellBackToClaude: false,
    harborCommand: { kind: 'present' },
    repoOff: 'not-a-repo',
    outsideRepos: 'off',
    outsideReposSpace: null,
    machineReported: false,
  };
  // The closing paragraph is folded to the terminal width, so it is read flat.
  const flat = (text: string): string => text.replace(/\s+/g, ' ');

  it('says nothing extra, and names `harbor doctor`, when the command works', () => {
    const out = renderInit(base, 'darwin');

    expect(out).not.toContain('  command ');
    expect(flat(out)).toContain('Check it any time with `harbor doctor`.');
  });

  it('names what runs instead, and how to install it, when there is no command', () => {
    const out = renderInit({ ...base, harborCommand: { kind: 'missing' } }, 'darwin');

    expect(out).toContain('  command     not installed');
    expect(out).toContain(`npm install -g ${CLI_PACKAGE}`);
    expect(flat(out)).toContain(`Check it any time with \`npx ${CLI_PACKAGE} doctor\`.`);
    expect(flat(out)).not.toContain('Check it any time with `harbor doctor`.');
  });

  it("on Windows names npm's folder and where to add it to PATH", () => {
    const dir = 'C:\\Users\\Dana\\AppData\\Roaming\\npm';
    const out = renderInit({ ...base, harborCommand: { kind: 'off-path', dir } }, 'win32');

    expect(out).toContain('⚠ installed, but not on your PATH');
    expect(out).toContain(`installed in ${dir}`);
    expect(out).toContain('Edit environment variables for');
    expect(flat(out)).toContain(`Check it any time with \`npx ${CLI_PACKAGE} doctor\`.`);
  });

  it('after the PATH fix, sends the person to a new terminal for `harbor doctor`', () => {
    const dir = 'C:\\Users\\Dana\\AppData\\Roaming\\npm';
    const out = renderInit({ ...base, harborCommand: { kind: 'path-added', dir } }, 'win32');

    expect(out).toContain('added to your PATH: open a new terminal');
    expect(out).toContain(`Added ${dir} to your PATH.`);
    expect(flat(out)).toContain('Check it any time with `harbor doctor` in a new terminal.');
  });

  it('elsewhere gives the export line to paste', () => {
    const out = renderInit(
      { ...base, harborCommand: { kind: 'off-path', dir: '/home/dana/.npm-global/bin' } },
      'linux'
    );

    expect(out).toContain('export PATH="/home/dana/.npm-global/bin:$PATH"');
  });
});
