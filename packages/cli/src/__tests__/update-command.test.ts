import { describe, expect, it } from 'vitest';

import { upgradeCommandFor, UPGRADE_COMMAND, type ReleaseCheck } from '../cli-release.js';
import { classifyInstall } from '../install-kind.js';
import { renderUpdate, runUpdate, updateExitCode, type UpdateDeps, type UpdateResult } from '../commands/update.js';
import { CLI_PACKAGE } from '../cli-package.js';

const NPM_EXEC = '/opt/homebrew/lib/node_modules/harborloop/node_modules/@gethrbr/harborloop-darwin-arm64/bin/harbor';
const NPX_EXEC = '/Users/x/.npm/_npx/8a1f/node_modules/@gethrbr/harborloop-darwin-arm64/bin/harbor';

function released(current: string, latest: string): ReleaseCheck {
  return {
    kind: 'checked',
    release: {
      current,
      latest,
      behind: current !== latest,
      command: 'harbor update',
      checkedAt: '2026-09-07T00:00:00.000Z',
    },
  };
}

interface Recorded {
  readonly ran: string[];
  readonly deps: UpdateDeps;
}

function deps(overrides: Partial<UpdateDeps> & { readonly versionOfNewBinary?: string } = {}): Recorded {
  const ran: string[] = [];
  const base: UpdateDeps = {
    run: async (command, args) => {
      ran.push(`run ${command} ${args.join(' ')}`);
      return 0;
    },
    capture: async (command, args) => {
      ran.push(`capture ${command} ${args.join(' ')}`);
      if (args[0] === 'prefix') return '/opt/homebrew\n';
      if (args[0] === 'version') return `${overrides.versionOfNewBinary ?? '0.5.0'}\n`;
      return null;
    },
    release: async () => released('0.4.1', '0.5.0'),
    hooksCurrent: async () => true,
    hooksRegistered: async () => true,
    // What the last `init` was told to leave alone. `['init']` is a machine with
    // no opt-outs; the finding-47 case below pins the other direction.
    initArgs: async () => ['init'],
    execPath: NPM_EXEC,
    platform: 'darwin',
    compiled: true,
  };
  const { versionOfNewBinary: _ignored, ...rest } = overrides;
  return { ran, deps: { ...base, ...rest } };
}

describe('classifyInstall', () => {
  it('calls an npx cache npx, not npm', () => {
    expect(classifyInstall(NPX_EXEC, true)).toBe('npx');
  });

  it('calls a platform package under node_modules npm', () => {
    expect(classifyInstall(NPM_EXEC, true)).toBe('npm');
  });

  it('reads a Windows path, which arrives with backslashes', () => {
    expect(
      classifyInstall(
        'C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\harborloop\\node_modules\\@gethrbr\\harborloop-win32-x64\\bin\\harbor.exe',
        true
      )
    ).toBe('npm');
  });

  it('calls anything uncompiled source, whatever the path looks like', () => {
    // In a checkout `execPath` is whichever node launched us, and it says
    // nothing about where harbor came from. Classifying on it would label every
    // checkout by the node on PATH.
    expect(classifyInstall(NPM_EXEC, false)).toBe('source');
  });

  it('admits when it does not know', () => {
    expect(classifyInstall('/usr/local/bin/harbor', true)).toBe('unknown');
  });
});

describe('upgradeCommandFor: what the daily job writes for the hook to print', () => {
  it('names `harbor update` only where it can work', () => {
    expect(upgradeCommandFor(NPM_EXEC, true)).toBe('harbor update');
  });

  it('falls back to the npx form everywhere else', () => {
    // Half an update beats none: under npx there is no install to replace, so
    // the command that at least re-wires the hooks is the honest one.
    expect(upgradeCommandFor(NPX_EXEC, true)).toBe(UPGRADE_COMMAND);
    expect(upgradeCommandFor(NPM_EXEC, false)).toBe(UPGRADE_COMMAND);
  });

  it('asks the binary `init` linked from when it runs as a hook', () => {
    // The daily job runs as a hardlink in `~/.harbor/bin`, a path that says nothing
    // about the install. Classified on its own path, every npm machine was told the
    // npx form, which re-wires the hooks and leaves `harbor` on PATH behind.
    const HOOK_EXEC = '/Users/x/.harbor/bin/session-context.mjs';
    expect(upgradeCommandFor(HOOK_EXEC, true, NPM_EXEC)).toBe('harbor update');
    expect(upgradeCommandFor(HOOK_EXEC, true, NPX_EXEC)).toBe(UPGRADE_COMMAND);
    expect(upgradeCommandFor(HOOK_EXEC, true, null)).toBe(UPGRADE_COMMAND);
  });

  it('never lets the record overrule a path that already answers', () => {
    expect(upgradeCommandFor(NPX_EXEC, true, NPM_EXEC)).toBe(UPGRADE_COMMAND);
    expect(upgradeCommandFor(NPM_EXEC, false, NPM_EXEC)).toBe(UPGRADE_COMMAND);
  });
});

