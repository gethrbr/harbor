import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  APP_RELEASED_PLATFORMS,
  AppInstallError,
  appAsset,
  appNotYetReleased,
  appDir,
  appProgram,
  installedAppPath,
  launchCommand,
  linuxLaunch,
  runningAppError,
  parseChecksums,
  releaseBase,
  runApp,
  systemRunToEnd,
  type AppDeps,
} from '../commands/app.js';

const sha = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

/** A fake release on 127.0.0.1: file name to body. A missing name answers 404. */
async function fakeRelease(files: Map<string, Buffer | string>): Promise<{ server: Server; base: string; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? '').replace(/^\/v0\.0\.1\//, ''));
    hits.push(name);
    const body = files.get(name);
    if (body === undefined) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.setHeader('content-length', String(Buffer.byteLength(body)));
    res.end(body);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${port}/v0.0.1`, hits };
}

let scratch: string;
let server: Server | null = null;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'harbor-app-test-'));
  process.env['HARBOR_HOME'] = join(scratch, 'harbor-home');
});

afterEach(async () => {
  delete process.env['HARBOR_HOME'];
  if (server) await new Promise<void>((done) => server!.close(() => done()));
  server = null;
  rmSync(scratch, { recursive: true, force: true });
});

function deps(base: string, overrides: Partial<AppDeps> = {}): AppDeps & { launched: string[]; said: string[] } {
  const launched: string[] = [];
  const said: string[] = [];
  return {
    env: { HARBOR_APP_RELEASE_URL: base, HARBOR_LOCAL_PORT: '4199', PATH: '/usr/bin:/bin' },
    platform: 'linux',
    arch: 'x64',
    version: '0.0.1',
    fetchImpl: fetch,
    run: systemRunToEnd(process.env),
    launch: async (path) => {
      launched.push(path);
    },
    say: (line) => said.push(line),
    cliCommand: ['/usr/local/bin/node', '/opt/harbor/dist/index.js'],
    launched,
    said,
    ...overrides,
  };
}

describe('harbor app', () => {
  it('downloads the AppImage, checks it, installs it in ~/.harbor/app and opens it', async () => {
    const image = Buffer.from('#!/bin/sh\necho harbor\n');
    const name = 'Harbor-0.0.1-linux-x64.AppImage';
    const release = await fakeRelease(new Map<string, Buffer | string>([[name, image], ['SHA256SUMS.txt', `${sha(image)}  ${name}\n`]]));
    server = release.server;
    const run = deps(release.base);

    const result = await runApp(run);

    const installed = join(appDir(), 'Harbor.AppImage');
    expect(result).toEqual({ path: installed, version: '0.0.1', downloaded: true });
    expect(readFileSync(installed)).toEqual(image);
    expect(statSync(installed).mode & 0o777).toBe(0o755);
    expect(run.launched).toEqual([installed]);
    // No download folder is left behind.
    expect(readdirSync(appDir()).filter((entry) => entry.startsWith('.download-'))).toEqual([]);
    const launch = JSON.parse(readFileSync(join(appDir(), 'launch.json'), 'utf8')) as Record<string, unknown>;
    expect(launch).toEqual({
      cli: ['/usr/local/bin/node', '/opt/harbor/dist/index.js'],
      version: '0.0.1',
      env: { HARBOR_LOCAL_PORT: '4199', PATH: '/usr/bin:/bin' },
    });
    expect(appDir().startsWith(scratch)).toBe(true);
  });

  it('opens the installed app without downloading again when it is this version', async () => {
    const image = Buffer.from('app');
    const name = 'Harbor-0.0.1-linux-x64.AppImage';
    const release = await fakeRelease(new Map<string, Buffer | string>([[name, image], ['SHA256SUMS.txt', `${sha(image)}  ${name}\n`]]));
    server = release.server;
    await runApp(deps(release.base));
    release.hits.length = 0;

    const again = deps(release.base);
    const result = await runApp(again);

    expect(result.downloaded).toBe(false);
    expect(release.hits).toEqual([]);
    expect(again.launched).toHaveLength(1);
  });

  it('refuses a download whose checksum does not match, and installs nothing', async () => {
    const name = 'Harbor-0.0.1-linux-x64.AppImage';
    const release = await fakeRelease(
      new Map<string, Buffer | string>([[name, 'tampered'], ['SHA256SUMS.txt', `${sha('the real build')}  ${name}\n`]])
    );
    server = release.server;
    const run = deps(release.base);

    const error = await runApp(run).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(AppInstallError);
    expect((error as Error).message).toMatch(/did not match the checksum.*deleted it/);
    expect(existsSync(join(appDir(), 'Harbor.AppImage'))).toBe(false);
    expect(existsSync(join(appDir(), 'installed.json'))).toBe(false);
    expect(readdirSync(appDir()).filter((entry) => entry.startsWith('.download-'))).toEqual([]);
    expect(run.launched).toEqual([]);
  });

  it('says plainly when the release has no app or no checksum for this machine', async () => {
    const release = await fakeRelease(new Map<string, Buffer | string>([['SHA256SUMS.txt', `${sha('x')}  Harbor-0.0.1-mac-arm64.zip\n`]]));
    server = release.server;
    await expect(runApp(deps(release.base))).rejects.toThrow(
      /lists no checksum for Harbor-0\.0\.1-linux-x64\.AppImage, so Harbor will not install it/
    );

    const empty = await fakeRelease(new Map());
    const second = empty.server;
    try {
      await expect(runApp(deps(empty.base))).rejects.toThrow(/not in the release yet .*404.*harbor update/);
    } finally {
      await new Promise<void>((done) => second.close(() => done()));
    }
  });

  it('says what to do when the network is down', async () => {
    const offline: typeof fetch = () => Promise.reject(new TypeError('fetch failed'));
    await expect(runApp(deps('http://127.0.0.1:9/v0.0.1', { fetchImpl: offline }))).rejects.toThrow(
      /Could not download .*fetch failed\. Check your internet connection, then run harbor app again\./
    );
  });

  it.runIf(process.platform === 'darwin')('unpacks a macOS zip with ditto into ~/.harbor/app/Harbor.app', async () => {
    const build = join(scratch, 'build');
    mkdirSync(join(build, 'Harbor.app', 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(build, 'Harbor.app', 'Contents', 'MacOS', 'Harbor'), 'binary');
    const zip = join(scratch, 'app.zip');
    execFileSync('ditto', ['-c', '-k', '--keepParent', join(build, 'Harbor.app'), zip]);
    const body = readFileSync(zip);
    const name = 'Harbor-0.0.1-mac-arm64.zip';
    const release = await fakeRelease(new Map<string, Buffer | string>([[name, body], ['SHA256SUMS.txt', `${sha(body)} *${name}\n`]]));
    server = release.server;

    const result = await runApp(deps(release.base, { platform: 'darwin', arch: 'arm64' }));

    expect(result.path).toBe(join(appDir(), 'Harbor.app'));
    expect(readFileSync(join(result.path, 'Contents', 'MacOS', 'Harbor'), 'utf8')).toBe('binary');
    // Downloaded by Node: no quarantine flag for Gatekeeper to act on.
    const attrs = execFileSync('xattr', ['-r', result.path], { encoding: 'utf8' });
    expect(attrs).not.toContain('com.apple.quarantine');
  });
});

describe('the release address and assets', () => {
  it('names the build for each supported machine and refuses the rest in plain words', () => {
    expect(appAsset('darwin', 'arm64', '1.2.3').name).toBe('Harbor-1.2.3-mac-arm64.zip');
    expect(appAsset('darwin', 'x64', '1.2.3').name).toBe('Harbor-1.2.3-mac-x64.zip');
    expect(appAsset('linux', 'x64', '1.2.3').name).toBe('Harbor-1.2.3-linux-x64.AppImage');
    expect(appAsset('win32', 'x64', '1.2.3')).toEqual({ name: 'Harbor-1.2.3-win-x64.zip', kind: 'win-zip', label: 'Windows (x64)' });
    // Windows on Arm runs the x64 build: no Arm Postgres or CLI for Windows.
    expect(appAsset('win32', 'arm64', '1.2.3').name).toBe('Harbor-1.2.3-win-x64.zip');
    expect(appAsset('win32', 'arm64', '1.2.3').label).toBe('Windows on Arm (the x64 build)');
    expect(() => appAsset('win32', 'ia32', '1.2.3')).toThrow(/macOS, Windows and Linux .*run harbor ui/);
    expect(() => appAsset('freebsd', 'x64', '1.2.3')).toThrow(/not for freebsd on x64/);
  });

  it('uses the GitHub release unless an https or loopback override is set', () => {
    expect(releaseBase({}, '1.2.3')).toBe('https://github.com/gethrbr/harbor/releases/download/v1.2.3');
    expect(releaseBase({ HARBOR_APP_RELEASE_URL: 'http://localhost:9000/r/' }, '1.2.3')).toBe('http://localhost:9000/r');
    expect(() => releaseBase({ HARBOR_APP_RELEASE_URL: 'http://example.com/r' }, '1.2.3')).toThrow(/https/);
    expect(releaseBase({ HARBOR_APP_RELEASE_URL: '/builds/release/' }, '1.2.3')).toBe('file:///builds/release');
  });

  it('installs from a local build folder, checked like a download', async () => {
    const image = Buffer.from('local build');
    const name = 'Harbor-0.0.1-linux-x64.AppImage';
    const folder = join(scratch, 'release');
    mkdirSync(folder);
    writeFileSync(join(folder, name), image);
    writeFileSync(join(folder, 'SHA256SUMS.txt'), `${sha(image)}  ${name}\n`);
    const offline: typeof fetch = () => Promise.reject(new Error('no network for a local folder'));

    const run = deps(folder, { fetchImpl: offline });
    const result = await runApp(run);

    expect(result.downloaded).toBe(true);
    expect(readFileSync(result.path)).toEqual(image);
    expect(run.launched).toEqual([result.path]);

    rmSync(join(appDir(), 'installed.json'));
    writeFileSync(join(folder, name), 'tampered');
    await expect(runApp(deps(folder, { fetchImpl: offline }))).rejects.toThrow(/did not match the checksum/);
    rmSync(join(folder, name));
    await expect(runApp(deps(folder, { fetchImpl: offline }))).rejects.toThrow(/is not in .*release\. Build the app there first/);
  });

  it('reads sha256sum lines, with or without the binary marker', () => {
    const a = 'a'.repeat(64);
    const b = 'B'.repeat(64);
    const sums = parseChecksums(`${a}  one.zip\n${b} *two.AppImage\nnot a line\n`);
    expect(sums.get('one.zip')).toBe(a);
    expect(sums.get('two.AppImage')).toBe('b'.repeat(64));
    expect(sums.size).toBe(2);
  });
});

/** A Windows release zip built here: `files` (relative path to body) under `top`, or at its root. */
function windowsZip(files: Record<string, string>, top: string | null): Buffer {
  const src = join(scratch, `zip-src-${Math.random().toString(16).slice(2)}`);
  const root = top === null ? src : join(src, top);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  const out = join(scratch, `${Math.random().toString(16).slice(2)}.zip`);
  execFileSync('zip', ['-qr', out, '.'], { cwd: src });
  return readFileSync(out);
}

async function windowsRelease(zip: Buffer): Promise<string> {
  const name = 'Harbor-0.0.1-win-x64.zip';
  const release = await fakeRelease(new Map<string, Buffer | string>([[name, zip], ['SHA256SUMS.txt', `${sha(zip)}  ${name}\n`]]));
  server = release.server;
  return release.base;
}

// `tar` here is bsdtar, which reads zips the way Windows' own tar.exe (also
// bsdtar) does, so the unpack runs for real on this machine.
// GNU tar (Linux CI) cannot read a zip; these run where tar is bsdtar, as on Windows.
const tarReadsZip = !/GNU tar/.test(
  spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout ?? ''
);

describe.skipIf(!tarReadsZip)('harbor app on Windows', () => {
  it('unpacks the zip with tar into the app folder and opens Harbor.exe', async () => {
    const base = await windowsRelease(windowsZip({ 'Harbor.exe': 'exe', 'resources/app.asar': 'asar' }, null));
    const run = deps(base, { platform: 'win32' });
    const result = await runApp(run);

    expect(result.path).toBe(join(appDir(), 'Harbor'));
    expect(readFileSync(join(result.path, 'Harbor.exe'), 'utf8')).toBe('exe');
    expect(readFileSync(join(result.path, 'resources', 'app.asar'), 'utf8')).toBe('asar');
    expect(run.launched).toEqual([result.path]);
    // launch.json beside the folder, where the app looks for it (the folder above Harbor.exe's).
    expect(existsSync(join(appDir(), 'launch.json'))).toBe(true);
    expect(readdirSync(appDir()).filter((name) => name.startsWith('.download-'))).toEqual([]);
  });

  it('takes a zip whose files sit in one folder', async () => {
    const base = await windowsRelease(windowsZip({ 'Harbor.exe': 'exe' }, 'win-unpacked'));
    const result = await runApp(deps(base, { platform: 'win32' }));
    expect(readFileSync(join(result.path, 'Harbor.exe'), 'utf8')).toBe('exe');
  });

  it('installs nothing from a zip with no Harbor.exe', async () => {
    const base = await windowsRelease(windowsZip({ 'readme.txt': 'x' }, null));
    await expect(runApp(deps(base, { platform: 'win32' }))).rejects.toThrow(/held no Harbor\.exe\. Nothing was installed/);
    expect(existsSync(join(appDir(), 'Harbor'))).toBe(false);
    expect(existsSync(join(appDir(), 'installed.json'))).toBe(false);
  });

  it('says to quit Harbor when Windows refuses to replace the running app, and passes other failures on', () => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      const err = Object.assign(new Error('rename'), { code });
      expect(runningAppError(err)?.message).toMatch(/The Harbor app is open.*Quit Harbor.*run harbor app again/);
    }
    expect(runningAppError(Object.assign(new Error('x'), { code: 'ENOSPC' }))).toBeNull();
    expect(runningAppError(new Error('no code'))).toBeNull();
  });

  it('opens Harbor.exe inside the installed folder', () => {
    const folder = installedAppPath(join('C:', 'h', 'app'), 'win-zip');
    expect(folder).toBe(join('C:', 'h', 'app', 'Harbor'));
    expect(appProgram(folder, 'win-zip')).toBe(join(folder, 'Harbor.exe'));
    expect(launchCommand(folder, 'win-zip', {})).toEqual({ command: join(folder, 'Harbor.exe'), args: [], env: {} });
  });
});

describe('opening the app on macOS and Linux', () => {
  it('opens the bundle with open on macOS', () => {
    expect(launchCommand('/h/app/Harbor.app', 'mac-zip', { A: '1' })).toEqual({
      command: 'open',
      args: ['/h/app/Harbor.app'],
      env: { A: '1' },
    });
  });

  // Ubuntu 22.04+ ships without libfuse2, which an AppImage needs to mount itself.
  it('runs the AppImage unpacked, so it works without libfuse2', () => {
    const launch = launchCommand('/h/app/Harbor.AppImage', 'appimage', { A: '1' }, () => null);
    expect(launch).toEqual({ command: '/h/app/Harbor.AppImage', args: [], env: { A: '1', APPIMAGE_EXTRACT_AND_RUN: '1' } });
  });

  // Ubuntu 24.04's AppArmor rule forbids the user namespaces Electron sandboxes with.
  it("turns Chromium's sandbox off only where Ubuntu forbids the user namespaces it needs", () => {
    expect(linuxLaunch({}, '1\n').args).toEqual(['--no-sandbox']);
    expect(linuxLaunch({}, '0\n').args).toEqual([]);
    expect(linuxLaunch({}, null).args).toEqual([]);
    expect(launchCommand('/h/a.AppImage', 'appimage', {}, () => '1').args).toEqual(['--no-sandbox']);
  });
});

// macOS ships first; Windows and Linux join in the next release (decided 2026-12-09).
describe('the systems this release carries', () => {
  it('ships the macOS app only, for now', () => {
    expect([...APP_RELEASED_PLATFORMS]).toEqual(['darwin']);
    expect(appNotYetReleased('darwin', {})).toBeNull();
  });

  it('refuses Windows and Linux in plain words, with the way out', () => {
    for (const [platform, name] of [
      ['win32', 'Windows'],
      ['linux', 'Linux'],
    ] as const) {
      const refusal = appNotYetReleased(platform, {});
      expect(refusal).toBeInstanceOf(AppInstallError);
      expect(refusal?.message).toBe(
        `The Harbor app for ${name} is not in this release yet: it comes in the next one. ` +
          'Nothing was downloaded. Meanwhile, harbor ui opens the same app in your browser.'
      );
      expect(refusal?.message).not.toContain('\u2014');
    }
  });

  it('downloads nothing on Windows or Linux from the real release', async () => {
    const release = await fakeRelease(new Map<string, Buffer | string>());
    server = release.server;
    const real = { ...deps(release.base), env: { PATH: '/usr/bin:/bin' } };
    await expect(runApp({ ...real, platform: 'win32' })).rejects.toThrow(/for Windows is not in this release yet/);
    await expect(runApp({ ...real, platform: 'linux' })).rejects.toThrow(/for Linux is not in this release yet/);
    expect(release.hits).toEqual([]);
    expect(existsSync(join(appDir(), 'launch.json'))).toBe(false);
  });

  it('opens a Linux build already installed from HARBOR_APP_RELEASE_URL, even with the variable gone', async () => {
    const image = Buffer.from('#!/bin/sh\necho harbor\n');
    const name = 'Harbor-0.0.1-linux-x64.AppImage';
    const release = await fakeRelease(new Map<string, Buffer | string>([[name, image], ['SHA256SUMS.txt', `${sha(image)}  ${name}\n`]]));
    server = release.server;
    await runApp(deps(release.base));
    const hitsAfterInstall = release.hits.length;

    const later = deps(release.base, { env: { PATH: '/usr/bin:/bin' } });
    const result = await runApp(later);

    expect(result.downloaded).toBe(false);
    expect(later.launched).toEqual([join(appDir(), 'Harbor.AppImage')]);
    expect(release.hits.length).toBe(hitsAfterInstall);
  });

  it('still installs a Windows or Linux build given by HARBOR_APP_RELEASE_URL, to test it before release', () => {
    expect(appNotYetReleased('win32', { HARBOR_APP_RELEASE_URL: 'C:\\builds\\release' })).toBeNull();
    expect(appNotYetReleased('linux', { HARBOR_APP_RELEASE_URL: 'http://localhost:9000/r' })).toBeNull();
  });

  it('leaves an unknown system to the build check, which names what is built', () => {
    expect(appNotYetReleased('freebsd', {})).toBeNull();
  });
});
