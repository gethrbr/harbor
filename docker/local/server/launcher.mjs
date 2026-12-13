#!/usr/bin/env node
// The native local edition's start:
// what docker/local/entrypoint.sh does in the image, on the person's own
// machine, with Postgres carried by npm (`embedded-postgres`) instead of a
// second container. `harbor local` (packages/cli/src/commands/local.ts)
// installs this package and runs it; nobody is meant to type these.
//
//   launcher.mjs prepare                      once per install: the Prisma client for this machine
//   launcher.mjs run <state-dir> <port>       start everything; stays in the foreground
//
// <state-dir> holds what is the person's: harbor.env (the secrets, written by
// the CLI), postgres/ (the database), objects/ (uploads) and server.pid. The
// package folder holds only code and is replaced on every update.
//
// Nothing listens beyond this machine: Postgres, the MCP server and the
// backend all bind 127.0.0.1.
//
// If the MCP server or the backend stops, everything stops: one half running
// alone would answer and do nothing. `harbor local` starts it again.

import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const VERSION = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8')).version;
const PREPARED = join(PACKAGE, '.prepared');

const log = (line) => process.stdout.write(`harbor: ${line}\n`);

class LaunchError extends Error {}

/** Run a program to the end, its output in the log. */
function runToEnd(command, args, options) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { stdio: ['ignore', 'inherit', 'inherit'], ...options });
    child.on('error', rejectRun);
    child.on('close', (code) => resolveRun(code ?? 1));
  });
}

/**
 * Every process this starts gets it. The Prisma CLI otherwise asks checkpoint.prisma.io
 * for a newer version on `generate` and `migrate deploy`, sending a random id it keeps,
 * hashes of the project and CLI paths, the command and the OS. Harbor sends nothing
 * the person did not turn on.
 */
const NO_PRISMA_CHECKPOINT = { CHECKPOINT_DISABLE: '1' };

/** The Prisma CLI of this install, run by this Node so no shell or PATH is involved. */
function prismaCli() {
  return join(dirname(require.resolve('prisma/package.json')), 'build', 'index.js');
}

/**
 * The folder npm installed `name` in, looked for the way Node does: in each
 * node_modules from this package up. Not `require.resolve`, which refuses a
 * package whose exports do not list its package.json (onnxruntime-web).
 */
function packageDir(name) {
  for (let dir = PACKAGE; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dirname(dir) === dir) return null;
  }
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The search model's runtime ships ONNX Runtime for every system; keep this
 * one's. About 200 MB with the browser build, which Node never loads.
 */
function trimOnnxRuntime() {
  const node = packageDir('onnxruntime-node');
  const bin = node && join(node, 'bin');
  for (const napi of bin ? readdirSafe(bin) : []) {
    for (const os of readdirSafe(join(bin, napi))) {
      if (os !== process.platform) {
        rmSync(join(bin, napi, os), { recursive: true, force: true });
        continue;
      }
      for (const arch of readdirSafe(join(bin, napi, os))) {
        if (arch !== process.arch) rmSync(join(bin, napi, os, arch), { recursive: true, force: true });
      }
    }
  }
  const web = packageDir('onnxruntime-web');
  if (web) rmSync(web, { recursive: true, force: true });
}

/**
 * Postgres's libraries come as `libicudata.dylib`, `.68.dylib` and `.68.2.dylib`:
 * one library under three names, which npm unpacks as three full copies (about
 * 140 MB). Each identical copy becomes a link to the longest name again, as the
 * Postgres build made them. Not on Windows, whose DLLs have one name each.
 */
function relinkPostgresLibraries() {
  if (process.platform === 'win32') return;
  const scope = packageDir('embedded-postgres') && join(dirname(packageDir('embedded-postgres')), '@embedded-postgres');
  for (const platform of scope ? readdirSafe(scope) : []) {
    const lib = join(scope, platform, 'native', 'lib');
    const bySize = new Map();
    for (const name of readdirSafe(lib)) {
      const file = join(lib, name);
      const info = lstatSync(file);
      if (!info.isFile()) continue;
      bySize.set(info.size, [...(bySize.get(info.size) ?? []), name]);
    }
    for (const names of bySize.values()) {
      if (names.length < 2) continue;
      const stem = (name) => name.split('.')[0];
      for (const group of Object.values(Object.groupBy(names, stem))) {
        if (group.length < 2) continue;
        const keep = group.reduce((a, b) => (b.length > a.length ? b : a));
        const body = readFileSync(join(lib, keep));
        for (const name of group) {
          if (name === keep || !readFileSync(join(lib, name)).equals(body)) continue;
          rmSync(join(lib, name));
          symlinkSync(keep, join(lib, name));
        }
      }
    }
  }
}

