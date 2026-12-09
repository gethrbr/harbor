#!/usr/bin/env node
// The native local edition on macOS, Linux and Windows, in Node so it runs the
// same on every CI runner (the bash proof, run-native-proof.sh, needs a POSIX
// shell and Docker):
//
//   1. `harbor local` installs the server package given, in a scratch HOME, on
//      a free port, and starts it;
//   2. the app answers /v1/health/ready, and the knowledge API is there
//      (/v1/knowledge/summary answers 401 with no sign-in, not 404);
//   3. `harbor local stop` stops it: the port is free and no process the
//      launcher started (backend, MCP server, Postgres) is left running.
//
//   node scripts/oss/proof/native-proof.mjs <harborloop-server.tgz>
//   PROOF_KEEP=1 ...   leave the scratch folder afterwards
//
// It never touches the person's own Harbor: HOME, USERPROFILE, HARBOR_HOME,
// APPDATA and LOCALAPPDATA all point into the scratch folder, the port is not
// 4100, and on macOS and Linux shims for launchctl, systemctl and open come
// first on PATH, log, and do nothing (launchd ignores HOME). Run the CLI build
// first: npm run build -w packages/ai && npm run build -w packages/cli.

import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLI = join(ROOT, 'packages', 'cli', 'dist', 'index.js');
const WINDOWS = process.platform === 'win32';

const tgz = process.argv[2] ? resolve(process.argv[2]) : '';
if (!tgz || !existsSync(tgz)) {
  process.stderr.write('usage: node scripts/oss/proof/native-proof.mjs <harborloop-server.tgz>\n');
  process.exit(2);
}
if (!existsSync(CLI)) {
  process.stderr.write(`proof: no CLI build at ${CLI}. Run npm run build -w packages/cli first.\n`);
  process.exit(2);
}

const work = mkdtempSync(join(tmpdir(), 'harbor-native-proof-'));
const home = join(work, 'home');
const state = join(home, '.harbor', 'local');
const shims = join(work, 'bin');
mkdirSync(home, { recursive: true });
mkdirSync(join(work, 'cwd'), { recursive: true });
mkdirSync(shims, { recursive: true });

let passed = 0;
let failed = 0;
const say = (text) => process.stdout.write(`== ${text}\n`);
const pass = (text) => {
  passed += 1;
  process.stdout.write(`PASS ${text}\n`);
};
const fail = (text) => {
  failed += 1;
  process.stdout.write(`FAIL ${text}\n`);
};
const check = (name, ok) => (ok ? pass(name) : fail(name));

// launchd and systemd ignore HOME, and `open` would start a browser: on macOS
// and Linux they are shims that log and do nothing.
if (!WINDOWS) {
  for (const tool of ['launchctl', 'systemctl', 'open', 'xdg-open']) {
    const file = join(shims, tool);
    writeFileSync(file, `#!/bin/sh\necho "${tool} $*" >> "${join(work, 'shim.log')}"\nexit 0\n`);
    chmodSync(file, 0o755);
  }
}

/** A free TCP port on loopback, never 4100. */
function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => (port === 4100 ? freePort().then(done, fail) : done(port)));
    });
  });
}

const port = Number(process.env.PROOF_PORT ?? (await freePort()));
const app = `http://localhost:${port}`;

const pathKey = WINDOWS ? (Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'Path') : 'PATH';
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  HARBOR_HOME: join(home, '.harbor'),
  HARBOR_LOCAL_PORT: String(port),
  APPDATA: join(home, 'AppData', 'Roaming'),
  LOCALAPPDATA: join(home, 'AppData', 'Local'),
  [pathKey]: WINDOWS ? process.env[pathKey] : `${shims}${delimiter}${process.env[pathKey] ?? ''}`,
  NO_COLOR: '1',
};

/** The CLI as the person runs it, in the scratch HOME; output goes to this log. */
function harbor(args, timeoutMs) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: join(work, 'cwd'), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code: code ?? 1, out });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      done({ code: 127, out: String(error) });
    });
  });
}

const status = async (path) => {
  try {
    const response = await fetch(`${app}${path}`, { signal: AbortSignal.timeout(5000) });
    return response.status;
  } catch {
    return 0;
  }
};

const portOpen = (which) =>
  new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port: which });
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('error', () => done(false));
    socket.setTimeout(2000, () => {
      socket.destroy();
      done(false);
    });
  });

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const run = (file, args) =>
  new Promise((done) => execFile(file, args, { maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout) => done(error ? '' : stdout)));