describe('runUpdate', () => {
  it('installs, then re-wires, in that order', async () => {
    const { ran, deps: d } = deps();
    const result = await runUpdate({ check: false }, d);

    expect(result).toEqual({ kind: 'updated', from: '0.4.1', to: '0.5.0' });
    expect(ran).toEqual([
      `run npm install -g ${CLI_PACKAGE}@0.5.0`,
      'capture npm prefix -g',
      'capture /opt/homebrew/bin/harbor version',
      'run /opt/homebrew/bin/harbor init',
    ]);
  });

  it('pins the version it resolved rather than re-resolving `@latest`', async () => {
    // The registry can move between the check and the install. If it does, the
    // version assertion two steps later would be comparing what got installed
    // against a tag that changed meaning underneath it, and would either pass
    // wrongly or fail for a reason nobody could act on.
    const { ran, deps: d } = deps({ release: async () => released('0.4.1', '0.9.9'), versionOfNewBinary: '0.9.9' });
    await runUpdate({ check: false }, d);

    expect(ran[0]).toBe(`run npm install -g ${CLI_PACKAGE}@0.9.9`);
    expect(ran[0]).not.toContain('@latest');
  });

  it('runs `init` from the NEWLY installed binary, never from itself', async () => {
    const { ran, deps: d } = deps();
    await runUpdate({ check: false }, d);
    expect(ran).toContain('run /opt/homebrew/bin/harbor init');
    expect(ran).not.toContain(`run ${NPM_EXEC} init`);
  });

  it('does not re-wire when npm installed somewhere the PATH does not read', async () => {
    // Two node installs on one machine is ordinary. `npm install -g` writes to
    // the prefix of the npm that ran, which need not own the `harbor` the shell
    // finds, and that is a silent no-op dressed as a successful install.
    const { ran, deps: d } = deps({ versionOfNewBinary: '0.4.1' });
    const result = await runUpdate({ check: false }, d);

    expect(result.kind).toBe('shadowed');
    expect(ran.some((c) => c.endsWith('init'))).toBe(false);
  });

  it('stops at a failed install rather than re-wiring anyway', async () => {
    const { ran, deps: d } = deps({
      run: async (command, args) => {
        ran.push(`run ${command} ${args.join(' ')}`);
        return args[0] === 'install' ? 1 : 0;
      },
    });
    const result = await runUpdate({ check: false }, d);

    expect(result).toEqual({ kind: 'failed', step: `npm install -g ${CLI_PACKAGE}@0.5.0`, code: 1 });
    expect(ran.some((c) => c.endsWith('init'))).toBe(false);
  });

  it('refuses to npm-install over an npx cache, and touches nothing', async () => {
    const { ran, deps: d } = deps({ execPath: NPX_EXEC });
    const result = await runUpdate({ check: false }, d);

    expect(result).toMatchObject({ kind: 'manual', install: 'npx' });
    expect(ran).toEqual([]);
  });

  it('re-wires a machine that is on the latest version but wired to an older one', async () => {
    // The state `npm install -g harborloop@latest` leaves without `init`, and
    // the reason `update` is not just a version check: the version is right and
    // the hooks still point at the previous inode.
    const { ran, deps: d } = deps({
      release: async () => released('0.5.0', '0.5.0'),
      hooksCurrent: async () => false,
    });
    const result = await runUpdate({ check: false }, d);

    expect(result).toEqual({ kind: 'rewired', version: '0.5.0' });
    expect(ran).toEqual([`run ${NPM_EXEC} init`]);
  });

  it('does nothing when the version is current and the hooks point at it', async () => {
    const { ran, deps: d } = deps({ release: async () => released('0.5.0', '0.5.0') });
    const result = await runUpdate({ check: false }, d);

    expect(result).toEqual({ kind: 'current', version: '0.5.0' });
    expect(ran).toEqual([]);
  });

  it('re-wires when the scripts are current but no agent registers them', async () => {
    const { ran, deps: d } = deps({
      release: async () => released('0.5.0', '0.5.0'),
      hooksCurrent: async () => true,
      hooksRegistered: async () => false,
    });
    const result = await runUpdate({ check: false }, d);

    expect(result).toEqual({ kind: 'rewired', version: '0.5.0' });
    expect(ran).toEqual([`run ${NPM_EXEC} init`]);
  });

  it('says so under --check, in its own words', async () => {
    const { deps: d } = deps({
      release: async () => released('0.5.0', '0.5.0'),
      hooksRegistered: async () => false,
    });
    const result = await runUpdate({ check: true }, d);

    expect(result).toMatchObject({ kind: 'checked', hooksCurrent: true, hooksRegistered: false });
    const text = renderUpdate(result);
    expect(text).toContain('No agent on this machine is set up to run the hooks');
    expect(text).not.toContain('do not point at this binary');
  });

  it('re-runs init with what the last init was told to leave alone', async () => {
    const { ran, deps: d } = deps({
      initArgs: async () => ['init', '--no-daemon', '--no-cursor'],
    });
    const result = await runUpdate({ check: false }, d);

    expect(result).toEqual({ kind: 'updated', from: '0.4.1', to: '0.5.0' });
    expect(ran).toContain('run /opt/homebrew/bin/harbor init --no-daemon --no-cursor');
    expect(ran).not.toContain('run /opt/homebrew/bin/harbor init');
  });

  it('carries the same opt-outs down the re-wire path', async () => {
    const { ran, deps: d } = deps({
      release: async () => released('0.5.0', '0.5.0'),
      hooksCurrent: async () => false,
      initArgs: async () => ['init', '--no-codex'],
    });
    await runUpdate({ check: false }, d);

    expect(ran).toEqual([`run ${NPM_EXEC} init --no-codex`]);
  });

  it('will not spawn `node init` in a source checkout', async () => {
    const { ran, deps: d } = deps({
      compiled: false,
      execPath: '/usr/local/bin/node',
      release: async () => released('0.5.0', '0.5.0'),
      hooksCurrent: async () => false,
    });
    const result = await runUpdate({ check: false }, d);

    expect(result).toMatchObject({ kind: 'rewire-needed', install: 'source' });
    expect(ran).toEqual([]);
  });

  it('changes nothing under --check, even when behind', async () => {
    const { ran, deps: d } = deps();
    const result = await runUpdate({ check: true }, d);

    expect(result).toMatchObject({ kind: 'checked', behind: true, latest: '0.5.0' });
    expect(ran).toEqual([]);
  });

  it('reports stale hooks under --check even when the version is current', async () => {
    // Stale hooks are invisible from the version alone.
    const { deps: d } = deps({
      release: async () => released('0.5.0', '0.5.0'),
      hooksCurrent: async () => false,
    });
    const result = await runUpdate({ check: true }, d);

    expect(result).toMatchObject({ kind: 'checked', behind: false, hooksCurrent: false });
  });

  it('installs nothing when the registry cannot be read', async () => {
    const { ran, deps: d } = deps({ release: async () => ({ kind: 'unreachable' }) });
    const result = await runUpdate({ check: false }, d);

    expect(result).toEqual({ kind: 'unreachable' });
    expect(ran).toEqual([]);
  });

  it('installs nothing when this build cannot say its own version', async () => {
    // Comparing `unknown` against a real version would make the machine
    // permanently behind, and this command would install on every run.
    const { ran, deps: d } = deps({ release: async () => ({ kind: 'unknown-version' }) });
    const result = await runUpdate({ check: false }, d);

    expect(result).toEqual({ kind: 'unreachable' });
    expect(ran).toEqual([]);
  });

  it('uses npm.cmd and the bare prefix on Windows', async () => {
    const { ran, deps: d } = deps({ platform: 'win32' });
    await runUpdate({ check: false }, d);
    // npm's global bin is `<prefix>` itself on Windows, not `<prefix>/bin`.
    expect(ran).toEqual([
      `run npm.cmd install -g ${CLI_PACKAGE}@0.5.0`,
      'capture npm.cmd prefix -g',
      'capture /opt/homebrew\\harbor.cmd version',
      'run /opt/homebrew\\harbor.cmd init',
    ]);
  });
});

