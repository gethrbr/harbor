// `harbor local`: Harbor on this machine, in one command, with no clone or build.
//
//   harbor local         the app, then `init --local` and `open` (index.ts)
//   harbor local keys    optional AI keys, for a few extras
//   harbor local stop    stop the app; the rules stay
//
// Native by default: the `harborloop-server` npm package in ~/.harbor/server,
// with Postgres from npm and data in ~/.harbor/local. Docker (`--docker`, or an
// install in `~/.harbor-local`) runs the published image, the same install as
// `scripts/local/harbor-local.sh`. Secrets and AI keys are written 0600 in a
// 0700 folder (`harbor.env`, `~/.harbor/install-secret`). The keys are typed
// hidden, never printed, and sent only to the app.

import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants as fsConstants, existsSync, openSync, statSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, uptime } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

import { installSecretFile } from '../auth/local-login.js';
import { askYes } from '../console-prompt.js';
import { DEFAULT_LOCAL_SERVER } from '../endpoints.js';
import { displayPath, harborDir } from '../paths.js';

/** The published image of the local edition. Its tag is the CLI's version, so the two move together. */
export const LOCAL_IMAGE_REPO = 'ghcr.io/gethrbr/harbor-local';

const AI_KEYS = [
  { name: 'OPENAI_API_KEY', label: 'OpenAI API key', vendor: 'OpenAI' },
  { name: 'ANTHROPIC_API_KEY', label: 'Anthropic API key', vendor: 'Anthropic' },
] as const;

export const KEYS_HELP =
  'Optional. Harbor works without them: recall, search by meaning and capture run on this machine. ' +
  'A key turns on a few extras: drafts from uploaded documents, and rules read from your corrections. ' +
  'Keys stay on this machine and are sent only to OpenAI or Anthropic.';

/** What the first start says: nothing to pay for, nothing to paste. */
export const NO_KEY_NEEDED =
  'Harbor runs fully on this machine: no account, no AI key, nothing leaves it.';

/** The `harbor.env` line that stops the app's background jobs. */
export const BACKGROUND_JOBS_SWITCH = 'HARBOR_BACKGROUND_JOBS';

/**
 * Tell the person what the app keeps running on this machine, and how to stop it.
 * The app reads `harbor.env` only when it starts, so the way out is a stop and a start:
 * a second `harbor local` leaves a running, current app as it is.
 */
export function backgroundJobsNote(envText: string, envFile: string, command = 'harbor'): string {
  const off = parseEnvFile(envText).get(BACKGROUND_JOBS_SWITCH)?.trim().toLowerCase() === 'off';
  if (off) return `background jobs are off (${BACKGROUND_JOBS_SWITCH}=off in ${envFile}).`;
  return (
    'while it runs, Harbor tidies your knowledge in the background on this machine: ' +
    'nightly and weekly clean-up, hourly labelling of new rules, and a daily recheck of websites you imported. ' +
    `To turn this off, add ${BACKGROUND_JOBS_SWITCH}=off to ${envFile}, then run ${command} local stop and ${command} local.`
  );
}

export class LocalSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalSetupError';
  }
}

export interface RunResult {
  readonly code: number;
  readonly stdout: string;
}

export interface LocalDeps {
  readonly env: NodeJS.ProcessEnv;
  /** Run a program. `show` streams its output to the person (a download's progress). */
  readonly run: (command: string, args: readonly string[], show: boolean) => Promise<RunResult>;
  /** Hidden input, or null when there is no terminal to ask on. */
  readonly askHidden: ((question: string) => Promise<string>) | null;
  /**
   * A `[y/N]` question, true only for a yes. Null or not given when there is
   * no terminal to ask on (no TTY, or CI): nothing that needs a yes is done.
   */
  readonly askYesNo?: ((question: string) => Promise<boolean>) | null;
  readonly fetchImpl: typeof fetch;
  readonly say: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  /** The CLI's version, for the image tag. */
  readonly version: string;
  /** How the person runs this CLI: `harbor`, or `npx harborloop` when nothing is installed. */
  readonly command: string;
  /** Start a program in the background, its output appended to `logFile`. Returns its pid. */
  readonly startDetached: (command: string, args: readonly string[], logFile: string) => number;
  /** `process.kill`: false when there is no such process. Signal 0 only asks whether it is alive. */
  readonly signal: (pid: number, signal: NodeJS.Signals | 0) => boolean;
  /** The Node running this CLI; the native app runs on the same one. */
  readonly nodePath: string;
  readonly nodeVersion: string;
  /** That Node's `process.arch`, when known. */
  readonly nodeArch?: string;
  /**
   * Running as root (uid 0), or on Windows in an elevated (Administrator)
   * shell. The app's Postgres refuses both, so the native app cannot start.
   */
  readonly isRoot?: boolean;
  /** This machine's platform; `process.platform` when not given (tests pass it). */
  readonly platform?: NodeJS.Platform;
  /** Whether a file exists; `fs.existsSync` when not given (tests pass it). */
  readonly fileExists?: (file: string) => boolean;
}