async function prepare() {
  log(`preparing Harbor ${VERSION} for this machine (${process.platform} ${process.arch})`);
  const code = await runToEnd(process.execPath, [prismaCli(), 'generate', '--no-hints', '--schema', join(PACKAGE, 'backend', 'prisma')], {
    cwd: join(PACKAGE, 'backend'),
    env: { ...process.env, ...NO_PRISMA_CHECKPOINT },
  });
  if (code !== 0) throw new LaunchError(`the database client did not build (prisma generate exited ${code})`);
  trimOnnxRuntime();
  relinkPostgresLibraries();
  writeFileSync(PREPARED, `${VERSION}\n`);
  log('prepared');
}

/** `NAME=value` lines; never evaluated. */
function readEnvFile(file) {
  const values = {};
  // `\r?\n`: a file saved on Windows must not leave a `\r` on every secret.
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** A port nothing listens on, on 127.0.0.1, for Postgres. */
function freePort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.unref();
    server.on('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

/**
 * Whether something already holds the port on either loopback. Clients name
 * `localhost`, which can resolve to `::1` first, so a program holding only
 * `[::1]` would answer for Harbor. A machine with no IPv6 loopback has no
 * `[::1]` to hold.
 */
function portTakenOn(port, host) {
  return new Promise((resolveTaken) => {
    const server = createServer();
    server.once('error', (error) => resolveTaken(!(host === '::1' && ['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code))));
    server.listen(port, host, () => server.close(() => resolveTaken(false)));
  });
}

async function portTaken(port) {
  return (await portTakenOn(port, '127.0.0.1')) || (await portTakenOn(port, '::1'));
}

async function sleep(ms) {
  await new Promise((done) => setTimeout(done, ms));
}

/**
 * How the database is made on first start: always UTF-8, so rules in any
 * language and emoji can be saved. initdb otherwise takes the machine's
 * encoding (WIN1252 on Windows, SQL_ASCII where the locale is C or POSIX), and
 * the backend then fails on the first emoji or Hebrew letter. A UTF-8 database
 * needs a UTF-8 locale or the C locale. Windows has no UTF-8 locale initdb
 * accepts, so Windows, and any machine without a UTF-8 locale, gets C.
 */
function initdbFlags(platform, env) {
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || '';
  if (platform === 'win32' || !/utf-?8/i.test(locale)) return ['--encoding=UTF8', '--locale=C'];
  return ['--encoding=UTF8'];
}

/**
 * A Postgres left running by a launcher that was killed outright still holds
 * the data folder. Stop it, once its pid file shows it is ours and still up.
 */
async function stopLeftoverPostgres(dataDir) {
  const pidFile = join(dataDir, 'postmaster.pid');
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, 'utf8').split('\n')[0]);
  if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) return;
  log(`stopping a Postgres left running from the last start (pid ${pid})`);
  process.kill(pid, 'SIGINT');
  for (let waited = 0; waited < 100 && alive(pid); waited += 1) await sleep(100);
  if (alive(pid)) throw new LaunchError(`a Postgres from the last start (pid ${pid}) did not stop. Stop it, then start Harbor again.`);
}

async function run(stateDir, port) {
  if (!existsSync(PREPARED) || readFileSync(PREPARED, 'utf8').trim() !== VERSION) {
    throw new LaunchError('this install was not prepared. Run harbor local again.');
  }
  const envFile = join(stateDir, 'harbor.env');
  if (!existsSync(envFile)) throw new LaunchError(`${envFile} is missing. Run harbor local, which writes it.`);
  const secrets = readEnvFile(envFile);
  for (const name of ['HARBOR_DB_PASSWORD', 'HARBOR_INSTALL_SECRET', 'JWT_SECRET', 'MCP_SECRET']) {
    if (!secrets[name]) throw new LaunchError(`${name} is not set in ${envFile}. Run harbor local, which writes it.`);
  }

  const pidFile = join(stateDir, 'server.pid');
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    if (pid !== process.pid && alive(pid)) throw new LaunchError(`Harbor is already running (pid ${pid}).`);
  }
  if (await portTaken(port)) throw new LaunchError(`port ${port} is in use by another program.`);
  writeFileSync(pidFile, `${process.pid}\n`);

  const children = [];
  let pg = null;
  let stopping = false;
  const stopAll = async (code) => {
    if (stopping) return;
    stopping = true;
    for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
    for (const child of children) {
      for (let waited = 0; waited < 100 && child.exitCode === null && child.signalCode === null; waited += 1) await sleep(100);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    if (pg) await pg.stop().catch((err) => log(`postgres did not stop cleanly: ${err}`));
    rmSync(pidFile, { force: true });
    log('stopped');
    process.exit(code);
  };
  process.on('SIGTERM', () => void stopAll(0));
  process.on('SIGINT', () => void stopAll(0));
  // `harbor local stop` on Windows: a signal there kills this process outright
  // and these handlers never run, leaving the backend, the MCP server and
  // Postgres holding the port. The CLI writes this file instead, and the
  // children are stopped here (packages/cli `stopRequestFile`).
  const stopRequest = join(stateDir, 'server.stop');
  rmSync(stopRequest, { force: true });
  setInterval(() => {
    if (!existsSync(stopRequest)) return;
    rmSync(stopRequest, { force: true });
    void stopAll(0);
  }, 500).unref();

  try {
    const dataDir = join(stateDir, 'postgres');
    const objects = join(stateDir, 'objects');
    mkdirSync(objects, { recursive: true, mode: 0o700 });
    await stopLeftoverPostgres(dataDir);

    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const pgPort = await freePort();
    pg = new EmbeddedPostgres({
      databaseDir: dataDir,
      user: 'harbor',
      password: secrets.HARBOR_DB_PASSWORD,
      port: pgPort,
      persistent: true,
      initdbFlags: initdbFlags(process.platform, process.env),
      postgresFlags: ['-c', 'listen_addresses=127.0.0.1'],
      onLog: () => {},
      onError: (err) => log(`postgres: ${String(err).trim()}`),
    });
    const fresh = !existsSync(join(dataDir, 'PG_VERSION'));
    if (fresh) {
      log('making the database (first start)');
      await pg.initialise();
    }
    await pg.start();
    if (fresh) await pg.createDatabase('harbor');
    const databaseUrl = `postgresql://harbor:${encodeURIComponent(secrets.HARBOR_DB_PASSWORD)}@127.0.0.1:${pgPort}/harbor`;

    log('updating the database');
    const migrated = await runToEnd(
      process.execPath,
      [prismaCli(), 'migrate', 'deploy', '--schema', join(PACKAGE, 'backend', 'prisma-local', 'schema.prisma')],
      { cwd: join(PACKAGE, 'backend'), env: { ...process.env, ...NO_PRISMA_CHECKPOINT, DATABASE_URL: databaseUrl } }
    );
    if (migrated !== 0) throw new LaunchError(`the database update failed (prisma migrate deploy exited ${migrated})`);

    const mcpPort = await freePort();
    const origin = `http://localhost:${port}`;
    const shared = {
      ...process.env,
      ...secrets,
      ...NO_PRISMA_CHECKPOINT,
      DATABASE_URL: databaseUrl,
      HARBOR_EDITION: 'local',
      HARBOR_DATA_DIR: objects,
      HARBOR_EMBED_MODEL_DIR: join(PACKAGE, 'models'),
      TS_NODE_BASEURL: './dist',
    };
    // The MCP server: same settings as the image's entrypoint, and the same
    // reason it is not NODE_ENV=production (entrypoint.sh).
    children.push(
      spawn(process.execPath, ['dist/index.js'], {
        cwd: join(PACKAGE, 'mcp-server'),
        stdio: ['ignore', 'inherit', 'inherit'],
        env: { ...shared, NODE_ENV: 'development', PORT: String(mcpPort), API_URL: `http://127.0.0.1:${port}`, MCP_BASE_URL: origin },
      })
    );
    children.push(
      spawn(process.execPath, ['--max-old-space-size=2048', 'dist/app.js'], {
        cwd: join(PACKAGE, 'backend'),
        stdio: ['ignore', 'inherit', 'inherit'],
        env: {
          ...shared,
          NODE_ENV: 'production',
          PORT: String(port),
          HARBOR_LISTEN_HOST: '127.0.0.1',
          HARBOR_WEB_DIR: join(PACKAGE, 'web'),
          HARBOR_WEB_ORIGIN: `${origin},http://127.0.0.1:${port}`,
          HARBOR_MCP_INTERNAL_URL: `http://127.0.0.1:${mcpPort}`,
          MCP_BASE_URL: `http://127.0.0.1:${mcpPort}`,
        },
      })
    );
    for (const [name, child] of [['the MCP server', children[0]], ['the backend', children[1]]]) {
      child.on('exit', (code, signal) => {
        if (stopping) return;
        log(`${name} stopped (${signal ?? `exit ${code}`}); stopping Harbor`);
        void stopAll(1);
      });
    }
    log(`Harbor ${VERSION} starting on ${origin}`);
  } catch (err) {
    log(err instanceof LaunchError ? err.message : `could not start: ${err?.stack ?? err}`);
    await stopAll(1);
  }
}

const [verb, ...args] = process.argv.slice(2);
try {
  if (verb === 'prepare') await prepare();
  else if (verb === 'run' && args.length === 2 && /^\d+$/.test(args[1])) await run(args[0], Number(args[1]));
  else {
    console.error('usage: launcher.mjs prepare | run <state-dir> <port>');
    process.exit(2);
  }
} catch (err) {
  log(err instanceof LaunchError ? err.message : String(err?.stack ?? err));
  process.exit(1);
}
