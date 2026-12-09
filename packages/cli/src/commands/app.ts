// `harbor app`: the Harbor desktop app, downloaded, checked and opened.
//
// The app is not notarized, so it is never offered as a browser download: a
// browser marks the file with macOS's quarantine flag, and Gatekeeper then
// refuses an ad-hoc signed app. Node's fetch sets no such flag. The download
// comes from this CLI's own GitHub release, its SHA-256 is checked against the
// release's `SHA256SUMS.txt`, and it is unpacked to `~/.harbor/app`.
//
// `launch.json` beside the app tells it how to run this CLI (`harbor local`,
// `harbor knowledge --send`): an app opened from the Dock gets a bare PATH and
// none of the shell's environment.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isLoopbackUrl } from '../endpoints.js';
import { harborDir } from '../paths.js';

/** Where releases live. `HARBOR_APP_RELEASE_URL` replaces it (a test server, a mirror). */
export const RELEASE_DOWNLOAD_BASE = 'https://github.com/gethrbr/harbor/releases/download';

/** The checksums file each release carries, `<sha256>  <file name>` per line. */
export const CHECKSUMS_FILE = 'SHA256SUMS.txt';

/** A download bigger than this is refused: a real build is about 120 MB. */
const MAX_DOWNLOAD_BYTES = 600 * 1024 * 1024;

/** Environment the app passes on to the CLI it runs, when this run had it set. */
const PASSED_ENV = ['HARBOR_HOME', 'HARBOR_LOCAL_PORT', 'HARBOR_LOCAL_HOME', 'PATH'] as const;

export class AppInstallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AppInstallError';
  }
}

/** The release file for one machine, and how it is unpacked. */
export interface AppAsset {
  readonly name: string;
  readonly kind: 'mac-zip' | 'appimage' | 'win-zip';
  /** The words for this machine in messages: "macOS (Apple silicon)". */
  readonly label: string;
}

/** What `launch.json` holds; the desktop app reads it at start. */
export interface AppLaunchFile {
  /** The command that runs this CLI: the binary, or node and its script. */
  readonly cli: readonly string[];
  readonly version: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface AppDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  /** The CLI's version: the app comes from the same release. */
  readonly version: string;
  readonly fetchImpl: typeof fetch;
  /** Run a program to its end, for `ditto` (macOS) or `tar` (Windows). */
  readonly run: (command: string, args: readonly string[]) => Promise<{ code: number; output: string }>;
  /** Open the installed app, detached from this terminal. */
  readonly launch: (path: string, kind: AppAsset['kind']) => Promise<void>;
  readonly say: (line: string) => void;
  /** How the app should run this CLI. */
  readonly cliCommand: readonly string[];
}

export interface AppResult {
  readonly path: string;
  readonly version: string;
  /** False when the installed app was already this version. */
  readonly downloaded: boolean;
}

/** `~/.harbor/app`, read at call time so a test's `HARBOR_HOME` moves it. */
export function appDir(): string {
  return join(harborDir(), 'app');
}

/**
 * The systems whose app the GitHub release carries. macOS ships first; the
 * Windows and Linux builds join in the next release (Roei, 2026-12-09), and
 * adding them here is the switch. Their asset and install code below stays
 * tested so that switch is all the follow-up release needs.
 */
export const APP_RELEASED_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set<NodeJS.Platform>(['darwin']);

const NEXT_RELEASE_NAMES: Readonly<Partial<Record<NodeJS.Platform, string>>> = {
  win32: 'Windows',
  linux: 'Linux',
};

/**
 * Why `harbor app` will not install here yet, or null when it will. A build
 * from `HARBOR_APP_RELEASE_URL` (a local folder or test server) is always
 * allowed: that is how the Windows and Linux builds are tested before release.
 */
export function appNotYetReleased(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): AppInstallError | null {
  if (APP_RELEASED_PLATFORMS.has(platform)) return null;
  if (env['HARBOR_APP_RELEASE_URL']?.trim()) return null;
  const name = NEXT_RELEASE_NAMES[platform];
  if (!name) return null;
  return new AppInstallError(
    `The Harbor app for ${name} is not in this release yet: it comes in the next one. ` +
      'Nothing was downloaded. Meanwhile, harbor ui opens the same app in your browser.'
  );
}