function platformOf(deps: LocalDeps): NodeJS.Platform {
  return deps.platform ?? process.platform;
}

/** What one `harbor local` was asked for on its command line. */
export interface LocalOptions {
  /** `--server-package <tarball or spec>`: install the app from it, instead of the published one. */
  readonly serverPackage?: string | null;
}

/** The oldest Node the native app runs on: the backend `require`s an ES module (@harbor/ai). */
export const SERVER_MIN_NODE = '22.12.0';

/** The npm package the native app comes from. Its version is the CLI's, so the two move together. */
export const SERVER_PACKAGE = 'harborloop-server';

/**
 * The app's port: 4100 for everyone. `HARBOR_LOCAL_PORT` exists so a second
 * install (a proof, a developer's test) can run beside the person's own.
 */
export function localPort(env: NodeJS.ProcessEnv): number {
  const raw = env['HARBOR_LOCAL_PORT']?.trim();
  if (!raw) return 4100;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new LocalSetupError(`HARBOR_LOCAL_PORT must be a port from 1024 to 65535, not "${raw}".`);
  }
  return port;
}

/** Where the app answers: `DEFAULT_LOCAL_SERVER`, unless the port was moved. */
export function localServerUrl(env: NodeJS.ProcessEnv): string {
  const port = localPort(env);
  return port === 4100 ? DEFAULT_LOCAL_SERVER : `http://localhost:${port}`;
}

/** True when `version` (x.y.z) is `min` or newer. */
export function nodeAtLeast(version: string, min: string): boolean {
  const parts = (text: string): number[] => text.replace(/^v/, '').split('.').map((part) => Number.parseInt(part, 10) || 0);
  const have = parts(version);
  const need = parts(min);
  for (let index = 0; index < 3; index += 1) {
    if ((have[index] ?? 0) !== (need[index] ?? 0)) return (have[index] ?? 0) > (need[index] ?? 0);
  }
  return true;
}

export function localHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env['HARBOR_LOCAL_HOME']?.trim();
  return raw ? resolve(raw) : join(homedir(), '.harbor-local');
}

/** The compose project, so its volumes are `<project>_harbor-db`. Only tests change it. */
export function localProject(env: NodeJS.ProcessEnv): string {
  return env['HARBOR_LOCAL_PROJECT']?.trim() || 'harbor-local';
}

export function localImage(env: NodeJS.ProcessEnv, version: string): string {
  return env['HARBOR_LOCAL_IMAGE']?.trim() || `${LOCAL_IMAGE_REPO}:${version}`;
}

/**
 * `docker/local/compose.yml` with the image downloaded instead of built. Kept
 * beside it in spirit: `local.test.ts` fails when the two disagree on a port,
 * a volume or the database.
 */
export const LOCAL_COMPOSE_YML = `# Harbor local edition. Written by \`harbor local\`; it holds no secrets.
# Only this machine reaches it: the app is published on 127.0.0.1 alone, and
# Postgres is published nowhere.
name: harbor-local

services:
  harbor:
    image: \${HARBOR_LOCAL_IMAGE:?run harbor local}
    env_file: \${HARBOR_LOCAL_ENV_FILE:?run harbor local}
    ports:
      - "127.0.0.1:4100:4100"
    volumes:
      - harbor-data:/data
    depends_on:
      postgres:
        condition: service_healthy
    restart: unless-stopped

  postgres:
    image: postgres:17
    environment:
      POSTGRES_PASSWORD: \${HARBOR_DB_PASSWORD:?run harbor local}
      POSTGRES_USER: harbor
      POSTGRES_DB: harbor
    volumes:
      - harbor-db:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U harbor -d harbor"]
      interval: 5s
      timeout: 5s
      retries: 20
    restart: unless-stopped

volumes:
  harbor-data:
  harbor-db:
`;

/** Parse `NAME=value` lines; comments and blanks skipped, never evaluated. */
export function parseEnvFile(text: string): Map<string, string> {
  const values = new Map<string, string>();
  // `\r?\n`: a file saved on Windows (Notepad) must not leave a `\r` on every secret.
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (match?.[1] !== undefined) values.set(match[1], match[2] ?? '');
  }
  return values;
}

/** The env file with `name` set to `value`, every other line as it was. */
export function setEnvValue(text: string, name: string, value: string): string {
  const lines = text.split('\n');
  const index = lines.findIndex((line) => line.startsWith(`${name}=`));
  if (index >= 0) lines[index] = `${name}=${value}`;
  else lines.splice(lines[lines.length - 1] === '' ? lines.length - 1 : lines.length, 0, `${name}=${value}`);
  return lines.join('\n');
}

/**
 * A new install's env file: the same names `harbor-local.sh` writes. Hex only
 * where it goes into a URL. The native app has no DATABASE_URL here: its
 * launcher picks Postgres's port on each start and makes the URL itself.
 */
