// `harbor local` (commands/local.ts): the install it makes, what it asks, and
// what it refuses. Docker, the terminal and the health check are seams; every
// file goes to a temp folder.

import { mkdtemp, readFile, rm, stat, utimes, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir, uptime } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LOCAL_COMPOSE_YML,
  NO_KEY_NEEDED,
  backgroundJobsNote,
  localAppInstalled,
  localImage,
  localMode,
  localPort,
  localServerUrl,
  nodeAtLeast,
  parseEnvFile,
  pathNode,
  runLocalKeys,
  runLocalStop,
  runLocalUp,
  setEnvValue,
  type LocalDeps,
  type RunResult,
} from '../commands/local.js';

const REPO_COMPOSE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'docker', 'local', 'compose.yml');

let root: string;
let localDir: string;
let cliDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harbor-local-setup-'));
  localDir = join(root, 'local');
  cliDir = join(root, 'cli');
  vi.stubEnv('HARBOR_HOME', cliDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

interface Fake {
  readonly deps: LocalDeps;
  readonly calls: string[][];
  readonly said: string[];
  readonly asked: string[];
}

function fake(options: {
  answers?: string[] | null;
  /** Answers to `[y/N]` questions, in order; null (the default) is no terminal. */
  yes?: boolean[] | null;
  docker?: (args: readonly string[]) => RunResult;
  ready?: boolean;
} = {}): Fake {
  const calls: string[][] = [];
  const said: string[] = [];
  const asked: string[] = [];
  const answers = options.answers === undefined ? null : options.answers;
  const yes = options.yes ?? null;
  const deps: LocalDeps = {
    env: { HARBOR_LOCAL_HOME: localDir, HARBOR_LOCAL_DOCKER: '1' },
    run: async (command, args) => {
      calls.push([command, ...args]);
      return options.docker?.(args) ?? { code: args[0] === 'volume' ? 1 : 0, stdout: '' };
    },
    askHidden:
      answers === null
        ? null
        : async (question) => {
            asked.push(question);
            return answers.shift() ?? '';
          },
    askYesNo:
      yes === null
        ? null
        : async (question) => {
            asked.push(question);
            return yes.shift() ?? false;
          },
    fetchImpl: (async () => new Response('{}', { status: options.ready === false ? 503 : 200 })) as typeof fetch,
    say: (line) => said.push(line),
    sleep: async () => undefined,
    version: '9.9.9',
    command: 'npx harborloop',
    startDetached: () => {
      throw new Error('the Docker path never starts a native app');
    },
    signal: () => false,
    nodePath: process.execPath,
    nodeVersion: process.versions.node,
  };
  return { deps, calls, said, asked };
}

const envFile = (): string => join(localDir, 'harbor.env');

describe('the compose file it writes', () => {
  it('runs the same app as docker/local/compose.yml, downloaded instead of built', async () => {
    const repo = await readFile(REPO_COMPOSE, 'utf8');
    for (const line of [
      'name: harbor-local',
      '"127.0.0.1:4100:4100"',
      'harbor-data:/data',
      'image: postgres:17',
      'POSTGRES_USER: harbor',
      'POSTGRES_DB: harbor',
      'harbor-db:/var/lib/postgresql/data',
      'condition: service_healthy',
    ]) {
      expect(repo, line).toContain(line);
      expect(LOCAL_COMPOSE_YML, line).toContain(line);
    }
    expect(LOCAL_COMPOSE_YML).not.toContain('build:');
    expect(LOCAL_COMPOSE_YML).toContain('image: ${HARBOR_LOCAL_IMAGE:?run harbor local}');
  });

  it('pulls the image tagged with the CLI version, unless told another', () => {
    expect(localImage({}, '0.7.0')).toBe('ghcr.io/gethrbr/harbor-local:0.7.0');
    expect(localImage({ HARBOR_LOCAL_IMAGE: 'localhost:5000/h:t' }, '0.7.0')).toBe('localhost:5000/h:t');
  });
});

describe('what the app sends on its own', () => {
  const dockerDir = dirname(REPO_COMPOSE);

  it("turns the Prisma CLI's checkpoint report off in every process the launcher starts", async () => {
    const launcher = await readFile(join(dockerDir, 'server', 'launcher.mjs'), 'utf8');
    expect(launcher).toContain("const NO_PRISMA_CHECKPOINT = { CHECKPOINT_DISABLE: '1' };");
    // `prepare` (prisma generate), `migrate deploy`, and the env the backend and MCP server share.
    expect(launcher.match(/\.\.\.NO_PRISMA_CHECKPOINT/g) ?? []).toHaveLength(3);
  });

  it('turns it off in the Docker image too, where the entrypoint runs migrate deploy', async () => {
    const dockerfile = await readFile(join(dockerDir, 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/^\s+CHECKPOINT_DISABLE=1 \\$/m);
  });
});

describe('harbor local, the first time', () => {
  it('refuses a moved port in Docker before starting anything, since the image serves 4100', async () => {
    const { deps, calls } = fake();
    const moved = { ...deps, env: { ...deps.env, HARBOR_LOCAL_PORT: '4200' } };
    await expect(runLocalUp(moved)).rejects.toThrow(/HARBOR_LOCAL_PORT moves the app only when it runs without Docker/);
    expect(calls).toEqual([]);
  });

  it('makes the install and starts it, asking for nothing', async () => {
    const { deps, calls, said } = fake();
    await runLocalUp(deps);

    const env = parseEnvFile(await readFile(envFile(), 'utf8'));
    for (const name of ['HARBOR_DB_PASSWORD', 'HARBOR_INSTALL_SECRET', 'JWT_SECRET', 'CSRF_SECRET', 'MCP_SECRET', 'ENCRYPTION_KEY', 'ENCRYPTION_SALT']) {
      expect(env.get(name)?.length, name).toBeGreaterThanOrEqual(32);
    }
    expect(env.get('DATABASE_URL')).toBe(`postgresql://harbor:${env.get('HARBOR_DB_PASSWORD')}@postgres:5432/harbor`);
    expect(env.get('OPENAI_API_KEY')).toBe('');
    expect(env.get('ANTHROPIC_API_KEY')).toBe('');
    expect((await stat(envFile())).mode & 0o777).toBe(0o600);
    expect((await stat(localDir)).mode & 0o777).toBe(0o700);

    const secretFile = join(cliDir, 'install-secret');
    expect((await readFile(secretFile, 'utf8')).trim()).toBe(env.get('HARBOR_INSTALL_SECRET'));
    expect((await stat(secretFile)).mode & 0o777).toBe(0o600);
    expect(await readFile(join(localDir, 'compose.yml'), 'utf8')).toBe(LOCAL_COMPOSE_YML);

    expect(calls).toContainEqual([
      'docker', 'compose', '-p', 'harbor-local', '--env-file', envFile(), '-f', join(localDir, 'compose.yml'), 'up', '-d', '--quiet-pull',
    ]);
    expect(said.join('\n')).toContain('no account, no AI key, nothing leaves it');
    expect(said.join('\n')).toContain('an AI key turns on a few extras; add one any time with: npx harborloop local keys');
    expect(said.join('\n')).toContain('Harbor is running at http://localhost:4100');
    expect(said.join('\n')).toContain('Harbor tidies your knowledge in the background on this machine');
    expect(said.join('\n')).toContain('add HARBOR_BACKGROUND_JOBS=off to');
    // The app reads harbor.env only when it starts: a second `harbor local` alone keeps it running as it was.
    expect(said.join('\n')).toContain('then run npx harborloop local stop and npx harborloop local.');
    expect(said.join('\n')).not.toContain('run this again');
  });

  it('says the background jobs are off when harbor.env turns them off', () => {
    expect(backgroundJobsNote('HARBOR_BACKGROUND_JOBS=off\n', 'state/harbor.env')).toBe(
      'background jobs are off (HARBOR_BACKGROUND_JOBS=off in state/harbor.env).'
    );
    expect(backgroundJobsNote('HARBOR_BACKGROUND_JOBS=on\n', 'harbor.env')).toContain('in the background');
  });

  it('asks for no key even on a terminal', async () => {
    const { deps, asked } = fake({ answers: ['should-not-be-read'] });
    await runLocalUp(deps);
    expect(asked).toEqual([]);
    expect(parseEnvFile(await readFile(envFile(), 'utf8')).get('OPENAI_API_KEY')).toBe('');
  });

  it('asks before saving a key found in the environment, naming it and where text would go', async () => {
    const { deps, said, asked } = fake({ yes: [true] });
    const withKey = { ...deps, env: { ...deps.env, OPENAI_API_KEY: 'sk-from-env' } };
    await runLocalUp(withKey);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('OPENAI_API_KEY');
    expect(asked[0]).toContain('would then go to OpenAI');
    expect(asked[0]).not.toContain('sk-from-env');
    expect(parseEnvFile(await readFile(envFile(), 'utf8')).get('OPENAI_API_KEY')).toBe('sk-from-env');
    const words = said.join('\n');
    expect(words).toContain('found OPENAI_API_KEY in your environment and saved it in');
    expect(words).toContain('to OpenAI to draft rules');
    expect(words).not.toContain('Anthropic');
    // With a key saved, "nothing leaves it" would be false.
    expect(words).not.toContain(NO_KEY_NEEDED);
    expect(words).not.toContain('sk-from-env');
  });

  it('saves no key from the environment when the answer is no (Enter)', async () => {
    const { deps, said, asked } = fake({ yes: [false, false] });
    const withKeys = { ...deps, env: { ...deps.env, OPENAI_API_KEY: 'sk-openai', ANTHROPIC_API_KEY: 'sk-ant' } };
    await runLocalUp(withKeys);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain('ANTHROPIC_API_KEY');
    expect(asked[1]).toContain('would then go to Anthropic');
    const env = parseEnvFile(await readFile(envFile(), 'utf8'));
    expect(env.get('OPENAI_API_KEY')).toBe('');
    expect(env.get('ANTHROPIC_API_KEY')).toBe('');
    expect(said.join('\n')).toContain(NO_KEY_NEEDED);
  });

  it('saves only the key said yes to', async () => {
    const { deps } = fake({ yes: [false, true] });
    const withKeys = { ...deps, env: { ...deps.env, OPENAI_API_KEY: 'sk-openai', ANTHROPIC_API_KEY: 'sk-ant' } };
    await runLocalUp(withKeys);
    const env = parseEnvFile(await readFile(envFile(), 'utf8'));
    expect(env.get('OPENAI_API_KEY')).toBe('');
    expect(env.get('ANTHROPIC_API_KEY')).toBe('sk-ant');
  });

  it('with no terminal (CI), saves no key from the environment and says how to add it in one line', async () => {
    const { deps, said, asked } = fake();
    const withKey = { ...deps, env: { ...deps.env, ANTHROPIC_API_KEY: 'sk-ant' } };
    await runLocalUp(withKey);
    expect(asked).toEqual([]);
    expect(parseEnvFile(await readFile(envFile(), 'utf8')).get('ANTHROPIC_API_KEY')).toBe('');
    const lines = said.filter((line) => line.includes('ANTHROPIC_API_KEY'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('did not save it');
    expect(lines[0]).toContain('npx harborloop local keys');
    expect(lines[0]).toContain('npx harborloop local stop and npx harborloop local');
    expect(said.join('\n')).not.toContain('sk-ant');
    expect(said.join('\n')).toContain(NO_KEY_NEEDED);
  });

  it('with no terminal, the native app saves no key from the environment either', async () => {
    const { deps, said } = nativeFake({ env: { ANTHROPIC_API_KEY: 'sk-ant' } });
    await runLocalUp(deps);
    const text = await readFile(join(nativeState(), 'harbor.env'), 'utf8');
    expect(parseEnvFile(text).get('ANTHROPIC_API_KEY') ?? '').toBe('');
    expect(said.join('\n')).toContain('found ANTHROPIC_API_KEY in your environment and did not save it');
  });

  it('never makes new secrets over a database that is still there', async () => {
    const { deps, calls } = fake({ docker: () => ({ code: 0, stdout: '' }) });
    await expect(runLocalUp(deps)).rejects.toThrow(/database is still here.*password is lost/);
    await expect(stat(envFile())).rejects.toThrow();
    expect(calls.some((call) => call.includes('up'))).toBe(false);
  });

  it('says to install Docker when there is none', async () => {
    const { deps } = fake({ docker: (args) => ({ code: args[0] === '--version' ? 127 : 0, stdout: '' }) });
    await expect(runLocalUp(deps)).rejects.toThrow(/Docker is not installed\. Install Docker Desktop/);
  });

  it('says to start Docker when it is not running', async () => {
    const { deps } = fake({ docker: (args) => ({ code: args[0] === 'info' ? 1 : 0, stdout: '' }) });
    await expect(runLocalUp(deps)).rejects.toThrow(/not running\. Start Docker Desktop/);
  });

  it('says where to look when the app never answers', async () => {
    const { deps } = fake({ ready: false });
    await expect(runLocalUp(deps)).rejects.toThrow(/did not answer in 3 minutes.*logs harbor/);
  });
});

describe('harbor local, again', () => {
  async function installed(keys: { openai: string; anthropic: string }): Promise<string> {
    await mkdir(localDir, { recursive: true });
    const text = `# x\nHARBOR_DB_PASSWORD=p\nHARBOR_INSTALL_SECRET=${'i'.repeat(64)}\nOPENAI_API_KEY=${keys.openai}\nANTHROPIC_API_KEY=${keys.anthropic}\n`;
    await writeFile(envFile(), text, { mode: 0o644 });
    return text;
  }

  it('keeps the secrets and asks nothing when both keys are there', async () => {
    const before = await installed({ openai: 'a', anthropic: 'b' });
    const { deps, asked } = fake({ answers: [] });
    await runLocalUp(deps);
    expect(await readFile(envFile(), 'utf8')).toBe(before);
    expect((await stat(envFile())).mode & 0o777).toBe(0o600);
    expect(asked).toEqual([]);
  });

  it('never asks for a missing key: keys are optional', async () => {
    await installed({ openai: '', anthropic: '' });
    const { deps, asked } = fake({ answers: ['x'] });
    await runLocalUp(deps);
    expect(asked).toEqual([]);
  });
});

describe('harbor local keys', () => {
  it('refuses with no terminal and says where to run it', async () => {
    await mkdir(localDir, { recursive: true });
    await writeFile(envFile(), 'OPENAI_API_KEY=\n');
    const { deps } = fake();
    await expect(runLocalKeys(deps)).rejects.toThrow('Run it in a terminal window: npx harborloop local keys');
  });

  it('says to set up first when nothing is installed', async () => {
    const { deps } = fake({ answers: [] });
    await expect(runLocalKeys(deps)).rejects.toThrow('not set up on this machine yet. Run: npx harborloop local');
  });

  it('Enter keeps a key; a new one replaces it', async () => {
    await mkdir(localDir, { recursive: true });
    await writeFile(envFile(), 'HARBOR_DB_PASSWORD=p\nOPENAI_API_KEY=old\nANTHROPIC_API_KEY=old2\n');
    const { deps, asked } = fake({ answers: ['', 'new2'] });
    expect(await runLocalKeys(deps)).toBe(true);
    expect(asked[0]).toContain('Enter keeps it');
    expect(await readFile(envFile(), 'utf8')).toBe('HARBOR_DB_PASSWORD=p\nOPENAI_API_KEY=old\nANTHROPIC_API_KEY=new2\n');
  });

  it('changes nothing when every answer is Enter', async () => {
    await mkdir(localDir, { recursive: true });
    await writeFile(envFile(), 'OPENAI_API_KEY=old\n');
    const { deps, said } = fake({ answers: ['', ''] });
    expect(await runLocalKeys(deps)).toBe(false);
    expect(said).toContain('no key changed.');
  });
});

/**
 * The native app (no Docker): npm, the launcher and the process are seams. npm
 * "installs" by writing the package's manifest, and the launcher's prepare by
 * writing its stamp, which is all the CLI reads of them.
 */
function nativeFake(options: {
  env?: NodeJS.ProcessEnv;
  installs?: string;
  answersFirst?: boolean;
  nodeVersion?: string;
  nodePath?: string;
  isRoot?: boolean;
} = {}): Fake & { started: string[][]; signals: [number, NodeJS.Signals | 0][]; alive: Set<number> } {
  const calls: string[][] = [];
  const said: string[] = [];
  const started: string[][] = [];
  const signals: [number, NodeJS.Signals | 0][] = [];
  const alive = new Set<number>();
  let up = options.answersFirst === true;
  const pkg = join(cliDir, 'server', 'node_modules', 'harborloop-server');
  const deps: LocalDeps = {
    env: { HARBOR_LOCAL_HOME: localDir, ...options.env },
    run: async (command, args) => {
      calls.push([command, ...args]);
      if (args.includes('install')) {
        await mkdir(pkg, { recursive: true });
        await writeFile(join(pkg, 'package.json'), JSON.stringify({ version: options.installs ?? '9.9.9' }));
      }
      if (args.at(-1) === 'prepare') await writeFile(join(pkg, '.prepared'), `${options.installs ?? '9.9.9'}\n`);
      return { code: 0, stdout: '' };
    },
    askHidden: null,
    fetchImpl: (async () => new Response('{}', { status: up ? 200 : 503 })) as typeof fetch,
    say: (line) => said.push(line),
    sleep: async () => undefined,
    version: '9.9.9',
    command: 'npx harborloop',
    startDetached: (command, args, logFile) => {
      started.push([command, ...args, logFile]);
      up = true;
      alive.add(4242);
      return 4242;
    },
    signal: (pid, signal) => {
      signals.push([pid, signal]);
      if (signal !== 0) alive.delete(pid);
      return alive.has(pid);
    },
    nodePath: options.nodePath ?? '/usr/bin/node',
    nodeVersion: options.nodeVersion ?? '22.12.0',
    isRoot: options.isRoot ?? false,
  };
  return { deps, calls, said, asked: [], started, signals, alive };
}

const nativeState = (): string => join(cliDir, 'local');

describe('harbor local, native', () => {
  it('installs the app with npm, prepares it and starts it in the background', async () => {
    const { deps, calls, said, started } = nativeFake();
    await runLocalUp(deps);

    const envPath = join(nativeState(), 'harbor.env');
    const env = parseEnvFile(await readFile(envPath, 'utf8'));
    expect(env.get('HARBOR_INSTALL_SECRET')?.length).toBe(64);
    expect(env.has('DATABASE_URL')).toBe(false);
    expect((await stat(envPath)).mode & 0o777).toBe(0o600);
    expect((await stat(nativeState())).mode & 0o777).toBe(0o700);
    expect((await readFile(join(cliDir, 'install-secret'), 'utf8')).trim()).toBe(env.get('HARBOR_INSTALL_SECRET'));

    const server = join(cliDir, 'server');
    const install = calls.find((call) => call.includes('install'));
    expect(install).toEqual(expect.arrayContaining(['--prefix', server, '--omit=dev', '--allow-remote=all', 'harborloop-server@9.9.9']));
    const launcher = join(server, 'node_modules', 'harborloop-server', 'launcher.mjs');
    expect(calls).toContainEqual(['/usr/bin/node', launcher, 'prepare']);
    expect(started).toEqual([['/usr/bin/node', launcher, 'run', nativeState(), '4100', join(nativeState(), 'server.log')]]);
    expect(calls.some((call) => call[0] === 'docker')).toBe(false);
    expect(said.join('\n')).toContain('Harbor is running at http://localhost:4100');
  });

  it('installs nothing and starts nothing when the app is up and current', async () => {
    const first = nativeFake();
    await runLocalUp(first.deps);
    await writeFile(join(nativeState(), 'server.pid'), '4242\n');
    const again = nativeFake({ answersFirst: true });
    again.alive.add(4242);
    await runLocalUp(again.deps);
    expect(again.calls).toEqual([]);
    expect(again.started).toEqual([]);
  });

  it('installs the package it is given, and says when its version is not the CLI\'s', async () => {
    const { deps, calls, said } = nativeFake({ installs: '9.9.8' });
    const tgz = join(root, 'harborloop-server-9.9.8.tgz');
    await writeFile(tgz, 'package');
    await runLocalUp(deps, { serverPackage: tgz });
    expect(calls.find((call) => call.includes('install'))?.at(-1)).toBe(tgz);
    expect(said).toContain('note: the app is 9.9.8 and this CLI is 9.9.9');
  });

  // E2E proof, 2026-12-07: a mistyped package path stopped the running app, then npm failed.
  it('a package file that is not there leaves the running app alone', async () => {
    const first = nativeFake();
    await runLocalUp(first.deps);
    await writeFile(join(nativeState(), 'server.pid'), '4242\n');
    const again = nativeFake({ answersFirst: true });
    again.alive.add(4242);
    await expect(runLocalUp(again.deps, { serverPackage: join(root, 'missing.tgz') })).rejects.toThrow(
      /is not there, so Harbor did not stop or change the app/
    );
    expect(again.signals).toEqual([]);
    expect(again.calls).toEqual([]);
  });

  it('runs on HARBOR_LOCAL_PORT, and refuses a port that is not one', async () => {
    const { deps, started, said } = nativeFake({ env: { HARBOR_LOCAL_PORT: '4300' } });
    await runLocalUp(deps);
    expect(started[0]).toContain('4300');
    expect(said.join('\n')).toContain('Harbor is running at http://localhost:4300');
    expect(() => localPort({ HARBOR_LOCAL_PORT: '80' })).toThrow(/1024 to 65535/);
    expect(localServerUrl({})).toBe('http://localhost:4100');
  });

  // The npm-installed harbor is a compiled binary, not Node: it must never hand
  // the launcher to itself (0.7.1 did, and "harbor local" failed for everyone).
  it('says so, and installs nothing, when there is no node to run the app on', async () => {
    const { deps, calls } = nativeFake({ nodePath: '', nodeVersion: '' });
    await expect(runLocalUp(deps)).rejects.toThrow(/no `node` was found on your PATH/);
    expect(calls).toEqual([]);
  });

  it('finds the node on PATH with its own path and version, and none on an empty PATH', () => {
    const found = pathNode(process.env);
    expect(found?.version).toBe(process.versions.node);
    expect(found?.path.endsWith('node') || found?.path.endsWith('node.exe')).toBe(true);
    expect(pathNode({ PATH: join(tmpdir(), 'no-such-dir') })).toBeNull();
  });

  it('never runs a node found through a relative PATH entry', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'harbor-planted-'));
    const planted = join(repo, 'node');
    const marker = join(repo, 'ran');
    await writeFile(planted, `#!/bin/sh\ntouch "${marker}"\necho /planted/node\necho 99.0.0\n`, { mode: 0o755 });
    const cwd = process.cwd();
    try {
      process.chdir(repo);
      expect(pathNode({ PATH: `.${process.platform === 'win32' ? ';' : ':'}node_modules/.bin` })).toBeNull();
    } finally {
      process.chdir(cwd);
    }
    await expect(stat(marker)).rejects.toThrow();
    await rm(repo, { recursive: true, force: true });
  });

  // Postgres refuses root: 0.7.3 downloaded the app as root, then said only that it stopped.
  it('says root cannot run the app, and installs nothing, before any download', async () => {
    const { deps, calls } = nativeFake({ isRoot: true });
    await expect(runLocalUp(deps)).rejects.toThrow(/does not run as the root user.*harbor local --docker/);
    expect(calls).toEqual([]);
  });

  it('refuses a Node older than the server runs on', async () => {
    const { deps } = nativeFake({ nodeVersion: '20.18.0' });
    await expect(runLocalUp(deps)).rejects.toThrow(/needs Node 22\.12\.0 or newer, and this is Node 20\.18\.0/);
    expect(nodeAtLeast('22.12.0', '22.12.0')).toBe(true);
    expect(nodeAtLeast('26.1.0', '22.12.0')).toBe(true);
    expect(nodeAtLeast('22.11.9', '22.12.0')).toBe(false);
  });

  it('starts nothing over another app on its port, and names Docker\'s way to stop it', async () => {
    const { deps, started } = nativeFake({ answersFirst: true });
    await expect(runLocalUp(deps)).rejects.toThrow(/Another app already answers at http:\/\/localhost:4100.*docker compose -p harbor-local down/);
    expect(started).toEqual([]);
  });

  it('never makes new secrets over a database that is still there', async () => {
    await mkdir(join(nativeState(), 'postgres'), { recursive: true });
    const { deps, calls } = nativeFake();
    await expect(runLocalUp(deps)).rejects.toThrow(/database is still here.*password is lost/);
    expect(calls).toEqual([]);
  });

  it('keeps an install made with Docker on Docker', async () => {
    await mkdir(localDir, { recursive: true });
    await writeFile(envFile(), 'HARBOR_DB_PASSWORD=p\n');
    expect(await localMode({ HARBOR_LOCAL_HOME: localDir })).toBe('docker');
    expect(await localMode({ HARBOR_LOCAL_HOME: join(root, 'none') })).toBe('native');
    expect(await localMode({ HARBOR_LOCAL_HOME: join(root, 'none'), HARBOR_LOCAL_DOCKER: '1' })).toBe('docker');
  });

  it('stop signals the running app and waits for it to go', async () => {
    const first = nativeFake();
    await runLocalUp(first.deps);
    await writeFile(join(nativeState(), 'server.pid'), '4242\n');
    const { deps, signals, said, alive } = nativeFake();
    alive.add(4242);
    await runLocalStop(deps);
    expect(signals).toContainEqual([4242, 'SIGTERM']);
    expect(said.join('\n')).toContain('stopped. Your rules are kept');
  });

  it('saves how it started the app, for the hooks after a reboot, and stop takes that back', async () => {
    const { deps } = nativeFake();
    await runLocalUp(deps);
    const startFile = join(nativeState(), 'start.json');
    const launcher = join(cliDir, 'server', 'node_modules', 'harborloop-server', 'launcher.mjs');
    expect(JSON.parse(await readFile(startFile, 'utf8'))).toEqual({
      command: '/usr/bin/node',
      args: [launcher, 'run', nativeState(), '4100'],
      logFile: join(nativeState(), 'server.log'),
    });
    expect((await stat(startFile)).mode & 0o777).toBe(0o600);
    await runLocalStop(nativeFake().deps);
    await expect(stat(startFile)).rejects.toThrow();
  });

  it('stop says so when the app is not running, and trusts no pid file older than this boot', async () => {
    const first = nativeFake();
    await runLocalUp(first.deps);
    const pidFile = join(nativeState(), 'server.pid');
    await writeFile(pidFile, '4242\n');
    const long = new Date(Date.now() - (uptime() + 60) * 1000);
    await utimes(pidFile, long, long);
    const { deps, signals, said, alive } = nativeFake();
    alive.add(4242);
    await runLocalStop(deps);
    expect(signals.some(([, signal]) => signal === 'SIGTERM')).toBe(false);
    expect(said).toContain('Harbor is not running.');
  });
});

describe('setEnvValue', () => {
  it('adds a missing name before the final newline', () => {
    expect(setEnvValue('A=1\n', 'B', '2')).toBe('A=1\nB=2\n');
  });
  it('keeps a value with = and / as written', () => {
    expect(parseEnvFile(setEnvValue('A=1\n', 'A', 'x=/y+z')).get('A')).toBe('x=/y+z');
  });
});

describe('whether an app was ever set up here (what harbor open may start)', () => {
  it('is false on a new machine, so open says harbor local instead of installing', async () => {
    expect(await localAppInstalled({ HARBOR_LOCAL_HOME: localDir })).toBe(false);
  });

  it('is true once the native app is installed', async () => {
    const pkg = join(cliDir, 'server', 'node_modules', 'harborloop-server');
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ version: '1.0.0' }));
    expect(await localAppInstalled({ HARBOR_LOCAL_HOME: localDir })).toBe(true);
  });

  it('is true for a Docker install', async () => {
    await mkdir(localDir, { recursive: true });
    await writeFile(join(localDir, 'harbor.env'), 'HARBOR_INSTALL_SECRET=ab\n');
    expect(await localAppInstalled({ HARBOR_LOCAL_HOME: localDir })).toBe(true);
  });
});