/** The file this machine needs from the release, or why there is none. */
export function appAsset(platform: NodeJS.Platform, arch: string, version: string): AppAsset {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    return {
      name: `Harbor-${version}-mac-${arch}.zip`,
      kind: 'mac-zip',
      label: arch === 'arm64' ? 'macOS (Apple silicon)' : 'macOS (Intel)',
    };
  }
  if (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) {
    return { name: `Harbor-${version}-linux-${arch}.AppImage`, kind: 'appimage', label: `Linux (${arch})` };
  }
  // Windows on Arm runs the x64 build: Harbor's database (Postgres) and the
  // CLI have no native Arm build for Windows, and Windows runs x64 programs
  // on Arm itself. One build keeps the app and the rest on the same arch.
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) {
    return {
      name: `Harbor-${version}-win-x64.zip`,
      kind: 'win-zip',
      label: arch === 'arm64' ? 'Windows on Arm (the x64 build)' : 'Windows (x64)',
    };
  }
  throw new AppInstallError(
    `The Harbor app is built for macOS, Windows and Linux (x64 and arm64), not for ${platform} on ${arch}. ` +
      'Harbor itself still works here: run harbor ui to open it in your browser.'
  );
}

/**
 * The release folder for `version`. An override must be https, http on this
 * machine (a test server), or a folder on this machine (a local build, given
 * as a full path or a file: URL): the checksum is only as good as the place it
 * came from.
 */
export function releaseBase(env: NodeJS.ProcessEnv, version: string): string {
  const override = env['HARBOR_APP_RELEASE_URL']?.trim();
  if (!override) return `${RELEASE_DOWNLOAD_BASE}/v${version}`;
  if (isAbsolute(override)) return pathToFileURL(override).href.replace(/\/+$/, '');
  const base = override.replace(/\/+$/, '');
  if (base.startsWith('file:')) return base;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new AppInstallError(`HARBOR_APP_RELEASE_URL is not a web address: "${override}". Unset it to use the GitHub release.`);
  }
  if (url.protocol !== 'https:' && !isLoopbackUrl(base)) {
    throw new AppInstallError(
      `HARBOR_APP_RELEASE_URL must be an https address, or http on this machine, not "${override}". Unset it to use the GitHub release.`
    );
  }
  return base;
}

/** `<hex>  <name>` lines (sha256sum's format, with or without the `*` binary marker). */
export function parseChecksums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split('\n')) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) sums.set(match[2], match[1].toLowerCase());
  }
  return sums;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** A file of a release folder on this machine, answered like a download. */
async function readLocal(url: string, what: string): Promise<Response> {
  const path = fileURLToPath(url);
  let size: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new Error('not a file');
    size = info.size;
  } catch {
    throw new AppInstallError(
      `${what} is not in ${dirname(path)}. Build the app there first (npm run dist:mac in packages/desktop), or unset HARBOR_APP_RELEASE_URL.`
    );
  }
  const body = Readable.toWeb(createReadStream(path)) as unknown as ConstructorParameters<typeof Response>[0];
  return new Response(body, { status: 200, headers: { 'content-length': String(size) } });
}

async function get(url: string, fetchImpl: typeof fetch, what: string): Promise<Response> {
  if (url.startsWith('file:')) return readLocal(url, what);
  let res: Response;
  try {
    res = await fetchImpl(url, { redirect: 'follow' });
  } catch (err) {
    throw new AppInstallError(
      `Could not download ${what} from ${hostOf(url)}: ${(err as Error).message}. ` +
        'Check your internet connection, then run harbor app again.'
    );
  }
  if (res.status === 404) {
    throw new AppInstallError(
      `${what} is not in the release yet (${hostOf(url)} answered 404). ` +
        'The desktop app may not be published for this version: run harbor update, then harbor app again.'
    );
  }
  if (!res.ok) {
    throw new AppInstallError(
      `Could not download ${what}: ${hostOf(url)} answered ${res.status}. Try harbor app again in a few minutes.`
    );
  }
  return res;
}