export function newEnvFile(keys: Readonly<Record<string, string>>, mode: 'docker' | 'native' = 'docker'): string {
  const dbPassword = randomBytes(24).toString('hex');
  return [
    '# Harbor local edition. Written by harbor local. Keep it private.',
    `HARBOR_DB_PASSWORD=${dbPassword}`,
    ...(mode === 'docker' ? [`DATABASE_URL=postgresql://harbor:${dbPassword}@postgres:5432/harbor`] : []),
    `HARBOR_INSTALL_SECRET=${randomBytes(32).toString('hex')}`,
    `JWT_SECRET=${randomBytes(32).toString('hex')}`,
    `CSRF_SECRET=${randomBytes(32).toString('hex')}`,
    `MCP_SECRET=${randomBytes(32).toString('hex')}`,
    `ENCRYPTION_KEY=${randomBytes(32).toString('hex')}`,
    `ENCRYPTION_SALT=${randomBytes(32).toString('base64')}`,
    ...AI_KEYS.map((key) => `${key.name}=${keys[key.name] ?? ''}`),
    '',
  ].join('\n');
}

async function writePrivate(file: string, text: string): Promise<void> {
  const tmp = `${file}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function paths(env: NodeJS.ProcessEnv): { home: string; envFile: string; composeFile: string } {
  const home = localHome(env);
  return { home, envFile: join(home, 'harbor.env'), composeFile: join(home, 'compose.yml') };
}

async function needDocker(deps: LocalDeps): Promise<void> {
  const installed = await deps.run('docker', ['--version'], false).catch(() => ({ code: 127, stdout: '' }));
  if (installed.code !== 0) {
    throw new LocalSetupError(
      'Harbor runs in Docker, and Docker is not installed. Install Docker Desktop (docker.com/products/docker-desktop), start it, then run this again.'
    );
  }
  if ((await deps.run('docker', ['info'], false)).code !== 0) {
    throw new LocalSetupError('Docker is installed but not running. Start Docker Desktop, then run this again.');
  }
  if ((await deps.run('docker', ['compose', 'version'], false)).code !== 0) {
    throw new LocalSetupError("This Docker has no 'docker compose'. Update Docker Desktop, then run this again.");
  }
}

function composeArgs(deps: LocalDeps, rest: readonly string[]): string[] {
  const { envFile, composeFile } = paths(deps.env);
  return ['compose', '-p', localProject(deps.env), '--env-file', envFile, '-f', composeFile, ...rest];
}

/** `docker compose`, with the image and env file it reads passed through the environment. */
async function compose(deps: LocalDeps, rest: readonly string[], show: boolean): Promise<RunResult> {
  return deps.run('docker', composeArgs(deps, rest), show);
}

async function appAnswers(deps: LocalDeps, url: string = DEFAULT_LOCAL_SERVER): Promise<boolean> {
  try {
    const response = await deps.fetchImpl(`${url}/v1/health/ready`, {
      signal: AbortSignal.timeout(3000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/** Wait for the app to answer. `stopped` ends the wait early: the process it waits on is gone. */
async function waitReady(
  deps: LocalDeps,
  url: string,
  whereToLook: string,
  stopped: () => boolean = () => false
): Promise<void> {
  deps.say(`waiting for Harbor to answer at ${url}`);
  for (let attempt = 0; attempt < 90; attempt += 1) {
    if (await appAnswers(deps, url)) {
      deps.say(`Harbor is running at ${url}`);
      return;
    }
    if (stopped()) throw new LocalSetupError(`Harbor stopped while starting. ${whereToLook}`);
    await deps.sleep(2000);
  }
  throw new LocalSetupError(`Harbor did not answer in 3 minutes. ${whereToLook}`);
}

async function askKeys(deps: LocalDeps, current: ReadonlyMap<string, string>): Promise<Record<string, string>> {
  const given: Record<string, string> = {};
  if (deps.askHidden === null) return given;
  for (const key of AI_KEYS) {
    const has = (current.get(key.name) ?? '') !== '';
    const value = (await deps.askHidden(`${key.label}${has ? ', set already (Enter keeps it)' : ''} (paste, hidden; Enter to skip): `)).trim();
    if (value !== '') given[key.name] = value;
  }
  return given;
}

/** Keys already in the environment (`OPENAI_API_KEY=... npx harborloop local`). */
function keysFromEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const key of AI_KEYS) {
    const value = env[key.name]?.trim();
    if (value) keys[key.name] = value;
  }
  return keys;
}

/**
 * Which of the keys found in the environment the first start saves. A key in the
 * shell was set for other tools, so none is saved without a yes: on a terminal
 * each is asked about (Enter is no); with no terminal (no TTY, CI) none is
 * saved, and one line says how to add it.
 */
async function keysToSave(
  deps: LocalDeps,
  found: Readonly<Record<string, string>>,
  envFile: string
): Promise<Record<string, string>> {
  const present = AI_KEYS.filter((key) => (found[key.name] ?? '') !== '');
  if (present.length === 0) return {};
  const ask = deps.askYesNo ?? null;
  if (ask === null) {
    const names = present.map((key) => key.name).join(' and ');
    deps.say(
      `found ${names} in your environment and did not save it (no terminal to ask on). ` +
        `To use it, run ${deps.command} local keys in a terminal, or add it to ${displayPath(envFile)}, ` +
        `then run ${deps.command} local stop and ${deps.command} local.`
    );
    return {};
  }
  const saved: Record<string, string> = {};
  for (const key of present) {
    const yes = await ask(
      `found ${key.name} in your environment. Save it for Harbor? Text from uploaded documents and your corrections would then go to ${key.vendor} to draft rules.`
    );
    if (yes) saved[key.name] = found[key.name] ?? '';
  }
  return saved;
}

/** A `[y/N]` question on this terminal, or null with no terminal (no TTY, or CI). */
export function terminalAskYesNo(env: NodeJS.ProcessEnv): ((question: string) => Promise<boolean>) | null {
  const ci = (env['CI'] ?? '').trim().toLowerCase();
  if (process.stdin.isTTY !== true || (ci !== '' && ci !== 'false' && ci !== '0')) return null;
  return (question) => askYes(question);
}

/**
 * The first start's word on AI keys. A key the person agreed to save means text
 * now goes to its maker, so they are told which one and how to stop that:
 * "nothing leaves it" would not be true.
 */
function sayFirstStartKeys(deps: LocalDeps, keys: Readonly<Record<string, string>>, envFile: string): void {
  const taken = AI_KEYS.filter((key) => (keys[key.name] ?? '') !== '');
  if (taken.length === 0) {
    deps.say(NO_KEY_NEEDED);
    deps.say(`an AI key turns on a few extras; add one any time with: ${deps.command} local keys`);
    return;
  }
  const names = taken.map((key) => key.name).join(' and ');
  const vendors = taken.map((key) => key.vendor).join(' and ');
  deps.say(
    `found ${names} in your environment and saved it in ${displayPath(envFile)}. ` +
      `Harbor will send text from uploaded documents and your corrections to ${vendors} to draft rules. ` +
      `To stop that, empty the value in that file, then run ${deps.command} local stop and ${deps.command} local.`
  );
}

/** Docker or native, for this machine: an install made with Docker stays on Docker. */
export async function localMode(env: NodeJS.ProcessEnv): Promise<'docker' | 'native'> {
  if (env['HARBOR_LOCAL_DOCKER'] === '1') return 'docker';
  return (await readText(paths(env).envFile)) === null ? 'native' : 'docker';
}

/**
 * Whether an app was ever set up on this machine: a Docker install's env file or
 * the native app's package. `harbor open` starts only an app that exists; making
 * one is `harbor local`'s job.
 */
export async function localAppInstalled(env: NodeJS.ProcessEnv): Promise<boolean> {
  if ((await localMode(env)) === 'docker') return (await readText(paths(env).envFile)) !== null;
  return (await installedVersion(nativePaths().pkg)) !== null;
}

interface NativePaths {
  /** The person's: secrets, database, uploads, log, pid. */
  readonly state: string;
  readonly envFile: string;
  readonly logFile: string;
  readonly pidFile: string;
  /** The npm prefix the app is installed into; replaced on every update. */
  readonly server: string;
  readonly pkg: string;
  readonly launcher: string;
  /**
   * How this app was last started (`{ command, args, logFile }`), for the agents'
   * hooks to start it again after a reboot (`hooks/_local-start.mjs`). `stop`
   * removes it: an app the person stopped stays stopped.
   */
  readonly startFile: string;
}

export function nativePaths(): NativePaths {
  const state = join(harborDir(), 'local');
  const server = join(harborDir(), 'server');
  const pkg = join(server, 'node_modules', SERVER_PACKAGE);
  return {
    state,
    envFile: join(state, 'harbor.env'),
    logFile: join(state, 'server.log'),
    pidFile: join(state, 'server.pid'),
    server,
    pkg,
    launcher: join(pkg, 'launcher.mjs'),
    startFile: join(state, 'start.json'),
  };
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * The running app's pid, or null. A pid file older than this boot is stale
 * whatever its number says: after a restart the number may be another
 * program's, and `stop` must never signal that.
 */
async function runningPid(deps: LocalDeps, pidFile: string): Promise<number | null> {
  const text = await readText(pidFile);
  if (text === null) return null;
  const pid = Number(text.trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const written = (await stat(pidFile)).mtimeMs;
  if (written < Date.now() - uptime() * 1000) return null;
  return deps.signal(pid, 0) ? pid : null;
}

/** Polls `pid` every half second, up to `tries` times. True once it is gone. */
async function waitGone(deps: LocalDeps, pid: number, tries: number): Promise<boolean> {
  for (let waited = 0; waited < tries; waited += 1) {
    if (!deps.signal(pid, 0)) return true;
    await deps.sleep(500);
  }
  return !deps.signal(pid, 0);
}

/**
 * The file the launcher watches for: once it appears, the launcher stops its
 * children (the backend, the MCP server, Postgres) and exits. On Windows a
 * signal cannot do this: Node turns SIGTERM into an outright kill, so the
 * launcher's own handlers never run and its children are left holding the port.
 */
export function stopRequestFile(stateDir: string): string {
  return join(stateDir, 'server.stop');
}

async function stopPid(deps: LocalDeps, pid: number): Promise<void> {
  if (platformOf(deps) === 'win32') {
    await stopOnWindows(deps, pid);
    return;
  }
  deps.signal(pid, 'SIGTERM');
  if (await waitGone(deps, pid, 60)) return;
  throw new LocalSetupError(`Harbor (pid ${pid}) did not stop in 30 seconds. Stop that process, then run this again.`);
}

/**
 * Ask the launcher to stop through its stop file, and give it 20 seconds. A
 * launcher that does not answer (one from before the stop file, or one that
 * hangs) is ended with its whole process tree: `taskkill /T /F`.
 */
async function stopOnWindows(deps: LocalDeps, pid: number): Promise<void> {
  const request = stopRequestFile(nativePaths().state);
  await writePrivate(request, `${pid}\n`);
  try {
    if (await waitGone(deps, pid, 40)) return;
    const killed = await deps.run('taskkill', ['/PID', String(pid), '/T', '/F'], false);
    if (killed.code === 0 && (await waitGone(deps, pid, 20))) return;
    throw new LocalSetupError(
      `Harbor (pid ${pid}) did not stop, and taskkill could not end it (exit ${killed.code}). ` +
        `End it in Task Manager (the node.exe processes under it, and postgres.exe), then run this again.`
    );
  } finally {
    await rm(request, { force: true });
  }
}

async function installedVersion(pkg: string): Promise<string | null> {
  const text = await readText(join(pkg, 'package.json'));
  if (text === null) return null;
  const version = (JSON.parse(text) as { version?: unknown }).version;
  return typeof version === 'string' ? version : null;
}

/**
 * npm, run by this Node where it can be found beside it (always on Windows,
 * where `npm` is a .cmd that cannot be spawned without a shell), else from PATH.
 */
export function npmCommand(deps: LocalDeps): { command: string; prefix: string[] } {
  if (platformOf(deps) === 'win32') {
    const cli = join(deps.nodePath, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js');
    // Some Node managers keep npm elsewhere; then `npm.cmd`, which `run`
    // starts through cmd.exe (a .cmd cannot be spawned without a shell).
    if ((deps.fileExists ?? existsSync)(cli)) return { command: deps.nodePath, prefix: [cli] };
    return { command: 'npm.cmd', prefix: [] };
  }
  return { command: 'npm', prefix: [] };
}

/** Logs past 10 MB start over; the last one is kept beside it. */
/** The Node that runs the app: its absolute path and version. */
export interface NodeRuntime {
  readonly path: string;
  readonly version: string;
  /** `process.arch` of that Node, when it said. */
  readonly arch?: string;
}

/**
 * The `node` on PATH, asked for its own path and version. The npm-installed
 * `harbor` is a compiled binary, so `process.execPath` is `harbor` itself, and
 * handing it the app's launcher runs `harbor launcher.mjs`, an unknown command.
 * Null when there is no Node to ask.
 *
 * Only absolute PATH entries are searched, and the file found is run by its
 * absolute path: a relative entry such as `.` would run a `node` planted in
 * whatever repo `harbor local` is started from.
 */
export function pathNode(env: NodeJS.ProcessEnv): NodeRuntime | null {
  const name = process.platform === 'win32' ? 'node.exe' : 'node';
  const found = (env.PATH ?? env.Path ?? '')
    .split(delimiter)
    .filter((dir) => dir !== '' && isAbsolute(dir))
    .map((dir) => join(dir, name))
    .find((file) => {
      try {
        accessSync(file, fsConstants.X_OK);
        return statSync(file).isFile();
      } catch {
        return false;
      }
    });
  if (found === undefined) return null;
  try {
    const out = execFileSync(found, ['-p', 'process.execPath + "\\n" + process.versions.node + "\\n" + process.arch'], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    });
    const [path, version, arch] = out.trim().split(/\r?\n/);
    if (!path || !version) return null;
    return arch ? { path, version, arch } : { path, version };
  } catch {
    return null;
  }
}

async function rotateLog(logFile: string): Promise<void> {
  try {
    if ((await stat(logFile)).size > 10 * 1024 * 1024) await rename(logFile, `${logFile}.1`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

async function runNativeUp(deps: LocalDeps, options: LocalOptions): Promise<void> {
  if (deps.isRoot === true) {
    throw new LocalSetupError(
      platformOf(deps) === 'win32'
        ? "Harbor's database (Postgres) does not run as an administrator, and this terminal was opened with \"Run as administrator\", so the app cannot start. Open a normal terminal (not as administrator) and run harbor local again, or run harbor local --docker to run the app in Docker instead."
        : "Harbor's database (Postgres) does not run as the root user, so the app cannot start. Run harbor local as your normal user, or run harbor local --docker to run the app in Docker instead."
    );
  }
  if (deps.nodePath === '') {
    throw new LocalSetupError(
      `Harbor's app runs on Node ${SERVER_MIN_NODE} or newer, and no \`node\` was found on your PATH. Install the current Node (nodejs.org) and run this again, or run harbor local --docker to run the app in Docker instead.`
    );
  }
  // Postgres comes from npm (embedded-postgres), which has no Windows Arm
  // build; on Windows on Arm the x64 Node, which Windows runs on Arm, installs
  // the x64 one.
  if (platformOf(deps) === 'win32' && deps.nodeArch === 'arm64') {
    throw new LocalSetupError(
      "Harbor's database (Postgres) has no build for Windows on Arm, and this Node is the Arm build. Install the x64 Node for Windows (nodejs.org, \"Windows Installer (.msi) x64\"; Windows runs it on Arm), then run harbor local again."
    );
  }
  if (!nodeAtLeast(deps.nodeVersion, SERVER_MIN_NODE)) {
    throw new LocalSetupError(
      `Harbor needs Node ${SERVER_MIN_NODE} or newer, and this is Node ${deps.nodeVersion}. Install the current Node (nodejs.org) and run this again, or run harbor local --docker to run the app in Docker instead.`
    );
  }
  const where = nativePaths();
  const url = localServerUrl(deps.env);
  const port = localPort(deps.env);
  await mkdir(where.state, { recursive: true, mode: 0o700 });
  await chmod(where.state, 0o700);

  let envText = await readText(where.envFile);
  if (envText === null) {
    if (await exists(join(where.state, 'postgres'))) {
      throw new LocalSetupError(
        `Harbor's database is still here (${displayPath(join(where.state, 'postgres'))}), but its secrets file ${displayPath(where.envFile)} is missing, so its password is lost. Put that file back from a backup and run this again.`
      );
    }
    deps.say(`first start: making this install's secrets in ${displayPath(where.envFile)}`);
    const keys = await keysToSave(deps, keysFromEnv(deps.env), where.envFile);
    sayFirstStartKeys(deps, keys, where.envFile);
    envText = newEnvFile(keys, 'native');
    await writePrivate(where.envFile, envText);
  } else {
    await chmod(where.envFile, 0o600);
  }
  const secret = parseEnvFile(envText).get('HARBOR_INSTALL_SECRET') ?? '';
  if (secret === '') {
    throw new LocalSetupError(
      `${displayPath(where.envFile)} has no HARBOR_INSTALL_SECRET. Move that file aside and run this again to make a new one.`
    );
  }
  await mkdir(harborDir(), { recursive: true, mode: 0o700 });
  await writePrivate(installSecretFile(), `${secret}\n`);

  const given = options.serverPackage ?? null;
  // A package file that is not there must not cost the person their running app: check it before the stop.
  if (given !== null && /\.tgz$|^[./~]/.test(given) && !(await exists(given))) {
    throw new LocalSetupError(
      `${displayPath(given)} is not there, so Harbor did not stop or change the app. Check the path to the server package and run this again.`
    );
  }
  const installed = await installedVersion(where.pkg);
  const prepared = (await readText(join(where.pkg, '.prepared')))?.trim() ?? null;
  const install = given !== null || installed !== deps.version;
  const running = await runningPid(deps, where.pidFile);
  const args = [where.launcher, 'run', where.state, String(port)];
  const saveStart = (): Promise<void> =>
    writePrivate(where.startFile, `${JSON.stringify({ command: deps.nodePath, args, logFile: where.logFile })}\n`);
  if (running !== null && !install && prepared === installed) {
    await saveStart();
    await waitReady(deps, url, `See what it said in ${displayPath(where.logFile)}`, () => !deps.signal(running, 0));
    deps.say(backgroundJobsNote(envText, displayPath(where.envFile), deps.command));
    return;
  }
  if (running !== null) {
    deps.say('stopping Harbor to update it');
    await stopPid(deps, running);
  }
  if (await appAnswers(deps, url)) {
    throw new LocalSetupError(
      `Another app already answers at ${url}. If it is Harbor in Docker, stop it with: docker compose -p ${localProject(deps.env)} down. Then run this again.`
    );
  }

  if (install) {
    const spec = given ?? `${SERVER_PACKAGE}@${deps.version}`;
    await mkdir(where.server, { recursive: true, mode: 0o700 });
    deps.say(`installing the Harbor app (${spec}; the first install downloads a few hundred MB and takes a minute or two)`);
    const npm = npmCommand(deps);
    // The app depends on xlsx from its maker's CDN, a tarball URL. npm 12 refuses
    // a URL dependency unless `allow-remote` says otherwise; npm 11 ignores the flag.
    const done = await deps.run(
      npm.command,
      [
        ...npm.prefix,
        'install',
        '--prefix',
        where.server,
        '--omit=dev',
        '--no-audit',
        '--no-fund',
        '--no-update-notifier',
        '--loglevel=error',
        '--allow-remote=all',
        spec,
      ],
      true
    );
    if (done.code !== 0) throw new LocalSetupError(`npm could not install the Harbor app (exit ${done.code}). Its message is above.`);
    const now = await installedVersion(where.pkg);
    if (now === null) throw new LocalSetupError(`npm finished, but ${displayPath(where.pkg)} has no package.json.`);
    if (now !== deps.version) deps.say(`note: the app is ${now} and this CLI is ${deps.version}`);
  }
  if (install || prepared !== (await installedVersion(where.pkg))) {
    const ready = await deps.run(deps.nodePath, [where.launcher, 'prepare'], true);
    if (ready.code !== 0) throw new LocalSetupError(`The Harbor app could not be prepared for this machine (exit ${ready.code}). Its message is above.`);
  }

  await rotateLog(where.logFile);
  deps.say('starting Harbor');
  await saveStart();
  const pid = deps.startDetached(deps.nodePath, args, where.logFile);
  await waitReady(deps, url, `See what it said in ${displayPath(where.logFile)}`, () => !deps.signal(pid, 0));
  deps.say(backgroundJobsNote(envText, displayPath(where.envFile), deps.command));
}

