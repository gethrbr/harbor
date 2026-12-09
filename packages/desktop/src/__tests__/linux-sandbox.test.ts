// Ubuntu 24.04 turns on AppArmor's `apparmor_restrict_unprivileged_userns`. An
// AppImage cannot carry Chromium's setuid sandbox helper, so Electron sandboxes
// with user namespaces, which that rule forbids: the app would die at start with
// "The SUID sandbox helper binary was found, but is not configured correctly".
//
// The app itself cannot catch that: Chromium starts its zygote, and dies, before
// main.ts runs, so a relaunch from main.ts never happens. The fix lives in the
// AppImage's launcher instead. electron-builder (26.18 here) writes an `AppRun`
// that tries `unshare -Ur true` and adds `--no-sandbox` when user namespaces are
// refused, however the AppImage is started: a double-click, the menu entry, a
// terminal or `harbor app` (which also passes the switch, read from the same
// setting). These tests run that very launcher, so an electron-builder that
// drops the check fails here, not on someone's Ubuntu.

import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

interface AppRunConfig {
  DesktopFileName: string;
  ExecutableName: string;
  ProductName: string;
  ProductFilename: string;
  ResourceName: string;
}

type GenerateAppRun = (config: AppRunConfig) => string;

/** electron-builder's own AppRun writer, from the copy that builds Harbor's AppImage. */
function appRunWriter(): GenerateAppRun {
  const require = createRequire(import.meta.url);
  const builder = dirname(require.resolve('electron-builder/package.json'));
  const util = require(
    require.resolve('app-builder-lib/out/targets/appimage/appImageUtil.js', { paths: [builder] })
  ) as { generateAppRunScript: GenerateAppRun };
  return util.generateAppRunScript;
}

/**
 * An AppDir with the real AppRun, a stand-in Harbor binary that prints the
 * switches it got, and an `unshare` that answers as the system would. AppRun
 * puts its own folder first on PATH, so this `unshare` is the one it runs.
 */
function appDir(usernsAllowed: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'harbor-appdir-'));
  const script = appRunWriter()({
    DesktopFileName: 'harbor.desktop',
    ExecutableName: 'harbor',
    ProductName: 'Harbor',
    ProductFilename: 'Harbor',
    ResourceName: 'appimagekit-harbor',
  });
  const out = join(dir, 'args.txt');
  const files: Array<[string, string]> = [
    ['AppRun', script],
    ['harbor', `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${out}"\n`],
    ['unshare', `#!/usr/bin/env bash\nexit ${usernsAllowed ? 0 : 1}\n`],
  ];
  for (const [name, text] of files) {
    writeFileSync(join(dir, name), text);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}

/** Start the AppImage's launcher with `args`; the switches the app was started with. */
function launch(usernsAllowed: boolean, args: string[] = []): string[] {
  const dir = appDir(usernsAllowed);
  const run = spawnSync('bash', [join(dir, 'AppRun'), ...args], {
    env: { PATH: process.env['PATH'] ?? '', APPDIR: dir, HOME: process.env['HOME'] ?? '' },
    encoding: 'utf8',
  });
  expect(run.status, run.stderr).toBe(0);
  return readFileSync(join(dir, 'args.txt'), 'utf8').split('\n').filter(Boolean);
}

describe.skipIf(process.platform === 'win32')('the AppImage on a Linux that refuses user namespaces', () => {
  it('starts the app with --no-sandbox when Ubuntu 24.04 refuses them', () => {
    expect(launch(false)).toEqual(['--no-sandbox']);
  });

  it('keeps the sandbox where user namespaces work', () => {
    expect(launch(true)).toEqual([]);
  });

  it('passes the arguments through, and adds the switch once when harbor app already did', () => {
    expect(launch(false, ['--no-sandbox', 'harbor://open'])).toEqual(['--no-sandbox', 'harbor://open']);
    expect(launch(false, ['harbor://open'])).toEqual(['--no-sandbox', 'harbor://open']);
  });
});