/** Stream `url` to `dest`, hashing as it goes, and refuse it unless the hash is `expected`. */
export async function downloadVerified(
  url: string,
  dest: string,
  expected: string,
  fetchImpl: typeof fetch,
  what: string
): Promise<void> {
  const res = await get(url, fetchImpl, what);
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > MAX_DOWNLOAD_BYTES) {
    throw new AppInstallError(`${what} is ${Math.round(declared / 1e6)} MB, more than a Harbor build can be. Nothing was installed.`);
  }
  if (res.body === null) throw new AppInstallError(`${hostOf(url)} sent ${what} with no content. Run harbor app again.`);

  const hash = createHash('sha256');
  const out = createWriteStream(dest, { mode: 0o600 });
  const closed = new Promise<void>((done, fail) => {
    out.on('finish', done);
    out.on('error', fail);
  });
  let bytes = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_DOWNLOAD_BYTES) {
        await reader.cancel();
        throw new AppInstallError(`${what} is bigger than a Harbor build can be. Nothing was installed.`);
      }
      hash.update(value);
      if (!out.write(value)) await new Promise<void>((drained) => out.once('drain', drained));
    }
  } catch (err) {
    out.destroy();
    await closed.catch(() => undefined);
    if (err instanceof AppInstallError) throw err;
    throw new AppInstallError(
      `The download of ${what} stopped part way: ${(err as Error).message}. Run harbor app again.`
    );
  }
  out.end();
  await closed;
  const actual = hash.digest('hex');
  if (actual !== expected) {
    await rm(dest, { force: true });
    throw new AppInstallError(
      `${what} did not match the checksum in the release, so Harbor deleted it and installed nothing. ` +
        'It may have been damaged on the way. Run harbor app again; if it fails twice, report it with harbor doctor.'
    );
  }
}

interface InstalledFile {
  readonly version: string;
  readonly asset: string;
  readonly sha256: string;
}