/**
 * Start the app on this machine, making the install the first time. Returns
 * when it answers. `index.ts` then runs `init --local` and `open`.
 */
export async function runLocalUp(deps: LocalDeps, options: LocalOptions = {}): Promise<void> {
  if ((await localMode(deps.env)) === 'native') return runNativeUp(deps, options);
  if (options.serverPackage) throw new LocalSetupError('--server-package is for the native app; this machine runs Harbor in Docker.');
  // The image's allowed web origin names port 4100 (docker/local/compose.yml), so a moved port
  // would leave the CLI asking a port the app is not on. Say so before anything starts.
  if (localPort(deps.env) !== 4100) {
    throw new LocalSetupError(
      'HARBOR_LOCAL_PORT moves the app only when it runs without Docker; in Docker it stays on port 4100. Unset HARBOR_LOCAL_PORT and run this again.'
    );
  }
  await needDocker(deps);
  const { home, envFile, composeFile } = paths(deps.env);
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(home, 0o700);

  let envText = await readText(envFile);
  if (envText === null) {
    const volume = `${localProject(deps.env)}_harbor-db`;
    if ((await deps.run('docker', ['volume', 'inspect', volume], false)).code === 0) {
      // New secrets would not open the old database: its password is in the
      // file that is gone. Never make new ones over it.
      throw new LocalSetupError(
        `Harbor's database is still here (Docker volume ${volume}), but its secrets file ${displayPath(envFile)} is missing, so its password is lost. Put that file back (from a backup, or set HARBOR_LOCAL_HOME to where it is) and run this again.`
      );
    }
    deps.say(`first start: making this install's secrets in ${displayPath(envFile)}`);
    const keys = await keysToSave(deps, keysFromEnv(deps.env), envFile);
    sayFirstStartKeys(deps, keys, envFile);
    envText = newEnvFile(keys);
    await writePrivate(envFile, envText);
  } else {
    await chmod(envFile, 0o600);
  }

  await writePrivate(composeFile, LOCAL_COMPOSE_YML);
  const secret = parseEnvFile(envText).get('HARBOR_INSTALL_SECRET') ?? '';
  if (secret === '') {
    throw new LocalSetupError(
      `${displayPath(envFile)} has no HARBOR_INSTALL_SECRET. Move that file aside and run this again to make a new one.`
    );
  }
  await mkdir(harborDir(), { recursive: true, mode: 0o700 });
  await writePrivate(installSecretFile(), `${secret}\n`);

  const image = localImage(deps.env, deps.version);
  deps.say(`starting Harbor (${image}; the first download is about 700 MB)`);
  // `--force-recreate` is not needed: compose recreates the container when the
  // image or the env file changed, and leaves a running one alone otherwise.
  const up = await compose(deps, ['up', '-d', '--quiet-pull'], true);
  if (up.code !== 0) {
    throw new LocalSetupError(`Docker could not start Harbor (docker compose exited ${up.code}). Its message is above.`);
  }
  await waitReady(deps, DEFAULT_LOCAL_SERVER, `See what it said with: docker compose -p ${localProject(deps.env)} logs harbor`);
  deps.say(backgroundJobsNote(envText, displayPath(envFile), deps.command));
}

