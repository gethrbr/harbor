import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { type IncomingMessage, type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const hookPath = (name: string): string =>
  fileURLToPath(new URL(`../../hooks/${name}`, import.meta.url));
const CONTEXT = hookPath('session-context.mjs');
const TOOL = hookPath('session-toolcontext.mjs');
const CAPTURE = hookPath('session-capture.mjs');

const OUTSIDE = 'https://outside-repos.harbor.invalid';
const BOUND = 'https://github.com/acme/api';
const STRANGER = 'https://github.com/someone-else/side-project';
const BUNDLE_PATH = '/v1/context/session-bundle';
const EVENTS_PATH = '/v1/context/agent/sessions/events';
const BINDINGS_PATH = '/v1/workspaces/ws_1/context/repo-bindings';

const OFF_LINE =
  "⚓ Harbor is off in folders that aren't a git repo with a remote, so your agent gets " +
  'nothing from Harbor here. To turn it on here, make this folder a git repo with a first commit, ' +
  'then run `harbor bind`.';
const ON_LINE =
  '⚓ Harbor is on in this folder: it isn\'t a git repo, so your agent uses the "Research" ' +
  "Space (your choice for work outside a repo). To turn it off on this machine, run " +
  '`harbor off` here.';
const OFF_HERE_REPO =
  '⚓ Harbor is off in this repo, so your agent gets nothing from Harbor here. ' +
  'To turn it on, run `harbor bind`.';

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown>;
}

let home: string;
let harborDir: string;
let folder: string;
let server: Server;
let apiBase: string;
let seen: Seen[];
/** What `GET repo-bindings` answers: the workspace's bindings as the server lists them. */
let bindingRows: unknown[];
const extraDirs: string[] = [];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    req.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
    });
    req.on('end', () => resolve(text));
  });
}

function runHook(hook: string, payload: Record<string, unknown>): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [hook], {
      // Each test starts several chats in one folder; the "where you left off" line
      // (left-off*.test.ts) is not what these tests read.
      env: { ...process.env, HOME: home, HARBOR_HOME: harborDir, HARBOR_LEFT_OFF: '0' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.on('close', () => resolve(out));
    child.stdin.end(JSON.stringify(payload));
  });
}

const prompt = (sessionId: string, cwd = folder): Promise<string> =>
  runHook(CONTEXT, {
    session_id: sessionId,
    cwd,
    hook_event_name: 'UserPromptSubmit',
    prompt: 'tune the learning rate schedule for the training run',
  });

const harborTool = (sessionId: string, cwd = folder): Promise<string> =>
  runHook(TOOL, {
    session_id: sessionId,
    cwd,
    hook_event_name: 'PreToolUse',
    tool_name: 'mcp__harbor__harbor_get_knowledge',
    tool_input: { taskContext: 'learning rate' },
  });

const parse = (stdout: string): Record<string, unknown> =>
  stdout.trim() === '' ? {} : (JSON.parse(stdout) as Record<string, unknown>);

function refused(stdout: string): boolean {
  const inner = parse(stdout).hookSpecificOutput as Record<string, unknown> | undefined;
  return inner?.permissionDecision === 'deny';
}

const posts = (path: string): Record<string, unknown>[] =>
  seen.filter((s) => s.method === 'POST' && s.path === path).map((s) => s.body);
const refreshes = (): number => seen.filter((s) => s.method === 'GET' && s.path === BINDINGS_PATH).length;

function writeConfig(extra: Record<string, unknown>): void {
  writeFileSync(
    join(harborDir, 'synced-origins.json'),
    JSON.stringify({ apiBase, origins: [BOUND], ...extra })
  );
}

const syncedConfig = (): Record<string, unknown> =>
  JSON.parse(readFileSync(join(harborDir, 'synced-origins.json'), 'utf8')) as Record<string, unknown>;

/** The allowlist refresh just ran, so the hook asks nothing for ten minutes. */
function refreshedJustNow(): void {
  writeFileSync(join(harborDir, 'origins-refreshed-at'), '', 'utf8');
}