describe('runUpdate: the steps that can fail after the install', () => {
  it('stops when npm cannot say where it installed, and names that step', async () => {
    const { ran, deps: d } = deps({
      capture: async (command, args) => {
        ran.push(`capture ${command} ${args.join(' ')}`);
        return args[0] === 'prefix' ? '  \n' : null;
      },
    });
    const result = await runUpdate({ check: false }, d);
    expect(result).toEqual({ kind: 'failed', step: 'npm prefix -g', code: 1 });
    expect(ran.some((line) => line.includes('init'))).toBe(false);
  });

  it('says nothing answered when the new binary prints no version', async () => {
    const { deps: d } = deps({
      capture: async (_command, args) => (args[0] === 'prefix' ? '/opt/homebrew' : null),
    });
    expect(await runUpdate({ check: false }, d)).toEqual({
      kind: 'shadowed',
      wanted: '0.5.0',
      found: 'nothing',
      path: '/opt/homebrew/bin/harbor',
    });
  });

  it('reports an init that failed after the install, with its exit code', async () => {
    const { deps: d } = deps({ run: async (_command, args) => (args[0] === 'init' ? 3 : 0) });
    const result = await runUpdate({ check: false }, d);
    expect(result).toEqual({ kind: 'failed', step: '/opt/homebrew/bin/harbor init', code: 3 });
    expect(updateExitCode(result)).toBe(3);
  });

  it('reports a re-wire whose init failed', async () => {
    const { deps: d } = deps({
      release: async () => released('0.5.0', '0.5.0'),
      hooksCurrent: async () => false,
      run: async () => 4,
    });
    expect(await runUpdate({ check: false }, d)).toEqual({ kind: 'failed', step: `${NPM_EXEC} init`, code: 4 });
  });
});