/** `harbor local keys`: ask for both keys (Enter keeps one) and restart the app on them. */
export async function runLocalKeys(deps: LocalDeps): Promise<boolean> {
  const native = (await localMode(deps.env)) === 'native';
  const envFile = native ? nativePaths().envFile : paths(deps.env).envFile;
  let envText = await readText(envFile);
  if (envText === null) throw new LocalSetupError(`Harbor is not set up on this machine yet. Run: ${deps.command} local`);
  if (deps.askHidden === null) {
    throw new LocalSetupError(`This needs a terminal to ask on. Run it in a terminal window: ${deps.command} local keys`);
  }
  deps.say(KEYS_HELP);
  const keys = await askKeys(deps, parseEnvFile(envText));
  if (Object.keys(keys).length === 0) {
    deps.say('no key changed.');
    return false;
  }
  for (const [name, value] of Object.entries(keys)) envText = setEnvValue(envText, name, value);
  await writePrivate(envFile, envText);
  deps.say(`saved in ${displayPath(envFile)}`);
  // The native app reads its keys when it starts: stop it, and `runLocalUp` starts it on them.
  if (native) {
    const pid = await runningPid(deps, nativePaths().pidFile);
    if (pid !== null) await stopPid(deps, pid);
  }
  return true;
}

/** `harbor local stop`. The database, and so the rules, stay. */
export async function runLocalStop(deps: LocalDeps): Promise<void> {
  if ((await localMode(deps.env)) === 'native') {
    const where = nativePaths();
    if ((await readText(where.envFile)) === null) throw new LocalSetupError('Harbor is not set up on this machine.');
    // Stopped on purpose: the hooks must not start it again (`startFile`).
    await rm(where.startFile, { force: true });
    const pid = await runningPid(deps, where.pidFile);
    if (pid === null) {
      deps.say('Harbor is not running.');
      return;
    }
    await stopPid(deps, pid);
    deps.say(`stopped. Your rules are kept; ${deps.command} local starts it again.`);
    return;
  }
  const { envFile } = paths(deps.env);
  if ((await readText(envFile)) === null) throw new LocalSetupError('Harbor is not set up on this machine.');
  await needDocker(deps);
  const down = await compose(deps, ['down'], true);
  if (down.code !== 0) throw new LocalSetupError(`docker compose down exited ${down.code}. Its message is above.`);
  deps.say(`stopped. Your rules are kept; ${deps.command} local starts it again.`);
}