async function gitRepo(origin: string | null): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'harbor-outside-repo-'));
  extraDirs.push(dir);
  execFileSync('git', ['init', '-q', '-b', 'feat/private-branch-name'], { cwd: dir });
  if (origin !== null) execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: dir });
  return dir;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-outside-home-'));
  folder = await mkdtemp(join(tmpdir(), 'harbor-outside-folder-'));
  harborDir = join(home, '.harbor');
  mkdirSync(harborDir, { recursive: true });
  seen = [];
  bindingRows = [];

  server = createServer((req, res) => {
    void readBody(req).then((text) => {
      const path = req.url ?? '';
      seen.push({
        method: req.method ?? '',
        path,
        body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
      });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && path === BINDINGS_PATH) {
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, data: bindingRows }));
        return;
      }
      if (path === BUNDLE_PATH) {
        res.writeHead(200);
        res.end(JSON.stringify({ block: '- Log every training run to the shared tracker.' }));
        return;
      }
      if (path === EVENTS_PATH) {
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, data: { id: 'row_1', state: 'live' } }));
        return;
      }
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  apiBase = `http://127.0.0.1:${port}/v1`;

  // Signed in: the refresh needs `auth.json`, and every request needs the bearer.
  writeFileSync(
    join(harborDir, 'auth.json'),
    JSON.stringify({ runnerToken: 'runner', workspaceId: 'ws_1', workspaceName: 'Acme', apiUrl: apiBase })
  );
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({ mcpServers: { harbor: { type: 'http', headers: { Authorization: 'Bearer mcp' } } } })
  );
  // Past a new install's first sessions, and no background guardrail fetch.
  writeFileSync(join(harborDir, 'sessions-seen'), '3\n');
  writeFileSync(join(harborDir, 'guardrails-refreshed-at'), '', 'utf8');
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(home, { recursive: true, force: true });
  await rm(folder, { recursive: true, force: true });
  for (const dir of extraDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('a folder with no git remote, when the workspace sends such work to a Space', () => {
  beforeEach(() => {
    writeConfig({ origins: [BOUND, OUTSIDE], outsideReposSpace: 'Research' });
    refreshedJustNow();
  });

  it('recalls from that Space under the reserved key, and sends no folder', async () => {
    const out = parse(await prompt('s-on'));

    const [bundle] = posts(BUNDLE_PATH);
    expect(bundle?.originUrl).toBe(OUTSIDE);
    expect(bundle).not.toHaveProperty('cwd');
    // The folder's own name, so a symlinked tmpdir (`/var` → `/private/var`) cannot hide it.
    expect(JSON.stringify(bundle)).not.toContain(basename(folder));
    expect(JSON.stringify(out.hookSpecificOutput)).toContain('Log every training run');
  });

  it('tells the person once per machine where the work goes, and how to stop it', async () => {
    expect(parse(await prompt('s-first')).systemMessage).toBe(ON_LINE);

    const elsewhere = await mkdtemp(join(tmpdir(), 'harbor-outside-other-'));
    extraDirs.push(elsewhere);
    expect(parse(await prompt('s-second', elsewhere))).not.toHaveProperty('systemMessage');
  });

  it('names no Space it was never told', async () => {
    writeConfig({ origins: [BOUND, OUTSIDE] });

    expect(parse(await prompt('s-unnamed')).systemMessage).toContain(
      'your agent uses the Space you chose for work outside a repo.'
    );
  });

  it('counts a git repo with no remote, and keeps its branch and its path on the machine', async () => {
    const noRemote = await gitRepo(null);
    await prompt('s-git', noRemote);

    expect(posts(BUNDLE_PATH)[0]?.originUrl).toBe(OUTSIDE);
    const [event] = posts(EVENTS_PATH);
    expect(event?.repo).toBe(OUTSIDE);
    expect(event).not.toHaveProperty('branch');
    // No checkout registered, so the daily job never writes a project entry for it.
    expect(existsSync(join(harborDir, 'repos.json'))).toBe(false);
  });

  it("lets the agent call Harbor's own tools", async () => {
    expect(refused(await harborTool('s-tools'))).toBe(false);
  });

  it('names an edited file below the folder, never the path to it', async () => {
    mkdirSync(join(folder, 'train'), { recursive: true });
    await runHook(TOOL, {
      session_id: 's-edit',
      cwd: folder,
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: {
        file_path: join(folder, 'train', 'schedule.py'),
        new_string: 'warmup_steps = 500\ncosine_decay(learning_rate)',
      },
    });

    const [pull] = posts(BUNDLE_PATH);
    expect(pull?.toolPath).toBe('train/schedule.py');
    expect(pull?.originUrl).toBe(OUTSIDE);
    expect(pull).not.toHaveProperty('cwd');
    expect(JSON.stringify(pull)).not.toContain(basename(folder));
  });

  it('runs the capture pass at the end of a turn that did work here', async () => {
    const transcript = join(folder, 'transcript.jsonl');
    writeFileSync(
      transcript,
      `${JSON.stringify({
        message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: join(folder, 'notes.md') } }] },
      })}\n`
    );

    const out = parse(await runHook(CAPTURE, { session_id: 's-capture', cwd: folder, transcript_path: transcript }));

    expect(out.decision).toBe('block');
    expect(existsSync(join(harborDir, 'capture', 's-capture.json'))).toBe(true);
  });

  it('goes quiet everywhere after `harbor off` here', async () => {
    writeConfig({
      origins: [BOUND, OUTSIDE],
      outsideReposSpace: 'Research',
      pause: { repos: { [OUTSIDE]: 'off' } },
    });

    expect(await prompt('s-paused')).toBe('');
    expect(posts(BUNDLE_PATH)).toEqual([]);
    expect(refused(await harborTool('s-paused'))).toBe(true);
  });
});

describe('a folder with no git remote, when the workspace sends such work nowhere', () => {
  beforeEach(() => {
    writeConfig({});
    refreshedJustNow();
  });

  it('tells the person once per machine, and gives the agent and the server nothing', async () => {
    const first = parse(await prompt('s-off-1'));
    expect(first.systemMessage).toBe(OFF_LINE);
    expect(first).not.toHaveProperty('hookSpecificOutput');

    const elsewhere = await mkdtemp(join(tmpdir(), 'harbor-outside-other-'));
    extraDirs.push(elsewhere);
    expect(await prompt('s-off-2', elsewhere)).toBe('');
    expect(posts(BUNDLE_PATH)).toEqual([]);
    expect(posts(EVENTS_PATH)).toEqual([]);
  });

  it("refuses Harbor's own tools", async () => {
    expect(refused(await harborTool('s-off-tools'))).toBe(true);
  });

  it('forces no capture pass', async () => {
    const transcript = join(folder, 'transcript.jsonl');
    writeFileSync(
      transcript,
      `${JSON.stringify({
        message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: join(folder, 'notes.md') } }] },
      })}\n`
    );

    const out = await runHook(CAPTURE, { session_id: 's-off-capture', cwd: folder, transcript_path: transcript });

    expect(parse(out)).not.toHaveProperty('decision');
    expect(existsSync(join(harborDir, 'capture', 's-off-capture.json'))).toBe(false);
  });
});

describe('a repo with a remote that nobody bound', () => {
  it('stays off with the reserved key on the allowlist', async () => {
    writeConfig({ origins: [BOUND, OUTSIDE], outsideReposSpace: 'Research' });
    refreshedJustNow();
    const stranger = await gitRepo(STRANGER);

    expect(parse(await prompt('s-stranger', stranger)).systemMessage).toBe(OFF_HERE_REPO);
    expect(posts(BUNDLE_PATH)).toEqual([]);
    expect(refused(await harborTool('s-stranger', stranger))).toBe(true);
  });
});

describe('a workspace switch reaches the machine without `harbor init`', () => {
  it('turned on: the refresh adds the key, names the Space, and the folder is on', async () => {
    writeConfig({});
    bindingRows = [
      { id: 'b1', originUrl: BOUND, space: { id: 'p1', name: 'API' } },
      { id: 'b2', originUrl: OUTSIDE, outsideRepos: true, space: { id: 'p2', name: 'Research' } },
    ];

    const out = parse(await prompt('s-turned-on'));

    expect(refreshes()).toBe(1);
    expect(posts(BUNDLE_PATH)[0]?.originUrl).toBe(OUTSIDE);
    expect(out.systemMessage).toBe(ON_LINE);
    expect(syncedConfig()).toMatchObject({ origins: [BOUND, OUTSIDE], outsideReposSpace: 'Research' });
    // The tool hook reads the file the refresh wrote, with no request of its own.
    expect(refused(await harborTool('s-turned-on'))).toBe(false);

    // Rate-limited: the next prompt asks nothing.
    await prompt('s-turned-on');
    expect(refreshes()).toBe(1);
  });

  it('names the Space from a server before 0.7.0, which calls it `project`', async () => {
    writeConfig({});
    bindingRows = [{ id: 'b2', originUrl: OUTSIDE, outsideRepos: true, project: { id: 'p2', name: 'Research' } }];

    await prompt('s-old-server');

    expect(syncedConfig()).toMatchObject({ origins: [OUTSIDE], outsideReposSpace: 'Research' });
  });

  it('turned off: the refresh takes the key away, even when no repo is bound', async () => {
    writeConfig({ origins: [OUTSIDE], outsideReposSpace: 'Research' });
    bindingRows = [];

    expect(parse(await prompt('s-turned-off')).systemMessage).toBe(OFF_LINE);

    expect(refreshes()).toBe(1);
    expect(posts(BUNDLE_PATH)).toEqual([]);
    const config = syncedConfig();
    expect(config.origins).toEqual([]);
    expect(config).not.toHaveProperty('outsideReposSpace');
    expect(refused(await harborTool('s-turned-off'))).toBe(true);
  });

  it('keeps a pause the person set through the refresh', async () => {
    writeConfig({ origins: [OUTSIDE], pause: { repos: { [OUTSIDE]: 'off' } } });
    bindingRows = [{ id: 'b2', originUrl: OUTSIDE, project: { id: 'p2', name: 'Research' } }];

    expect(await prompt('s-kept-pause')).toBe('');

    expect(posts(BUNDLE_PATH)).toEqual([]);
    expect(syncedConfig().pause).toEqual({ repos: { [OUTSIDE]: 'off' } });
  });
});

describe('the home folder itself', () => {
  const stopIn = (cwd: string, sessionId: string): Promise<string> => {
    const transcript = join(cwd, `${sessionId}.jsonl`);
    writeFileSync(
      transcript,
      `${JSON.stringify({
        message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: join(cwd, 'notes.md') } }] },
      })}\n`
    );
    return runHook(CAPTURE, { session_id: sessionId, cwd, transcript_path: transcript });
  };

  it('stays off with the key on: sends nothing, not even the refresh, and says nothing', async () => {
    // No refresh stamp: a folder with no remote would ask the server right now.
    writeConfig({ origins: [BOUND, OUTSIDE], outsideReposSpace: 'Research' });

    expect(await prompt('s-home', home)).toBe('');
    expect(refused(await harborTool('s-home', home))).toBe(true);
    expect(parse(await stopIn(home, 's-home'))).not.toHaveProperty('decision');

    expect(seen).toEqual([]);
    expect(existsSync(join(harborDir, 'capture', 's-home.json'))).toBe(false);
  });

  // macOS folders ignore case, so `cd /users/me` is home too. A plain `realpathSync`
  // kept the typed case and missed it; `.native` returns the real one. Linux CI has
  // no such second spelling, so there the case does not arise and is skipped.
  it('stays off when the home folder is typed in another case', async (ctx) => {
    const shouted = home.toUpperCase();
    if (shouted === home || !existsSync(shouted)) ctx.skip();
    writeConfig({ origins: [BOUND, OUTSIDE], outsideReposSpace: 'Research' });

    expect(await prompt('s-home-case', shouted)).toBe('');
    expect(refused(await harborTool('s-home-case', shouted))).toBe(true);
    expect(seen).toEqual([]);
  });

  it('uses up no notice, so the first real scratch folder is still told', async () => {
    writeConfig({ origins: [BOUND, OUTSIDE], outsideReposSpace: 'Research' });
    refreshedJustNow();

    await prompt('s-home-first', home);
    expect(existsSync(join(harborDir, 'off-repos-noticed.json'))).toBe(false);
    expect(parse(await prompt('s-scratch', folder)).systemMessage).toBe(ON_LINE);
  });

  it('says nothing either when the workspace sends such work nowhere', async () => {
    writeConfig({});
    refreshedJustNow();

    expect(await prompt('s-home-off', home)).toBe('');
    expect(existsSync(join(harborDir, 'off-repos-noticed.json'))).toBe(false);
  });

  it('turns a folder inside it on', async () => {
    writeConfig({ origins: [BOUND, OUTSIDE], outsideReposSpace: 'Research' });
    refreshedJustNow();
    const experiments = join(home, 'experiments');
    mkdirSync(experiments);

    await prompt('s-inside', experiments);

    expect(posts(BUNDLE_PATH)[0]?.originUrl).toBe(OUTSIDE);
    expect(refused(await harborTool('s-inside', experiments))).toBe(false);
  });

  it('keys a dotfiles repo at home on its own origin, as any repo', async () => {
    execFileSync('git', ['init', '-q'], { cwd: home });
    execFileSync('git', ['remote', 'add', 'origin', BOUND], { cwd: home });
    writeConfig({ origins: [BOUND, OUTSIDE], outsideReposSpace: 'Research' });
    refreshedJustNow();

    await prompt('s-dotfiles', home);

    const [bundle] = posts(BUNDLE_PATH);
    expect(bundle?.originUrl).toBe(BOUND);
    expect(refused(await harborTool('s-dotfiles', home))).toBe(false);
  });
});
