import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CHANNELS, mainCapabilities } from '../bridge.js';
import {
  detectManager,
  isLocalUrl,
  localUrls,
  makeTargets,
  MAX_LINES,
  plainLine,
  pnpmWorkspaceGlobs,
  ProjectScripts,
  readProjectScripts,
  type ScriptEvent,
  type ScriptRun,
} from '../project-scripts.js';

const made: string[] = [];
const live: ProjectScripts[] = [];

afterEach(async () => {
  // Nothing a test started outlives it.
  await Promise.all(live.splice(0).map((scripts) => scripts.stopAll()));
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A scratch project folder with these files. */
function folder(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-scripts-')));
  made.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

/** A workspace package.json with this name and these scripts. */
function member(name: string, scripts: Record<string, string>): string {
  return JSON.stringify({ name, version: '0.0.0', scripts });
}

/** A package.json whose scripts are tiny node programs. */
function pkg(scripts: Record<string, string>): string {
  return JSON.stringify({ name: 'scratch', private: true, scripts });
}

/** `node -e` with the program quoted for the shell npm runs scripts in. */
const node = (program: string): string => `node -e ${JSON.stringify(program)}`;

function harness(killGraceMs = 3_000): { scripts: ProjectScripts; events: ScriptEvent[] } {
  const events: ScriptEvent[] = [];
  const scripts = new ProjectScripts({ env: { ...process.env, npm_config_update_notifier: 'false' }, emit: (event) => events.push(event), killGraceMs });
  live.push(scripts);
  return { scripts, events };
}

async function until<T>(read: () => T | undefined, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const ended = (events: ScriptEvent[], runId: string): Extract<ScriptEvent, { kind: 'end' }> | undefined =>
  events.find((event): event is Extract<ScriptEvent, { kind: 'end' }> => event.kind === 'end' && event.runId === runId);

const output = (events: ScriptEvent[], runId: string): string[] =>
  events.flatMap((event) => (event.kind === 'output' && event.runId === runId ? event.lines : []));

/** Whether a process is alive (signal 0 only asks). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function started(scripts: ProjectScripts, request: { folder: string; name: string; source: 'package' | 'make'; where?: string }): Promise<ScriptRun> {
  const reply = await scripts.run(request);
  if (!reply.ok) throw new Error(reply.error);
  return reply.run;
}

describe('listing a folder', () => {
  it('lists package.json scripts with the lockfile manager, and Makefile targets', async () => {
    const dir = folder({
      'package.json': pkg({ dev: 'vite', test: 'vitest run' }),
      'pnpm-lock.yaml': '',
      Makefile: 'build: dep\n\techo hi\n.PHONY: build\n%.o: %.c\n\tcc $<\nVAR := 1\nX ::= 2\nclean:\n\trm -rf out\nbuild:\n',
    });
    const reply = await readProjectScripts(dir);
    expect(reply).toEqual({
      ok: true,
      manager: 'pnpm',
      scripts: [
        { name: 'dev', source: 'package', where: '', pkg: 'scratch', command: 'vite' },
        { name: 'test', source: 'package', where: '', pkg: 'scratch', command: 'vitest run' },
        { name: 'build', source: 'make', where: '', pkg: null, command: '' },
        { name: 'clean', source: 'make', where: '', pkg: null, command: '' },
      ],
    });
  });

  it('picks the manager by lockfile, then packageManager, then npm', async () => {
    expect(await detectManager(folder({ 'yarn.lock': '' }), undefined)).toBe('yarn');
    expect(await detectManager(folder({ 'bun.lockb': '' }), undefined)).toBe('bun');
    expect(await detectManager(folder({ 'package-lock.json': '{}' }), 'pnpm@9.0.0')).toBe('npm');
    expect(await detectManager(folder({}), 'pnpm@9.0.0')).toBe('pnpm');
    expect(await detectManager(folder({}), undefined)).toBe('npm');
  });

  it('says why a folder cannot be read', async () => {
    expect(await readProjectScripts('relative/path')).toMatchObject({ ok: false });
    expect(await readProjectScripts(join(tmpdir(), 'harbor-no-such-folder-xyz'))).toMatchObject({ ok: false, error: expect.stringContaining('not there') });
    expect(await readProjectScripts(folder({ 'package.json': '{ nope' }))).toMatchObject({ ok: false, error: expect.stringContaining('not valid JSON') });
  });

  it('lists nothing in a folder without either file', async () => {
    expect(await readProjectScripts(folder({ 'README.md': '# hi' }))).toEqual({ ok: true, manager: null, scripts: [] });
  });

  /** Each script as `where:name`, in listed order. */
  const names = (reply: Awaited<ReturnType<typeof readProjectScripts>>): string[] =>
    reply.ok ? reply.scripts.map((each) => `${each.where}:${each.name}`) : [];

  it("lists an npm workspaces monorepo: the root's scripts, then each package's, by folder", async () => {
    const dir = folder({
      'package.json': JSON.stringify({ name: 'mono', workspaces: ['packages/*', 'tools/cli', '!packages/skip'], scripts: { lint: 'eslint .' } }),
      'package-lock.json': '{}',
      'packages/web/package.json': member('@mono/web', { dev: 'vite', build: 'vite build' }),
      'packages/api/package.json': member('@mono/api', { start: 'node server.js' }),
      'packages/skip/package.json': member('skip', { nope: 'x' }),
      'packages/notes/README.md': 'no package here',
      'tools/cli/package.json': member('mono-cli', { test: 'vitest' }),
      'apps/ignored/package.json': member('ignored', { dev: 'x' }),
    });
    const reply = await readProjectScripts(dir);
    expect(reply.ok && reply.manager).toBe('npm');
    expect(names(reply)).toEqual([':lint', 'packages/api:start', 'packages/web:dev', 'packages/web:build', 'tools/cli:test']);
    expect(reply.ok && reply.scripts.find((each) => each.where === 'packages/web')?.pkg).toBe('@mono/web');
  });

  it('reads yarn\'s { packages } form and pnpm-workspace.yaml, and falls back to packages/*', async () => {
    const yarn = folder({
      'package.json': JSON.stringify({ private: true, workspaces: { packages: ['apps/**'] } }),
      'yarn.lock': '',
      'apps/site/package.json': member('site', { dev: 'next dev' }),
      'apps/group/deep/package.json': member('deep', { go: 'node .' }),
    });
    const yarnReply = await readProjectScripts(yarn);
    expect(yarnReply.ok && yarnReply.manager).toBe('yarn');
    expect(names(yarnReply)).toEqual(['apps/group/deep:go', 'apps/site:dev']);

    const pnpm = folder({
      'package.json': pkg({ build: 'turbo build' }),
      'pnpm-lock.yaml': '',
      'pnpm-workspace.yaml': "packages:\n  - 'services/*'\n  - \"!services/old\" # gone\nonlyBuiltDependencies:\n  - esbuild\n",
      'services/auth/package.json': member('auth', { dev: 'tsx watch' }),
      'services/old/package.json': member('old', { dev: 'x' }),
    });
    expect(names(await readProjectScripts(pnpm))).toEqual([':build', 'services/auth:dev']);
    expect(pnpmWorkspaceGlobs("packages:\n  - 'a/*'\n  - b\n# note\nother: 1\n  - c\n")).toEqual(['a/*', 'b']);

    const plain = folder({ 'package.json': pkg({ test: 'vitest' }), 'packages/one/package.json': member('one', { build: 'tsc' }) });
    expect(names(await readProjectScripts(plain))).toEqual([':test', 'packages/one:build']);
  });

  it('parses only plain make targets', () => {
    expect(makeTargets('all: a b\n.DEFAULT:\n\tfoo: bar\nsrc/x.o: y\nlint :\nCC = gcc\nfmt::\n')).toEqual(['all', 'lint']);
  });
});

describe('output text', () => {
  it('takes colour codes out and keeps the last redraw of a line', () => {
    expect(plainLine('\u001b[32m✓\u001b[39m passed \u001b]8;;http://x\u0007link\u001b]8;;\u0007')).toBe('✓ passed link');
    expect(plainLine('10%\r50%\r100%\r')).toBe('100%');
  });

  it('finds local addresses, 0.0.0.0 as localhost', () => {
    expect(localUrls('  ➜  Local:   http://localhost:5173/ and http://0.0.0.0:3000.')).toEqual([
      'http://localhost:5173/',
      'http://localhost:3000',
    ]);
    expect(localUrls('see https://example.com:443/')).toEqual([]);
  });

  it('opens only local addresses with a port', () => {
    expect(isLocalUrl('http://localhost:3000/a')).toBe(true);
    expect(isLocalUrl('http://127.0.0.1:8080')).toBe(true);
    expect(isLocalUrl('http://localhost')).toBe(false);
    expect(isLocalUrl('https://example.com:3000')).toBe(false);
    expect(isLocalUrl('file:///etc/passwd')).toBe(false);
    expect(isLocalUrl('http://user:pw@localhost:3000')).toBe(false);
    expect(isLocalUrl(42)).toBe(false);
  });
});

describe('running a script', () => {
  it("runs a workspace package's script in that package's folder, and only a listed one", async () => {
    const dir = folder({
      'package.json': JSON.stringify({ name: 'mono', workspaces: ['packages/*'], scripts: { where: node('console.log(process.cwd())') } }),
      'packages/web/package.json': member('@mono/web', { where: node('console.log(process.cwd())') }),
    });
    const { scripts, events } = harness();
    const run = await started(scripts, { folder: dir, name: 'where', source: 'package', where: 'packages/web' });
    expect(run).toMatchObject({ where: 'packages/web', commandLine: 'cd packages/web && npm run where', folder: dir });
    expect(await until(() => ended(events, run.runId))).toMatchObject({ state: 'exited', exitCode: 0 });
    expect(output(events, run.runId)).toContain(join(dir, 'packages/web'));
    // The root's script of the same name is its own run, in the folder itself.
    const top = await started(scripts, { folder: dir, name: 'where', source: 'package' });
    await until(() => ended(events, top.runId));
    expect(output(events, top.runId)).toContain(dir);
    const listed = await scripts.list({ folder: dir });
    expect(listed.ok && listed.runs.map((each) => each.where).sort()).toEqual(['', 'packages/web']);
    // A folder the page made up is refused, never run.
    expect(await scripts.run({ folder: dir, name: 'where', source: 'package', where: '../../etc' })).toMatchObject({ ok: false });
  });

  it('streams stdout and stderr, and ends with the exit code and the run listed', async () => {
    const dir = folder({
      'package.json': pkg({ hello: node("console.log('\\u001b[32mhello\\u001b[0m'); console.error('oops'); process.exit(3)") }),
    });
    const { scripts, events } = harness();
    const run = await started(scripts, { folder: dir, name: 'hello', source: 'package' });
    expect(run).toMatchObject({ state: 'running', commandLine: 'npm run hello', folder: dir });
    const end = await until(() => ended(events, run.runId));
    expect(end).toMatchObject({ state: 'failed', exitCode: 3 });
    const lines = output(events, run.runId);
    expect(lines).toContain('hello');
    expect(lines).toContain('oops');
    const listed = await scripts.list({ folder: dir });
    expect(listed.ok && listed.runs.map((each) => [each.name, each.state, each.exitCode])).toEqual([['hello', 'failed', 3]]);
    expect(listed.ok && listed.runs[0].lines).toContain('hello');
  });

  it('marks a clean exit as exited, and runs a Make target', async () => {
    const dir = folder({ Makefile: `say:\n\t@${node("console.log('made')")}\n` });
    const { scripts, events } = harness();
    const run = await started(scripts, { folder: dir, name: 'say', source: 'make' });
    expect(run.commandLine).toBe('make say');
    expect(await until(() => ended(events, run.runId))).toMatchObject({ state: 'exited', exitCode: 0 });
    expect(output(events, run.runId)).toContain('made');
    // A CI Mac's first `make` can take over 5s to start.
  }, 20_000);

  it('runs only a script the folder lists, and one of each at a time', async () => {
    const dir = folder({ 'package.json': pkg({ wait: node('setTimeout(() => {}, 20000)') }) });
    const { scripts } = harness();
    expect(await scripts.run({ folder: dir, name: 'rm -rf /', source: 'package' })).toMatchObject({ ok: false });
    expect(await scripts.run({ folder: dir, name: 'wait', source: 'shell' })).toMatchObject({ ok: false });
    const run = await started(scripts, { folder: dir, name: 'wait', source: 'package' });
    expect(await scripts.run({ folder: dir, name: 'wait', source: 'package' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('already running'),
    });
    expect(scripts.stop(run.runId)).toEqual({ ok: true });
  });

  it('says so when the package manager is not on the PATH', async () => {
    const dir = folder({ 'package.json': pkg({ dev: 'x' }), 'bun.lockb': '' });
    const events: ScriptEvent[] = [];
    const scripts = new ProjectScripts({ env: { PATH: dir }, emit: (event) => events.push(event) });
    const reply = await scripts.run({ folder: dir, name: 'dev', source: 'package' });
    expect(reply).toMatchObject({ ok: true, run: { state: 'failed', error: expect.stringContaining('bun is not on the PATH') } });
  });

  it('keeps only the last 5,000 lines', async () => {
    const dir = folder({ 'package.json': pkg({ lots: node('for (let i = 0; i < 6000; i++) console.log(i)') }) });
    const { scripts, events } = harness();
    const run = await started(scripts, { folder: dir, name: 'lots', source: 'package' });
    await until(() => ended(events, run.runId));
    const listed = await scripts.list({ folder: dir });
    if (!listed.ok) throw new Error(listed.error);
    expect(listed.runs[0].lines).toHaveLength(MAX_LINES);
    expect(listed.runs[0].lines[MAX_LINES - 1]).toBe('5999');
    expect(listed.runs[0].dropped).toBeGreaterThan(1000);
  });

  it('shows the address a dev server prints', async () => {
    const dir = folder({
      'package.json': pkg({ dev: node("console.log('ready on http://0.0.0.0:4321/'); setTimeout(() => {}, 20000)") }),
    });
    const { scripts, events } = harness();
    const run = await started(scripts, { folder: dir, name: 'dev', source: 'package' });
    const urls = await until(() => {
      const found = events.flatMap((event) => (event.kind === 'output' && event.runId === run.runId ? event.urls : []));
      return found.length > 0 ? found : undefined;
    });
    expect(urls).toEqual(['http://localhost:4321/']);
    scripts.stop(run.runId);
    expect(await until(() => ended(events, run.runId))).toMatchObject({ state: 'stopped' });
  });
});

describe('stopping', () => {
  it('ends the whole process group, the child the script started too', async () => {
    // The script starts a grandchild that ignores nothing and prints its pid, then waits.
    const grandchild = "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' }).pid";
    const dir = folder({
      'package.json': pkg({ serve: node(`console.log('child ' + ${grandchild}); setTimeout(() => {}, 30000)`) }),
    });
    const { scripts, events } = harness();
    const run = await started(scripts, { folder: dir, name: 'serve', source: 'package' });
    const line = await until(() => output(events, run.runId).find((each) => each.startsWith('child ')));
    const pid = Number(line.slice('child '.length));
    expect(alive(pid)).toBe(true);
    expect(scripts.stop(run.runId)).toEqual({ ok: true });
    expect(await until(() => ended(events, run.runId))).toMatchObject({ state: 'stopped' });
    await until(() => (alive(pid) ? undefined : true));
  });

  it('sends SIGKILL after the grace when SIGTERM is ignored', async () => {
    const dir = folder({
      'package.json': pkg({ stubborn: node("process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)") }),
    });
    const { scripts, events } = harness(300);
    const run = await started(scripts, { folder: dir, name: 'stubborn', source: 'package' });
    await until(() => (output(events, run.runId).includes('up') ? true : undefined));
    const at = Date.now();
    scripts.stop(run.runId);
    const end = await until(() => ended(events, run.runId));
    expect(end.state).toBe('stopped');
    expect(Date.now() - at).toBeGreaterThanOrEqual(250);
  });

  it('stops every run when the app quits, and waits for them', async () => {
    const dir = folder({
      'package.json': pkg({ a: node("console.log('a'); setTimeout(() => {}, 30000)"), b: node("console.log('b'); setTimeout(() => {}, 30000)") }),
    });
    const { scripts, events } = harness();
    const first = await started(scripts, { folder: dir, name: 'a', source: 'package' });
    const second = await started(scripts, { folder: dir, name: 'b', source: 'package' });
    expect(scripts.hasRunning()).toBe(true);
    await scripts.stopAll();
    expect(scripts.hasRunning()).toBe(false);
    expect(ended(events, first.runId)?.state).toBe('stopped');
    expect(ended(events, second.runId)?.state).toBe('stopped');
  });

  it('clears a finished run off the list, never a running one', async () => {
    const dir = folder({ 'package.json': pkg({ wait: node('setTimeout(() => {}, 20000)') }) });
    const { scripts, events } = harness();
    const run = await started(scripts, { folder: dir, name: 'wait', source: 'package' });
    expect(scripts.clear(run.runId)).toMatchObject({ ok: false });
    scripts.stop(run.runId);
    await until(() => ended(events, run.runId));
    expect(scripts.clear(run.runId)).toEqual({ ok: true });
    const listed = await scripts.list({ folder: dir });
    expect(listed.ok && listed.runs).toEqual([]);
  });
});

describe('the bridge', () => {
  it('has a channel for each scripts call, and main only sends script events', () => {
    expect(CHANNELS.listScripts).toBe('harbor:list-scripts');
    expect(mainCapabilities()).toEqual(expect.arrayContaining(['listScripts', 'runScript', 'stopScript', 'clearScriptRun', 'openScriptUrl']));
    expect(mainCapabilities()).not.toContain('scriptEvent');
  });
});