/** The image and env file reach compose through its environment, never its argv. */
export function composeEnv(env: NodeJS.ProcessEnv, version: string): NodeJS.ProcessEnv {
  return {
    ...env,
    HARBOR_LOCAL_IMAGE: localImage(env, version),
    HARBOR_LOCAL_ENV_FILE: paths(env).envFile,
  };
}

/** Run a program, streaming or capturing its output. Never throws for a non-zero exit. */
export function systemRun(env: NodeJS.ProcessEnv): LocalDeps['run'] {
  return (command, args, show) =>
    new Promise((resolveRun, rejectRun) => {
      // A Windows `.cmd` (npm.cmd) runs only through cmd.exe, which splits on
      // spaces: each argument is quoted. Our own args only (a package path or
      // spec), never text from elsewhere.
      const shell = process.platform === 'win32' && /\.cmd$/i.test(command);
      const argv = shell ? args.map((arg) => `"${arg.replace(/"/g, '')}"`) : [...args];
      const child = spawn(command, argv, {
        env,
        stdio: show ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'ignore'],
        shell,
        windowsHide: true,
      });
      let stdout = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.on('error', rejectRun);
      child.on('close', (code) => resolveRun({ code: code ?? 1, stdout }));
    });
}

/** Start the native app detached from this terminal, so it outlives the command that started it. */
export function systemStartDetached(env: NodeJS.ProcessEnv): LocalDeps['startDetached'] {
  return (command, args, logFile) => {
    const fd = openSync(logFile, 'a', 0o600);
    try {
      const child = spawn(command, [...args], { env, detached: true, stdio: ['ignore', fd, fd], windowsHide: true });
      child.unref();
      if (child.pid === undefined) throw new LocalSetupError(`Harbor could not be started (${command}).`);
      return child.pid;
    } finally {
      closeSync(fd);
    }
  };
}