describe('renderUpdate and updateExitCode', () => {
  const cases: Array<[UpdateResult, RegExp, number]> = [
    [{ kind: 'updated', from: '0.4.1', to: '0.5.0' }, /^harbor is now 0\.5\.0 \(was 0\.4\.1\), and the hooks point at it\.$/, 0],
    [{ kind: 'rewired', version: '0.5.0' }, /0\.5\.0 was already current; the hooks now point at it\./, 0],
    [{ kind: 'current', version: '0.5.0' }, /0\.5\.0 is the latest release, and the hooks point at it\./, 0],
    [{ kind: 'manual', install: 'npx', current: '0.4.1', latest: '0.5.0' }, /0\.5\.0 is available[\s\S]*through `npx`[\s\S]*npm install -g/, 1],
    [{ kind: 'manual', install: 'unknown', current: '0.4.1', latest: '0.5.0' }, /Could not tell how this harbor was installed/, 1],
    [{ kind: 'rewire-needed', version: '0.5.0', install: 'source' }, /not wired to it\.\n\nThis is a source checkout/, 1],
    [{ kind: 'unreachable' }, /Could not read the registry[\s\S]*Nothing was changed\./, 1],
    [{ kind: 'shadowed', wanted: '0.5.0', found: '0.4.1', path: '/usr/bin/harbor' }, /\/usr\/bin\/harbor still reports 0\.4\.1[\s\S]*which -a harbor/, 1],
    [{ kind: 'failed', step: 'npm install', code: 0 }, /^Update stopped: `npm install` exited 0\. Nothing after it ran\.$/, 1],
  ];

  it.each(cases)('renders %j', (result, words, code) => {
    expect(renderUpdate(result)).toMatch(words);
    expect(updateExitCode(result)).toBe(code);
  });

  it('under --check, tells an npm install to run update, and another install what to do instead', () => {
    const base = { kind: 'checked' as const, current: '0.4.1', latest: '0.5.0', behind: true, hooksCurrent: true, hooksRegistered: true };
    expect(renderUpdate({ ...base, install: 'npm' })).toContain('Run `harbor update` to install it and re-wire the hooks.');
    expect(renderUpdate({ ...base, install: 'source' })).toContain('git pull && npm run build');
    expect(renderUpdate({ ...base, install: 'npm', behind: false })).toBe(`${CLI_PACKAGE} 0.4.1 is the latest release.`);
    expect(updateExitCode({ ...base, install: 'npm' })).toBe(0);
  });
});