/** Every process on this machine, as pid and parent pid. */
async function processTable() {
  if (WINDOWS) {
    const json = await run('powershell.exe', [
      '-NoProfile',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress',
    ]);
    try {
      return JSON.parse(json).map((row) => ({ pid: row.ProcessId, ppid: row.ParentProcessId }));
    } catch {
      return [];
    }
  }
  const out = await run('ps', ['-A', '-o', 'pid=,ppid=']);
  return out
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, ppid]) => Number.isInteger(pid) && Number.isInteger(ppid))
    .map(([pid, ppid]) => ({ pid, ppid }));
}

/** `root` and every process under it. */
async function processTree(root) {
  const table = await processTable();
  const tree = new Set([root]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const { pid, ppid } of table) {
      if (tree.has(ppid) && !tree.has(pid)) {
        tree.add(pid);
        grew = true;
      }
    }
  }
  return [...tree];
}

const readPid = (file) => {
  try {
    const pid = Number(readFileSync(file, 'utf8').split(/\r?\n/)[0].trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function waitFor(test, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await test()) return true;
    await sleep(1000);
  }
  return test();
}

function logTail() {
  const log = join(state, 'server.log');
  if (!existsSync(log)) return '(no server.log)';
  return readFileSync(log, 'utf8').split(/\r?\n/).slice(-60).join('\n');
}

let started = false;
try {
  say(`${process.platform}/${process.arch}, node ${process.version}, port ${port}, scratch ${work}`);

  say('harbor local, from the server package, in a scratch HOME');
  const local = await harbor(
    ['local', '--server-package', tgz, '--no-codex', '--no-cursor', '--no-copilot', '--no-import-rules', '--no-browser'],
    25 * 60_000
  );
  started = true;
  check('harbor local exits 0', local.code === 0);
  if (local.code !== 0) process.stdout.write(`${local.out}\n--- server.log ---\n${logTail()}\n`);

  check('it answers /v1/health/ready', await waitFor(async () => (await status('/v1/health/ready')) === 200, 120_000));
  // 401, not 404: the route is there and asks for a sign-in.
  const summary = await status('/v1/knowledge/summary');
  check(`the knowledge API is there (/v1/knowledge/summary answered ${summary})`, summary === 401);

  const launcher = readPid(join(state, 'server.pid'));
  check('the launcher wrote server.pid', launcher !== null);
  const postgres = readPid(join(state, 'postgres', 'postmaster.pid'));
  check('Postgres wrote postmaster.pid', postgres !== null);
  const tree = launcher === null ? [] : await processTree(launcher);
  say(`the launcher's processes: ${tree.join(', ')}`);
  check('the launcher started its children', tree.length >= 3);

  say('harbor local stop');
  const stop = await harbor(['local', 'stop'], 2 * 60_000);
  check('harbor local stop exits 0', stop.code === 0);
  if (stop.code !== 0) process.stdout.write(`${stop.out}\n`);

  check('the port is free after stop', await waitFor(async () => !(await portOpen(port)), 30_000));
  const left = await (async () => {
    await waitFor(async () => [...tree, postgres].filter((pid) => pid !== null && alive(pid)).length === 0, 30_000);
    return [...tree, postgres].filter((pid) => pid !== null && alive(pid));
  })();
  check(`no process the launcher started is left running${left.length ? ` (still running: ${left.join(', ')})` : ''}`, left.length === 0);
  check('nothing answers /v1/health/ready after stop', (await status('/v1/health/ready')) === 0);
  started = false;
} catch (error) {
  fail(`the proof itself failed: ${error instanceof Error ? error.stack : String(error)}`);
} finally {
  if (started) await harbor(['local', 'stop'], 2 * 60_000);
  if (failed > 0) process.stdout.write(`--- server.log ---\n${logTail()}\n`);
  if (process.env.PROOF_KEEP === '1') say(`kept ${work}`);
  else {
    // On Windows a folder that a process still uses cannot be deleted (EBUSY).
    // After a stop that is a process Harbor left behind, so it fails the proof
    // with that reason instead of crashing before the summary line.
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : String(error);
      fail(`the scratch folder could not be deleted (${code}): a process still uses ${work}`);
    }
  }
}

say(`${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