/**
 * Whether this Windows shell is elevated ("Run as administrator"). `net
 * session` lists sessions only for an administrator and fails for everyone
 * else, so its exit code says which. False when it cannot be asked.
 */
export function windowsElevated(
  runQuiet: (command: string, args: readonly string[]) => void = (command, args) => {
    execFileSync(command, [...args], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
  }
): boolean {
  try {
    runQuiet('net', ['session']);
    return true;
  } catch {
    return false;
  }
}

export function systemSignal(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Read a line without echoing it, from this process's terminal. Each typed or
 * pasted character is consumed raw; Enter ends it, Ctrl-C quits.
 */
export function terminalAskHidden(): ((question: string) => Promise<string>) | null {
  const input = process.stdin;
  if (input.isTTY !== true || typeof input.setRawMode !== 'function') return null;
  return (question) =>
    new Promise((resolveAsk) => {
      process.stderr.write(question);
      let value = '';
      const finish = (): void => {
        input.setRawMode(false);
        input.pause();
        input.off('data', onData);
        process.stderr.write('\n');
        resolveAsk(value);
      };
      const onData = (chunk: Buffer): void => {
        for (const char of chunk.toString('utf8')) {
          if (char === '\r' || char === '\n') return finish();
          if (char === '\u0003') {
            input.setRawMode(false);
            process.stderr.write('\n');
            process.exit(130);
          }
          if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
          else if (char >= ' ') value += char;
        }
      };
      input.setRawMode(true);
      input.resume();
      input.on('data', onData);
    });
}