async function readInstalled(dir: string): Promise<InstalledFile | null> {
  try {
    const parsed = JSON.parse(await readFile(join(dir, 'installed.json'), 'utf8')) as Partial<InstalledFile>;
    if (typeof parsed.version !== 'string' || typeof parsed.asset !== 'string' || typeof parsed.sha256 !== 'string') {
      return null;
    }
    return { version: parsed.version, asset: parsed.asset, sha256: parsed.sha256 };
  } catch {
    return null;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Where the installed app lives in `~/.harbor/app`. */
export function installedAppPath(dir: string, kind: AppAsset['kind']): string {
  if (kind === 'mac-zip') return join(dir, 'Harbor.app');
  // On Windows the app is a folder (Harbor.exe and what it loads), and
  // `launch.json` sits beside that folder, where the app looks for it.
  if (kind === 'win-zip') return join(dir, 'Harbor');
  return join(dir, 'Harbor.AppImage');
}

/** The program that opens the installed app: the folder's `Harbor.exe` on Windows. */
export function appProgram(path: string, kind: AppAsset['kind']): string {
  return kind === 'win-zip' ? join(path, WINDOWS_EXE) : path;
}

/** The Windows app's program, as electron-builder names it from `productName`. */
const WINDOWS_EXE = 'Harbor.exe';

/** Put `fresh` where `target` is, replacing it only once `fresh` is complete. */
async function swapInto(fresh: string, target: string): Promise<void> {
  const old = `${target}.old-${randomBytes(4).toString('hex')}`;
  const had = await exists(target);
  if (had) await rename(target, old);
  try {
    await rename(fresh, target);
  } catch (err) {
    if (had) await rename(old, target);
    throw err;
  }
  if (had) await rm(old, { recursive: true, force: true });
}

async function unpack(deps: AppDeps, asset: AppAsset, file: string, staging: string, target: string): Promise<void> {
  if (asset.kind === 'appimage') {
    await chmod(file, 0o755);
    await swapInto(file, target);
    return;
  }
  if (asset.kind === 'win-zip') {
    await unpackWindows(deps, file, staging, target);
    return;
  }
  // `ditto` keeps the bundle's symlinks and its signature, and adds no quarantine flag.
  const unpacked = join(staging, 'unpacked');
  const result = await deps.run('ditto', ['-x', '-k', file, unpacked]);
  if (result.code !== 0) {
    throw new AppInstallError(
      `Could not unpack the Harbor app (ditto said: ${result.output.trim() || `exit ${result.code}`}). ` +
        'Check there is free disk space, then run harbor app again.'
    );
  }
  const bundles = (await readdir(unpacked)).filter((name) => name.endsWith('.app'));
  if (bundles.length !== 1 || bundles[0] === undefined) {
    throw new AppInstallError(`The download held ${bundles.length} apps instead of one. Nothing was installed; please report it.`);
  }
  await swapInto(join(unpacked, bundles[0]), target);
}

/**
 * The Windows zip, unpacked with `tar` (bsdtar, built into Windows 10 1803
 * and later, reads zips) and put in place of the installed folder. A running
 * Harbor.exe holds its folder, so the swap fails while it is open: that is
 * said plainly, and the installed app is left as it was.
 */
async function unpackWindows(deps: AppDeps, file: string, staging: string, target: string): Promise<void> {
  const unpacked = join(staging, 'unpacked');
  await mkdir(unpacked, { recursive: true });
  const result = await deps.run('tar', ['-xf', file, '-C', unpacked]);
  if (result.code !== 0) {
    throw new AppInstallError(
      `Could not unpack the Harbor app (tar said: ${result.output.trim() || `exit ${result.code}`}). ` +
        'Check there is free disk space, then run harbor app again.'
    );
  }
  const folder = await windowsAppFolder(unpacked);
  if (folder === null) {
    throw new AppInstallError(`The download held no ${WINDOWS_EXE}. Nothing was installed; please report it.`);
  }
  try {
    await swapInto(folder, target);
  } catch (err) {
    throw runningAppError(err) ?? err;
  }
}

/**
 * The plain words for a swap Windows refused: a running Harbor.exe holds its
 * folder, so renaming it fails with EPERM, EBUSY or EACCES. Null for any
 * other failure, which is passed on as it is.
 */
export function runningAppError(err: unknown): AppInstallError | null {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') return null;
  return new AppInstallError(
    'The Harbor app is open, and Windows does not let a running app be replaced. ' +
      'Quit Harbor (right-click its icon by the clock, then Quit), then run harbor app again.'
  );
}

/** The folder holding Harbor.exe: the zip's top, or its one folder. */
async function windowsAppFolder(unpacked: string): Promise<string | null> {
  if (await exists(join(unpacked, WINDOWS_EXE))) return unpacked;
  const entries = await readdir(unpacked, { withFileTypes: true });
  const dirs = entries.filter((entry) => entry.isDirectory());
  if (dirs.length !== 1 || dirs[0] === undefined) return null;
  const inner = join(unpacked, dirs[0].name);
  return (await exists(join(inner, WINDOWS_EXE))) ? inner : null;
}

/** What the app needs to run this CLI later, from a Dock click with a bare environment. */
export function launchFile(deps: Pick<AppDeps, 'env' | 'cliCommand' | 'version'>): AppLaunchFile {
  const env: Record<string, string> = {};
  for (const name of PASSED_ENV) {
    const value = deps.env[name]?.trim();
    if (value) env[name] = value;
  }
  return { cli: [...deps.cliCommand], version: deps.version, env };
}

/**
 * Download the app for this machine unless this version is already there,
 * then open it.
 */
export async function runApp(deps: AppDeps): Promise<AppResult> {
  const asset = appAsset(deps.platform, deps.arch, deps.version);
  const dir = appDir();
  const target = installedAppPath(dir, asset.kind);
  const installed = await readInstalled(dir);
  const alreadyHere =
    installed?.version === deps.version && installed.asset === asset.name && (await exists(target));
  // An app already installed (a tester's build from HARBOR_APP_RELEASE_URL)
  // opens even where the release has no app yet; only a download is refused.
  if (!alreadyHere) {
    const notYet = appNotYetReleased(deps.platform, deps.env);
    if (notYet) throw notYet;
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, 'launch.json'), `${JSON.stringify(launchFile(deps), null, 2)}\n`, { mode: 0o600 });

  if (alreadyHere) {
    deps.say(`opening the Harbor app ${deps.version}`);
    await deps.launch(target, asset.kind);
    return { path: target, version: deps.version, downloaded: false };
  }

  const base = releaseBase(deps.env, deps.version);
  const staging = join(dir, `.download-${randomBytes(6).toString('hex')}`);
  await mkdir(staging, { recursive: true, mode: 0o700 });
  try {
    const sumsRes = await get(`${base}/${CHECKSUMS_FILE}`, deps.fetchImpl, `the checksums of release ${deps.version}`);
    const sums = parseChecksums(await sumsRes.text());
    const expected = sums.get(asset.name);
    if (expected === undefined) {
      throw new AppInstallError(
        `Release ${deps.version} lists no checksum for ${asset.name}, so Harbor will not install it. ` +
          `The app for ${asset.label} may not be built for this version yet.`
      );
    }
    deps.say(`downloading the Harbor app ${deps.version} for ${asset.label}`);
    const file = join(staging, asset.name);
    await downloadVerified(`${base}/${asset.name}`, file, expected, deps.fetchImpl, `the Harbor app (${asset.name})`);
    deps.say('checksum matches; unpacking');
    await unpack(deps, asset, file, staging, target);
    const record: InstalledFile = { version: deps.version, asset: asset.name, sha256: expected };
    await writeFile(join(dir, 'installed.json'), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  deps.say(`opening the Harbor app ${deps.version}`);
  await deps.launch(target, asset.kind);
  return { path: target, version: deps.version, downloaded: true };
}

/** The Ubuntu 24.04+ switch that stops unprivileged programs making user namespaces. */
export const USERNS_RESTRICTION = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';

/**
 * How an AppImage is started on this Linux.
 *
 * - `APPIMAGE_EXTRACT_AND_RUN=1`: Ubuntu 22.04 and later ship without
 *   libfuse2, which an AppImage needs to mount itself. With this it unpacks
 *   to a temporary folder and runs from there instead.
 * - `--no-sandbox`, only where Ubuntu 24.04's AppArmor rule is on (the file
 *   above reads 1). An AppImage cannot carry Chromium's setuid sandbox
 *   helper, so Electron sandboxes with user namespaces, and that rule forbids
 *   them: the app would quit at start with "The SUID sandbox helper binary
 *   was found, but is not configured correctly". The app loads only Harbor's
 *   own pages from this machine, so it runs without Chromium's sandbox there.
 */
export function linuxLaunch(
  env: NodeJS.ProcessEnv,
  restriction: string | null
): { args: string[]; env: NodeJS.ProcessEnv } {
  return {
    args: restriction?.trim() === '1' ? ['--no-sandbox'] : [],
    env: { ...env, APPIMAGE_EXTRACT_AND_RUN: '1' },
  };
}

function readRestriction(): string | null {
  try {
    return readFileSync(USERNS_RESTRICTION, 'utf8');
  } catch {
    return null;
  }
}

/** The program, its arguments and environment that open the installed app on this machine. */
export function launchCommand(
  path: string,
  kind: AppAsset['kind'],
  env: NodeJS.ProcessEnv,
  restriction: () => string | null = readRestriction
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  if (kind === 'mac-zip') return { command: 'open', args: [path], env };
  if (kind === 'win-zip') return { command: appProgram(path, kind), args: [], env };
  const linux = linuxLaunch(env, restriction());
  return { command: path, args: linux.args, env: linux.env };
}

/** Open the app the way this machine opens apps, detached from the terminal. */
export function systemLaunch(env: NodeJS.ProcessEnv): AppDeps['launch'] {
  return (path, kind) =>
    new Promise((done, fail) => {
      const { command, args, env: runEnv } = launchCommand(path, kind, env);
      const child = spawn(command, args, { env: runEnv, detached: true, stdio: 'ignore' });
      child.once('error', (err) =>
        fail(new AppInstallError(`The Harbor app is installed at ${path} but did not open: ${err.message}.`))
      );
      child.once('spawn', () => {
        child.unref();
        done();
      });
    });
}

/** Run a program to its end and keep what it printed, for `ditto` or `tar`. */
export function systemRunToEnd(env: NodeJS.ProcessEnv): AppDeps['run'] {
  return (command, args) =>
    new Promise((done, fail) => {
      const child = spawn(command, [...args], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
      child.once('error', (err) => fail(new AppInstallError(`Could not run ${command}: ${err.message}.`)));
      child.once('close', (code) => done({ code: code ?? 1, output }));
    });
}

export function renderApp(result: AppResult): string {
  return result.downloaded
    ? `Installed the Harbor app ${result.version} and opened it.`
    : `Opened the Harbor app ${result.version}.`;
}
