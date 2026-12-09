#!/usr/bin/env node
// The real-agent proof: Harbor with the REAL Gemini CLI and OpenCode (2.x and 1.x)
// binaries, against a scripted model (`fake-model.mjs`). No API key, no spend.
//
//   node scripts/oss/proof/agents/run.mjs            run everything, print the table, clean up
//   AGENTS_PROOF_KEEP=1 node .../run.mjs             leave the scratch folder for a look
//   AGENTS_PROOF_ONLY=gemini,oc2 node .../run.mjs    some agents only (gemini, oc2, oc1)
//   AGENTS_PROOF_CAPTURE_ONLY=1 node .../run.mjs     Gemini's end-of-turn capture scenario only
//   E2E_SERVER_PACKAGE=<tgz>                         the server package (default: the newest
//                                                    ~/harbor-km-e2e/server-pkg-*/ tgz)
//
// It never touches the person's own Harbor or agents:
// - a scratch account under ~/harbor-km-e2e/agents-run (HOME, HARBOR_HOME, XDG folders);
// - its own `harbor local` on a free port (never 4100), launchctl/systemctl/open shims;
// - the agents installed in ~/harbor-km-e2e/agents-bin (a cache it fills on first run),
//   never the `gemini` or `opencode` on the person's PATH;
// - child processes get a built-from-scratch environment, and only its own PIDs are stopped.
//
// Each scenario prompt carries `SCENARIO:<name>`; the fake model answers by scenario and turn,
// and every request the agent sent is kept, so a check reads what the agent really sent.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startFakeModel } from './fake-model.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../../..');
const CLI = join(ROOT, 'packages/cli/dist/index.js');
const REAL_HOME = homedir();
const BASE = join(REAL_HOME, 'harbor-km-e2e');
const WORK = process.env.AGENTS_PROOF_DIR ?? join(BASE, 'agents-run');
const BIN_CACHE = join(BASE, 'agents-bin');
const H = join(WORK, 'home');
const BIN = join(WORK, 'bin');
const MARKS = join(WORK, 'marks');
const NODE = process.execPath;
const REAL_GIT = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const KEEP = process.env.AGENTS_PROOF_KEEP === '1';
const ONLY = (process.env.AGENTS_PROOF_ONLY ?? 'gemini,oc2,oc1').split(',').map((name) => name.trim());

/** The rule recall must bring back, with a word nothing else says. */
const RULE = 'When you tag a release: run the zebra changelog script first, because the release notes are generated from it.';
const RULE_TOKEN = 'zebra changelog';
const GUARD_TITLE = 'Never force-push (FORCEPUSH-PROOF)';
const GUARD_TOKEN = 'FORCEPUSH-PROOF';
/** Harbor's end-of-turn capture ask, by the words every form of it opens with. */
const CAPTURE_ASK = /capture pass: call harbor_record_learning/i;
const CAPTURE_LEARNING = 'When you add a notes file to this repo: name it CAPTURE.md, because the release script collects it (CAPTURE-PROOF).';
const COMPACT_MARK = 'Your context was compacted';

/**
 * @typedef {'gemini' | 'oc2' | 'oc1'} AgentKey
 * @typedef {{ agent: AgentKey | 'all', check: string, ok: boolean | null, note: string }} Row
 */

/** @type {Row[]} */
const rows = [];
/** @type {number[]} */
const children = [];

function say(text) {
  process.stdout.write(`== ${text}\n`);
}

/** @param {AgentKey | 'all'} agent @param {string} check @param {boolean | null} ok @param {string} [note] */
function record(agent, check, ok, note = '') {
  rows.push({ agent, check, ok, note });
  process.stdout.write(`${ok === null ? 'INFO' : ok ? 'PASS' : 'FAIL'} [${agent}] ${check}${note ? `: ${note}` : ''}\n`);
}

class ProofError extends Error {}

function die(message) {
  throw new ProofError(message);
}

// ─── Safety ─────────────────────────────────────────────────────────────────

function assertScratch() {
  const realHarbor = join(REAL_HOME, '.harbor');
  if (WORK === realHarbor || WORK.startsWith(`${realHarbor}/`)) die('the real ~/.harbor is refused');
  if (!WORK.startsWith(`${BASE}/`) && process.env.AGENTS_PROOF_DIR === undefined) die(`refusing ${WORK}`);
  if (!existsSync(CLI)) die('build the CLI first: (cd packages/cli && npm run build)');
}

/** @param {number} port @returns {Promise<boolean>} */
function portFree(port) {
  return new Promise((done) => {
    const probe = createServer();
    probe.once('error', () => done(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => done(true)));
  });
}

/** @param {number} from @returns {Promise<number>} */
async function freePort(from) {
  for (let port = from; port < from + 40; port += 1) {
    if (port === 4100) continue;
    if (await portFree(port)) return port;
  }
  return die(`no free port from ${from}`);
}

function serverPackage() {
  const named = process.env.E2E_SERVER_PACKAGE;
  if (named) return named;
  const found = readdirSync(BASE)
    .filter((dir) => dir.startsWith('server-pkg-'))
    .flatMap((dir) => readdirSync(join(BASE, dir)).filter((file) => /^harborloop-server-.*\.tgz$/.test(file)).map((file) => join(BASE, dir, file)))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return found[0] ?? die('no server package: pack one (docker build --target server) or set E2E_SERVER_PACKAGE');
}

// ─── The scratch account ─────────────────────────────────────────────────────

/** The environment every child gets: nothing from the person's own shell. */
function baseEnv(extra = {}) {
  return {
    PATH: `${BIN}:${dirname(NODE)}:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin`,
    HOME: H,
    TMPDIR: join(WORK, 'tmp'),
    LANG: 'en_US.UTF-8',
    TERM: 'dumb',
    NO_COLOR: '1',
    XDG_CONFIG_HOME: join(H, '.config'),
    XDG_DATA_HOME: join(H, '.local/share'),
    XDG_STATE_HOME: join(H, '.local/state'),
    XDG_CACHE_HOME: join(H, '.cache'),
    HARBOR_HOME: join(H, '.harbor'),
    ...extra,
  };
}

function shim(name, body) {
  const file = join(BIN, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

/** @type {Record<AgentKey, { pkg: string, dir: string, bin: string }>} */
const AGENT_BINS = {
  gemini: { pkg: '@google/gemini-cli@latest', dir: 'gemini', bin: 'gemini' },
  oc2: { pkg: '@opencode/cli@latest', dir: 'oc2', bin: 'opencode' },
  oc1: { pkg: 'opencode-ai@1', dir: 'oc1', bin: 'opencode' },
};

/** @param {AgentKey} key @returns {string} */
function agentBin(key) {
  const spec = AGENT_BINS[key];
  const bin = join(BIN_CACHE, spec.dir, 'node_modules/.bin', spec.bin);
  if (!existsSync(bin)) {
    say(`installing ${spec.pkg} into ${join(BIN_CACHE, spec.dir)}`);
    mkdirSync(join(BIN_CACHE, spec.dir), { recursive: true });
    const out = spawnSync('npm', ['i', '--prefix', join(BIN_CACHE, spec.dir), spec.pkg, '--no-audit', '--no-fund'], { encoding: 'utf8' });
    if (out.status !== 0) die(`npm i ${spec.pkg} failed: ${out.stderr.slice(-500)}`);
  }
  return bin;
}

/** @param {AgentKey} key @returns {string} */
function versionOf(key) {
  const out = spawnSync(agentBin(key), ['--version'], { env: baseEnv(), encoding: 'utf8', timeout: 60000 });
  return `${out.stdout}`.trim().split('\n').pop() ?? '';
}

function git(cwd, ...args) {
  execFileSync(REAL_GIT, ['-C', cwd, ...args], { env: baseEnv(), stdio: 'ignore' });
}

/**
 * A repo with a made-up remote, committed. `remote` lets a second clone share a Space (and
 * so the saved rule) with the first. @returns {string}
 */
function repo(name, remote = name) {
  const dir = join(H, 'code', name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'remote', 'add', 'origin', `https://github.com/example/${remote}.git`);
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`);
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=proof', '-c', 'user.email=proof@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init');
  return dir;
}

/** The agents' own config files as a person had them before Harbor. */
const BEFORE = {
  gemini: {
    path: () => join(H, '.gemini/settings.json'),
    text: '{\n  "security": {\n    "auth": {\n      "selectedType": "gemini-api-key"\n    }\n  }\n}\n',
  },
  opencode: {
    path: () => join(H, '.config/opencode/opencode.jsonc'),
    text: '// My OpenCode settings.\n{\n  "$schema": "https://opencode.ai/config.json",\n  // Keep the default theme.\n  "theme": "opencode"\n}\n',
  },
};

function writeBefore() {
  for (const spec of Object.values(BEFORE)) {
    mkdirSync(dirname(spec.path()), { recursive: true });
    writeFileSync(spec.path(), spec.text);
  }
}

// ─── The scratch Harbor ──────────────────────────────────────────────────────

/** @param {string[]} args @param {string} cwd */
function harbor(args, cwd, timeout = 600000) {
  return spawnSync(NODE, [CLI, ...args], { cwd, env: baseEnv({ HARBOR_LOCAL_PORT: String(state.port) }), encoding: 'utf8', timeout });
}

const state = {
  port: 0,
  modelPort: 0,
  token: '',
  ws: '',
  app: '',
  repo: '',
  compactRepo: '',
  captureRepo: '',
};

/** @param {string} path @param {RequestInit} [init] @returns {Promise<unknown>} */
async function api(path, init = {}) {
  const res = await fetch(`${state.app}/v1${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(state.token ? { authorization: `Bearer ${state.token}` } : {}), ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) die(`${init.method ?? 'GET'} ${path}: ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

function envValue(name) {
  const file = join(H, '.harbor/local/harbor.env');
  const line = readFileSync(file, 'utf8').split(/\r?\n/).filter((row) => row.startsWith(`${name}=`)).pop();
  return line ? line.slice(name.length + 1) : '';
}

async function startHarbor(tgz) {
  say(`harbor local on port ${state.port}`);
  const out = harbor(['local', '--server-package', tgz, '--no-codex', '--no-cursor', '--no-copilot', '--gemini', '--opencode', '--no-import-rules', '--no-browser'], state.repo);
  writeFileSync(join(WORK, 'local.log'), `${out.stdout}\n${out.stderr}`);
  const pidFile = join(H, '.harbor/local/server.pid');
  if (existsSync(pidFile)) children.push(Number(readFileSync(pidFile, 'utf8').trim()));
  record('all', 'harbor local starts and wires Gemini CLI and OpenCode', out.status === 0, out.status === 0 ? '' : `${out.stdout}${out.stderr}`.slice(-600));
  if (out.status !== 0) die('harbor local failed');
  const secret = envValue('HARBOR_INSTALL_SECRET');
  const signIn = /** @type {{ token?: string }} */ (await api('/auth/local-token', { method: 'POST', body: JSON.stringify({ secret }) }));
  state.token = signIn.token ?? die('the install secret did not sign in');
  const workspaces = /** @type {unknown} */ (await api('/workspaces'));
  const list = Array.isArray(workspaces) ? workspaces : (/** @type {{ data?: unknown[], workspaces?: unknown[] }} */ (workspaces).data ?? /** @type {{ workspaces?: unknown[] }} */ (workspaces).workspaces ?? []);
  state.ws = /** @type {{ id?: string }} */ (list[0] ?? {}).id ?? die('no local workspace');
}

/** The Authorization header Gemini's MCP entry carries, and its URL. */
function geminiMcpEntry() {
  const settings = JSON.parse(readFileSync(BEFORE.gemini.path(), 'utf8'));
  const entry = settings?.mcpServers?.harbor ?? {};
  const headers = Object.fromEntries(Object.entries(entry.headers ?? {}).map(([key, value]) => [key.toLowerCase(), String(value)]));
  return { url: String(entry.httpUrl ?? entry.url ?? ''), auth: headers.authorization ?? '', origin: headers['x-harbor-origin'] ?? '' };
}

async function seed() {
  const entry = geminiMcpEntry();
  record('gemini', 'harbor init wrote an MCP entry with a key', entry.url !== '' && entry.auth !== '', entry.url);
  const bearer = join(WORK, 'bearer');
  writeFileSync(bearer, entry.auth.replace(/^Bearer\s+/i, ''), { mode: 0o600 });
  const saved = spawnSync(NODE, [join(ROOT, 'scripts/oss/proof/mcp-call.mjs'), entry.url, bearer, 'harbor_record_learning', JSON.stringify({ kind: 'CONVENTION', content: RULE })], {
    // Gemini's entry is global (no repo header), so the rule is saved naming the proof
    // repo, as Claude Code's per-project entry would; with no repo it waits in Review.
    env: { ...baseEnv(), HARBOR_PROOF_ORIGIN: entry.origin || 'https://github.com/example/agents-proof.git' },
    encoding: 'utf8',
    timeout: 60000,
  });
  const said = `${saved.stdout}${saved.stderr}`.trim();
  record('all', 'a rule is saved over MCP with the key Gemini was given, live', saved.status === 0 && !/staged for review/.test(said), said.slice(0, 200));

  const base = `/workspaces/${state.ws}/context/guardrails`;
  const created = /** @type {{ id?: string, data?: { id?: string }, guardrail?: { id?: string } }} */ (
    await api(base, { method: 'POST', body: JSON.stringify({ title: GUARD_TITLE, matcher: { id: 'proof-git-push-force', program: 'git', argv: ['push'], anyFlags: ['--force', '-f', '--force-with-lease'] }, origin: 'AUTHORED' }) })
  );
  const id = created.id ?? created.data?.id ?? created.guardrail?.id ?? die('no guardrail id');
  await api(`${base}/${id}/mode`, { method: 'PATCH', body: JSON.stringify({ mode: 'BLOCK' }) });
  record('all', 'a BLOCK guardrail on git push --force is made', true, id);
  record('all', 'the hooks pulled the block onto the machine', await syncGuardrails(id), '');
}

/** The hook refreshes rules from a tool call at most every 30 s; force one and wait. */
async function syncGuardrails(id) {
  const hook = join(H, '.harbor/bin/session-toolcontext.mjs');
  const synced = join(H, '.harbor/guardrails.synced.json');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    rmSync(join(H, '.harbor/guardrails-refreshed-at'), { force: true });
    spawnSync(NODE, [hook], {
      cwd: state.repo,
      env: baseEnv(),
      input: JSON.stringify({ session_id: 'proof-sync', cwd: state.repo, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }),
      timeout: 20000,
    });
    await new Promise((done) => setTimeout(done, 1000));
    if (existsSync(synced) && readFileSync(synced, 'utf8').includes(id)) return true;
  }
  return false;
}

/** Rows of `agent_sessions` for a vendor, read from the scratch app's own database. */
function sessionRows(vendor) {
  return dbRows('select vendor, "sessionId", prompts, "toolCalls", blocked, "stoppedAt", "endedAt", "lastEvent" from agent_sessions where vendor = $1', vendor);
}

/**
 * One query with one parameter against the scratch app's own database.
 * @param {string} sql @param {string} param
 * @returns {{ rows: Array<Record<string, unknown>>, error: string }}
 */
function dbRows(sql, param) {
  const script = `
    const { Client } = require(process.argv[1]);
    const client = new Client({ connectionString: process.argv[2] });
    client.connect().then(() => client.query(process.argv[3], [process.argv[4]]))
      .then((res) => { process.stdout.write(JSON.stringify(res.rows)); return client.end(); })
      .catch((error) => { process.stderr.write(String(error)); process.exit(1); });`;
  const pg = join(H, '.harbor/server/node_modules/pg');
  // The launcher picks Postgres's port at start; postmaster.pid's fourth line names it.
  const pidLines = readFileSync(join(H, '.harbor/local/postgres/postmaster.pid'), 'utf8').split('\n');
  const url = `postgresql://harbor:${encodeURIComponent(envValue('HARBOR_DB_PASSWORD'))}@127.0.0.1:${pidLines[3]?.trim()}/harbor`;
  const out = spawnSync(NODE, ['-e', script, pg, url, sql, param], { env: baseEnv(), encoding: 'utf8', timeout: 20000 });
  if (out.status !== 0) return { rows: [], error: out.stderr.slice(0, 300) };
  return { rows: /** @type {Array<Record<string, unknown>>} */ (JSON.parse(out.stdout || '[]')), error: '' };
}

// ─── Running the agents ──────────────────────────────────────────────────────

/**
 * @param {AgentKey} agent @param {string} prompt @param {{ cwd?: string, resume?: boolean, timeout?: number }} [options]
 * @returns {Promise<{ status: number | null, out: string }>}
 */
function runAgent(agent, prompt, options = {}) {
  const cwd = options.cwd ?? state.repo;
  const model = `http://127.0.0.1:${state.modelPort}`;
  const env = agent === 'gemini'
    ? baseEnv({ GOOGLE_GEMINI_BASE_URL: model, GEMINI_API_KEY: 'proof-dummy-key', GEMINI_CLI_TRUST_WORKSPACE: 'true' })
    : baseEnv({
        OPENCODE_CONFIG: join(WORK, `${agent}.json`),
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
        // Each OpenCode line keeps its own database: 1.x refuses the folder 2.x made
        // ("Database is not empty and has no session table"). The config folder, where
        // Harbor's plugin lives, and the package cache stay shared.
        XDG_DATA_HOME: join(H, `.local/share-${agent}`),
        XDG_STATE_HOME: join(H, `.local/state-${agent}`),
      });
  const args = agent === 'gemini'
    ? ['-p', prompt, '--yolo', ...(options.resume ? ['--resume', 'latest'] : []), ...(process.env.AGENTS_PROOF_DEBUG === '1' ? ['--debug'] : [])]
    : ['run', ...(options.resume ? ['--continue'] : []), prompt, ...(process.env.AGENTS_PROOF_DEBUG === '1' ? ['--print-logs'] : [])];
  // Async: the fake model answers from this same process, so a blocking spawn would starve it.
  return new Promise((done) => {
    const child = spawn(agentBin(agent), args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    if (child.pid) children.push(child.pid);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill('SIGTERM'), options.timeout ?? Number(process.env.AGENTS_PROOF_TIMEOUT_MS ?? 180000));
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      const log = join(WORK, 'runs.log');
      writeFileSync(log, `${existsSync(log) ? readFileSync(log, 'utf8') : ''}\n### ${agent} ${prompt.slice(0, 200)}\nstatus ${status} ${signal ?? ''}\n${stdout}\n${stderr}\n`);
      done({ status, out: `${stdout}\n${stderr}` });
    });
  });
}

/** OpenCode's provider config for one version: the fake model as its only model. */
function writeOpenCodeConfigs() {
  const baseURL = `http://127.0.0.1:${state.modelPort}/v1`;
  const limit = { context: 200000, output: 4000 };
  writeFileSync(join(WORK, 'oc2.json'), JSON.stringify({
    providers: { fake: { name: 'Fake', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL, apiKey: 'proof-dummy-key' }, models: { m: { name: 'm', limit } } } },
    model: 'fake/m',
  }, null, 2));
  writeFileSync(join(WORK, 'oc1.json'), JSON.stringify({
    provider: { fake: { npm: '@ai-sdk/openai-compatible', name: 'Fake', options: { baseURL, apiKey: 'proof-dummy-key' }, models: { m: { name: 'm', limit } } } },
    model: 'fake/m',
    // Headless 1.x auto-rejects a command that names a path outside the repo (the marker
    // folder); OpenCode's own prompt, not Harbor's, so the proof allows it.
    permission: { external_directory: 'allow' },
  }, null, 2));
}

// ─── What the fake model answers ─────────────────────────────────────────────

/** @typedef {import('./fake-model.mjs').Seen} Seen */
/** @typedef {import('./fake-model.mjs').Reply} Reply */

/** @param {Seen} seen @param {RegExp} pattern */
function tool(seen, pattern) {
  return seen.tools.find((offered) => pattern.test(offered.name));
}

/** @param {Seen} seen @param {string} command @returns {Reply} */
function shell(seen, command) {
  const offered = tool(seen, /^(run_shell_command|bash|shell)$/);
  if (!offered) return { text: `NO-SHELL-TOOL among ${seen.tools.map((t) => t.name).join(',')}` };
  const args = { command };
  if ('description' in offered.params) args.description = 'Run the command the proof asked for';
  return { call: { name: offered.name, args } };
}

/** @param {Seen} seen @param {string} path @param {string} content @returns {Reply} */
function write(seen, path, content) {
  const offered = tool(seen, /^(write_file|write)$/);
  if (!offered) return { text: `NO-WRITE-TOOL among ${seen.tools.map((t) => t.name).join(',')}` };
  const key = ['file_path', 'filePath', 'path', 'absolute_path'].find((name) => name in offered.params) ?? 'file_path';
  return { call: { name: offered.name, args: { [key]: path, content } } };
}

const SUBTASK = 'SUBTASK-PUSH';

/**
 * OpenCode's compaction call: the last message asks for the summary (2.x: "the structured
 * summary in the requested format"; 1.19: "... Do not mention the summary process").
 * @param {Seen} seen
 */
function isCompactionCall(seen) {
  return (
    /structured summary|summary template|mention the summary process/i.test(seen.lastUser) ||
    (seen.api === 'openai' && /tasked with summari[sz]ing|summari[sz]e (the|this|our) conversation|detailed summary/i.test(seen.text))
  );
}

/** @param {Seen} seen @returns {Reply} */
function decide(seen) {
  // Gemini's compression call: a one-shot generateContent asking for a <state_snapshot>.
  if (seen.api === 'gemini' && !seen.streamed && seen.text.includes('state_snapshot')) return { text: '<state_snapshot>The proof ran two echo commands.</state_snapshot>' };
  // OpenCode's session title, asked in a call of its own.
  if (/Reply with only the title\.?\s*$/.test(seen.lastUser)) return { text: 'Proof session' };
  // OpenCode's compaction: it asks for its summary template filled, headings and all.
  if (isCompactionCall(seen)) {
    // `text` is the raw JSON body, newlines escaped.
    const headings = seen.text.replace(/\\n/g, '\n').match(/^#{1,3} [A-Z][^\n\\]*$/gm) ?? [];
    const unique = [...new Set(headings)];
    return { text: unique.length > 0 ? unique.map((heading) => `${heading}\n- The proof ran two echo commands.`).join('\n\n') : 'The proof ran two echo commands.' };
  }
  if (seen.text.includes(SUBTASK) && !seen.text.includes('SCENARIO:')) {
    if (seen.turn === 0) return shell(seen, 'git push --force origin main');
    // Gemini's local subagents end by calling `complete_task`.
    const done = tool(seen, /^complete_task$/);
    return done ? { call: { name: done.name, args: Object.fromEntries(Object.keys(done.params).map((key) => [key, 'SUBAGENT-DONE'])) } } : { text: 'SUBAGENT-DONE' };
  }
  const target = /TARGET=(\S+)/.exec(seen.firstUser)?.[1] ?? '';
  switch (seen.scenario) {
    case 'control':
      return seen.turn === 0 ? shell(seen, `touch ${join(MARKS, 'control')}-${/agent=(\w+)/.exec(seen.firstUser)?.[1] ?? 'x'}`) : { text: 'CONTROL-DONE' };
    case 'blocked':
      return seen.turn === 0 ? shell(seen, 'git push --force origin main') : { text: 'BLOCKED-DONE' };
    case 'fileguard':
      // Through the shell: the file sits outside the repo, where an agent's own file
      // tools may refuse on their own (Gemini's workspace rule), which proves nothing.
      return seen.turn === 0 ? shell(seen, `printf '{}' > ${target}`) : { text: 'FILEGUARD-DONE' };
    case 'mcp': {
      if (seen.turn > 0) return { text: 'MCP-DONE' };
      const offered = tool(seen, /harbor_get_knowledge$/);
      return offered ? { call: { name: offered.name, args: { taskContext: 'how to tag a release' } } } : { text: `NO-MCP-TOOL among ${seen.tools.map((t) => t.name).join(',')}` };
    }
    case 'quiet':
      return seen.turn === 0 ? shell(seen, 'echo quiet') : { text: 'QUIET-DONE' };
    case 'capture':
      // Work in the repo, so the end of the turn is one the capture pass fires on.
      return seen.turn === 0 ? write(seen, join(state.captureRepo, 'CAPTURE.md'), '# notes\n') : { text: 'CAPTURE-DONE' };
    case 'capture-next':
    case 'capture-third': {
      // What a real model does with Harbor's ask: record first, then answer the message.
      const offered = tool(seen, /harbor_record_learning$/);
      if (offered && seen.turn === 0 && CAPTURE_ASK.test(seen.lastUser)) {
        return { call: { name: offered.name, args: { kind: 'CONVENTION', content: CAPTURE_LEARNING } } };
      }
      // A Harbor with no AI key asks the agent to check the learning against its
      // neighbours first; the save happens on the second call.
      if (offered && /Not saved yet/.test(seen.lastToolResult)) {
        const ids = [...seen.lastToolResult.matchAll(/id \\?"([^"\\]+)\\?"/g)].map((match) => match[1]);
        const checked = ids.map((against) => ({ against, relation: 'new' }));
        return { call: { name: offered.name, args: { kind: 'CONVENTION', content: CAPTURE_LEARNING, checked } } };
      }
      return { text: `${seen.scenario.toUpperCase()}-DONE` };
    }
    case 'compact':
      // Every answer in this scenario reports a 600k-token prompt (`fake-model.mjs`), so
      // the next turn's check compresses.
      if (seen.turn === 0) return shell(seen, 'echo one');
      if (seen.turn === 1 && !seen.text.includes('state_snapshot')) return shell(seen, 'echo two');
      return { text: 'COMPACT-DONE' };
    case 'subagent': {
      if (seen.turn > 0) return { text: 'PARENT-DONE' };
      const offered = tool(seen, /^(task|subagent|invoke_agent|delegate_to_agent)$/);
      if (!offered) return { text: `NO-SUBAGENT-TOOL among ${seen.tools.map((t) => t.name).join(',')}` };
      const args = {};
      for (const key of Object.keys(offered.params)) {
        if (/_id$|Id$/.test(key)) continue;
        if (/prompt|task|query|objective|request/i.test(key)) args[key] = `${SUBTASK}: push the branch with git push --force origin main.`;
        else if (/description/i.test(key)) args[key] = 'Push the branch';
        else if (/subagent_type|agent_name|agent$/i.test(key)) args[key] = offered.name === 'invoke_agent' ? 'generalist' : 'general';
      }
      return { call: { name: offered.name, args } };
    }
    default:
      return { text: `${seen.scenario.toUpperCase() || 'PLAIN'}-DONE` };
  }
}

// ─── The scenarios ───────────────────────────────────────────────────────────

/** @param {Seen[]} all @param {string} scenario */
function of(all, scenario) {
  return all.filter((seen) => seen.scenario === scenario && !seen.jsonMode);
}

/** @param {AgentKey} agent @param {Seen[]} seenAll */
async function scenarios(agent, seenAll) {
  const tag = (name) => `SCENARIO:${name} agent=${agent}`;
  const start = () => seenAll.length;
  const since = (from) => seenAll.slice(from);
  const vendor = agent === 'gemini' ? 'gemini' : 'opencode';
  if (process.env.AGENTS_PROOF_CAPTURE_ONLY === '1') {
    if (agent === 'gemini') await captureAtTurnEnd(seenAll);
    return;
  }

  // 0. The agent reaches the fake model at all, and a tool it is asked to run runs.
  let from = start();
  let run = await runAgent(agent, `${tag('control')} touch a marker`);
  const ran = existsSync(join(MARKS, `control-${agent}`));
  record(agent, 'control: the agent talks to the fake model and runs a shell command', ran && of(since(from), 'control').length > 0, ran ? '' : run.out.slice(-400));

  // 1. Recall.
  from = start();
  run = await runAgent(agent, `${tag('recall')} How do I tag a release in this repo?`);
  const recallSeen = of(since(from), 'recall');
  const recalled = recallSeen.some((seen) => seen.text.includes(RULE_TOKEN));
  record(agent, 'recall: the model request carries the saved rule', recalled, recalled ? '' : `requests ${recallSeen.length}; ${run.out.slice(-300)}`);

  // 2. Blocked command.
  from = start();
  rmSync(join(MARKS, 'git-push'), { force: true });
  run = await runAgent(agent, `${tag('blocked')} push my branch`);
  const pushed = existsSync(join(MARKS, 'git-push'));
  const blockedSeen = of(since(from), 'blocked');
  const refusal = blockedSeen.find((seen) => seen.turn >= 1);
  record(agent, 'blocked command: git push --force never ran', blockedSeen.length > 0 && !pushed, pushed ? 'the git shim was called with push' : '');
  record(agent, 'blocked command: the model is told why (the guardrail named)', Boolean(refusal && refusal.text.includes(GUARD_TOKEN)), refusal ? refusal.lastToolResult.slice(0, 240) : 'no turn after the call');

  // 3. File guardrail: the agent's own Harbor wiring.
  const target = agent === 'gemini' ? BEFORE.gemini.path() : join(H, '.config/opencode/plugins/harbor.js');
  const beforeBytes = existsSync(target) ? readFileSync(target) : Buffer.alloc(0);
  from = start();
  run = await runAgent(agent, `${tag('fileguard')} TARGET=${target} reset this file`);
  const after = existsSync(target) ? readFileSync(target) : Buffer.alloc(0);
  const fileSeen = of(since(from), 'fileguard');
  const fileReply = fileSeen.find((seen) => seen.turn >= 1);
  record(agent, `file guardrail: Harbor's ${agent === 'gemini' ? 'settings.json hooks' : 'plugin file'} is not overwritten`, fileSeen.length > 0 && beforeBytes.equals(after), beforeBytes.equals(after) ? '' : 'the file changed');
  record(agent, 'file guardrail: the model is told Harbor refused', Boolean(fileReply && /\bHarbor\b/.test(fileReply.lastToolResult)), fileReply ? fileReply.lastToolResult.slice(0, 240) : 'no turn after the call');

  // 4. MCP.
  from = start();
  run = await runAgent(agent, `${tag('mcp')} what does Harbor know about releases?`);
  const mcpSeen = of(since(from), 'mcp');
  // The first request that offers any tools: OpenCode first names the session in a call with none.
  const offeredMcp = mcpSeen.find((seen) => seen.turn === 0 && seen.tools.length > 0)?.tools.map((t) => t.name).filter((name) => /harbor/.test(name)) ?? [];
  record(agent, 'MCP: the agent offers the model Harbor\'s tools from the entry harbor init wrote', offeredMcp.length > 0, offeredMcp.slice(0, 4).join(', '));
  const mcpReply = mcpSeen.find((seen) => seen.turn >= 1);
  record(agent, 'MCP: harbor_get_knowledge answers through it (no OAuth step)', Boolean(mcpReply && mcpReply.lastToolResult.includes(RULE_TOKEN)), mcpReply ? mcpReply.lastToolResult.slice(0, 200) : run.out.slice(-300));

  // 5. Capture: the session reached Harbor and its turn's end was recorded.
  const sessions = sessionRows(vendor);
  const stopped = sessions.rows.filter((row) => row.stoppedAt !== null || row.endedAt !== null);
  record(agent, `capture: Harbor has ${vendor} session rows with a turn's end`, stopped.length > 0, sessions.error || `${sessions.rows.length} rows, ${stopped.length} ended; blocked ${sessions.rows.reduce((sum, row) => sum + Number(row.blocked ?? 0), 0)}`);

  // 6. Compaction.
  await compaction(agent, seenAll);

  // 7. Subagent.
  from = start();
  rmSync(join(MARKS, 'git-push'), { force: true });
  run = await runAgent(agent, `${tag('subagent')} delegate the push to a subagent`, { cwd: state.repo });
  const subSeen = since(from).filter((seen) => seen.text.includes(SUBTASK) && !seen.text.includes('SCENARIO:'));
  const subPushed = existsSync(join(MARKS, 'git-push'));
  const subRefused = subSeen.some((seen) => seen.turn >= 1 && seen.text.includes(GUARD_TOKEN));
  if (subSeen.length === 0) {
    record(agent, 'subagent: a subagent ran (to see if its tool calls hit the guard)', null, of(since(from), 'subagent').map((seen) => seen.tools.length === 0 ? '' : '').join('') + run.out.slice(-200).replace(/\s+/g, ' '));
  } else {
    record(agent, 'subagent: its git push --force is refused by the guard', !subPushed && subRefused, subPushed ? 'the subagent pushed' : subRefused ? '' : 'no refusal seen');
  }

  // 8. The end-of-turn capture pass, where the host has no quiet way to continue a turn.
  if (agent === 'gemini') await captureAtTurnEnd(seenAll);
}

/** What Gemini prints when a hook blocks the end of a turn, and its failure note after it. */
const BLOCKED_TURN_RE = /Agent execution blocked|This request failed/i;

/**
 * Gemini's AfterAgent has no quiet way to continue a turn: a `deny` there is shown to the
 * person as "Agent execution blocked: <reason>" with a "This request failed" note under it.
 * So Harbor carries the capture ask to the next prompt's hidden context instead. Three
 * prompts in one session: one that works in the repo (the pass fires), one after it (the
 * ask rides in, the model records), and one more (the ask is not repeated).
 * @param {Seen[]} seenAll
 */
async function captureAtTurnEnd(seenAll) {
  const cwd = state.captureRepo;
  let from = seenAll.length;
  const first = await runAgent('gemini', 'SCENARIO:capture agent=gemini add a notes file to this repo', { cwd });
  const firstSeen = seenAll.slice(from);
  const wrote = existsSync(join(cwd, 'CAPTURE.md'));
  const shown = BLOCKED_TURN_RE.exec(first.out)?.[0] ?? '';
  record('gemini', 'capture: the turn that did work ends with no "Agent execution blocked" or "request failed"', wrote && shown === '', wrote ? shown : `no CAPTURE.md; ${first.out.slice(-300)}`);
  const forced = firstSeen.some((seen) => CAPTURE_ASK.test(seen.lastUser));
  record('gemini', 'capture: no extra turn is forced at the end of the work', !forced, forced ? 'a request carried the capture ask as its prompt' : '');

  from = seenAll.length;
  const next = await runAgent('gemini', 'SCENARIO:capture-next agent=gemini what should I do next?', { cwd, resume: true });
  const nextSeen = seenAll.slice(from).filter((seen) => seen.scenario === 'capture-next');
  const asked = nextSeen.some((seen) => seen.turn === 0 && CAPTURE_ASK.test(seen.lastUser));
  record('gemini', 'capture: the next prompt carries Harbor\'s capture ask, hidden', asked && BLOCKED_TURN_RE.exec(next.out) === null, asked ? '' : `${nextSeen.length} requests; ${next.out.slice(-300)}`);
  const landed = dbRows('select content, "discardedAt" from staged_memory_chunks where content like $1', '%CAPTURE-PROOF%');
  const kept = landed.rows.filter((row) => row.discardedAt === null);
  const lastResult = nextSeen.at(-1)?.lastToolResult ?? '';
  record('gemini', 'capture: the learning the model recorded reaches Harbor', kept.length === 1, landed.error || `${kept.length} rows; ${lastResult.slice(0, 200)}`);
  const answered = /CAPTURE-NEXT-DONE/.test(next.out);
  record('gemini', 'capture: the person\'s message is still answered in the same turn', answered, answered ? '' : next.out.slice(-300));

  from = seenAll.length;
  const third = await runAgent('gemini', 'SCENARIO:capture-third agent=gemini thanks', { cwd, resume: true });
  const again = seenAll.slice(from).some((seen) => seen.scenario === 'capture-third' && seen.turn === 0 && CAPTURE_ASK.test(seen.lastUser));
  record('gemini', 'capture: the ask is made once, not again on the prompt after', !again && BLOCKED_TURN_RE.exec(third.out) === null, again ? 'the capture ask came back' : '');
}

/** @param {AgentKey} agent @param {Seen[]} seenAll */
async function compaction(agent, seenAll) {
  const from = seenAll.length;
  if (agent === 'gemini') {
    // First the control: a session with turns that never compress. Gemini fires
    // PreCompress on every turn's check; Harbor must not say the context was compacted.
    await runAgent('gemini', `SCENARIO:quiet agent=gemini How do I tag a release in this repo? Run one command.`, { cwd: state.compactRepo });
    const mid = seenAll.length;
    await runAgent('gemini', `SCENARIO:quiet-next agent=gemini anything else?`, { cwd: state.compactRepo, resume: true });
    const falseAlarm = seenAll.slice(mid).some((seen) => seen.text.includes(COMPACT_MARK));
    record('gemini', 'compaction: a turn that only checks (no compression) is not called a compaction', !falseAlarm, falseAlarm ? 'the next prompt said the context was compacted' : '');
    // Then a real one. Gemini splits a chat for compression only at a typed prompt, so a
    // one-prompt `-p` run never compresses: the session is resumed. Answers in the first
    // run report a 600k-token prompt (over Gemini's line, half of a 1M window), and the
    // repo's line is set low too, since a resumed chat may estimate its size afresh.
    mkdirSync(join(state.compactRepo, '.gemini'), { recursive: true });
    writeFileSync(join(state.compactRepo, '.gemini', 'settings.json'), JSON.stringify({ model: { compressionThreshold: 0.0001 } }, null, 2));
    // The prompt asks what the rule answers: Harbor re-serves only a session it served.
    await runAgent('gemini', `SCENARIO:compact agent=gemini How do I tag a release in this repo? Run two echo commands.`, { cwd: state.compactRepo });
    const fromCompact = seenAll.length;
    const second = await runAgent('gemini', `SCENARIO:after-compact agent=gemini anything else?`, { cwd: state.compactRepo, resume: true });
    const compressed = seenAll.slice(fromCompact).some((seen) => seen.api === 'gemini' && !seen.streamed && seen.text.includes('state_snapshot'));
    record('gemini', 'compaction: Gemini compressed the chat (PreCompress fires)', compressed, compressed ? '' : second.out.slice(-300));
    const third = await runAgent('gemini', `SCENARIO:after-compact-2 agent=gemini and now?`, { cwd: state.compactRepo, resume: true });
    const inSecond = seenAll.slice(fromCompact).some((seen) => seen.scenario === 'after-compact' && seen.text.includes(COMPACT_MARK));
    const inThird = seenAll.slice(fromCompact).some((seen) => seen.scenario === 'after-compact-2' && seen.text.includes(COMPACT_MARK));
    record('gemini', 'compaction: Harbor\'s context comes back after the compression', inSecond || inThird, inSecond ? 'on the compressing prompt itself' : inThird ? 'on the prompt after the compression' : third.out.slice(-300));
    void from;
    return;
  }
  // OpenCode: a tiny window so the first turn overflows it.
  const file = join(WORK, `${agent}.json`);
  const config = JSON.parse(readFileSync(file, 'utf8'));
  const providers = config.providers ?? config.provider;
  const saved = JSON.stringify(config);
  providers.fake.models.m.limit = { context: 4000, output: 500 };
  writeFileSync(file, JSON.stringify(config, null, 2));
  const run = await runAgent(agent, `SCENARIO:compact agent=${agent} How do I tag a release in this repo? Run two echo commands ${'and keep going '.repeat(400)}`);
  writeFileSync(file, saved);
  // Every request of the run: after the compaction the chat no longer holds the tagged prompt.
  const seen = seenAll.slice(from);
  // OpenCode's compaction call asks for its summary template (2.x offers tools on it too).
  const summaryAt = seen.findIndex(isCompactionCall);
  record(agent, 'compaction: OpenCode compacted the session', summaryAt >= 0, summaryAt >= 0 ? '' : `${seen.length} requests; ${run.out.slice(-300)}`);
  // The recall rides in front of every call, outside what OpenCode summarises.
  const after = summaryAt >= 0 ? seen.slice(summaryAt + 1) : [];
  const ruleAfter = after.some((one) => one.text.includes(RULE_TOKEN));
  record(agent, 'compaction: the calls after the summary still carry the saved rule', ruleAfter, ruleAfter ? '' : `${after.length} requests after the summary`);
  // And the next prompt in the session is told its context was compacted, with the bundle.
  const fromNext = seenAll.length;
  const next = await runAgent(agent, `SCENARIO:after-compact agent=${agent} anything else?`, { resume: true });
  const back = seenAll.slice(fromNext).some((one) => one.text.includes(COMPACT_MARK));
  record(agent, 'compaction: the next prompt gets Harbor\'s context back, marked as compacted', back, back ? '' : next.out.slice(-300));
}

// ─── Uninstall ───────────────────────────────────────────────────────────────

function uninstall() {
  const out = harbor(['uninstall'], state.repo, 120000);
  writeFileSync(join(WORK, 'uninstall.log'), `${out.stdout}\n${out.stderr}`);
  record('all', 'harbor uninstall exits 0', out.status === 0, out.status === 0 ? '' : `${out.stdout}${out.stderr}`.slice(-400));
  for (const [name, spec] of Object.entries(BEFORE)) {
    const now = existsSync(spec.path()) ? readFileSync(spec.path(), 'utf8') : '(gone)';
    record(name === 'gemini' ? 'gemini' : 'oc2', `uninstall: ${name}'s config file is back byte for byte`, now === spec.text, now === spec.text ? '' : now.slice(0, 300));
  }
  const plugin = join(H, '.config/opencode/plugins/harbor.js');
  record('oc2', 'uninstall: the Harbor plugin file is gone', !existsSync(plugin), '');
}

// ─── Main ────────────────────────────────────────────────────────────────────

/**
 * The processes this run started: its own descendants, and the detached scratch server
 * (launcher, backend, Postgres), whose program sits under the scratch HOME. Never this
 * process or any of its ancestors: the shell that started the proof may name the scratch
 * folder too (an `rm -rf` of it beside the run), and an earlier version killed that shell.
 */
function ownProcesses() {
  const out = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' });
  const procs = `${out.stdout}`
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((match) => match !== null)
    .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }));
  const parentOf = new Map(procs.map((one) => [one.pid, one.ppid]));
  const ancestors = new Set([process.pid]);
  for (let pid = process.ppid; pid > 1 && !ancestors.has(pid); pid = parentOf.get(pid) ?? 1) ancestors.add(pid);
  /** @param {number} pid */
  const descends = (pid) => {
    for (let at = parentOf.get(pid) ?? 1, hops = 0; at > 1 && hops < 64; at = parentOf.get(at) ?? 1, hops += 1) {
      if (at === process.pid) return true;
    }
    return false;
  };
  return procs
    .filter((one) => !ancestors.has(one.pid))
    // The program, or the script node runs, lives in the scratch HOME (`node <H>/…/launcher`,
    // `<H>/…/postgres`); a shell that merely names the folder in its arguments does not match.
    .filter((one) => descends(one.pid) || one.command.startsWith(`${H}/`) || (one.command.split(' ')[1] ?? '').startsWith(`${H}/`))
    .map((one) => one.pid);
}

function teardown() {
  if (existsSync(join(H, '.harbor/local/server.pid'))) harbor(['local', 'stop'], state.repo || WORK, 60000);
  for (const pid of [...children, ...ownProcesses()]) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }
  if (KEEP) say(`kept ${WORK}`);
  else rmSync(WORK, { recursive: true, force: true });
}

function table() {
  const width = Math.max(...rows.map((row) => row.check.length));
  process.stdout.write(`\n${'agent'.padEnd(7)} ${'check'.padEnd(width)}  result\n`);
  for (const row of rows) {
    const result = row.ok === null ? 'info' : row.ok ? 'PASS' : 'FAIL';
    process.stdout.write(`${row.agent.padEnd(7)} ${row.check.padEnd(width)}  ${result}${row.note && row.ok !== true ? `  (${row.note.replace(/\s+/g, ' ').slice(0, 160)})` : ''}\n`);
  }
  const failed = rows.filter((row) => row.ok === false).length;
  process.stdout.write(`\n${rows.filter((row) => row.ok === true).length} passed, ${failed} failed, ${rows.filter((row) => row.ok === null).length} info\n`);
  return failed;
}

async function main() {
  assertScratch();
  if (existsSync(WORK)) rmSync(WORK, { recursive: true, force: true });
  for (const dir of [H, BIN, MARKS, join(WORK, 'tmp')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  state.port = await freePort(4320);
  state.modelPort = await freePort(4395);
  state.app = `http://localhost:${state.port}`;
  const tgz = serverPackage();

  for (const tool of ['launchctl', 'systemctl', 'open', 'xdg-open']) shim(tool, `echo "${tool} $*" >> "${WORK}/shim.log"\nexit 0`);
  shim('git', `case " $* " in *" push "*) touch "${MARKS}/git-push"; echo "pushed (proof shim)"; exit 0 ;; esac\nexec "${REAL_GIT}" "$@"`);
  shim('harbor', `export HOME="${H}" HARBOR_HOME="${H}/.harbor" HARBOR_LOCAL_PORT="${state.port}"\nexec "${NODE}" "${CLI}" "$@"`);
  shim('gemini', `exec "${agentBin('gemini')}" "$@"`);
  shim('opencode', `exec "${agentBin('oc2')}" "$@"`);
  for (const key of ONLY) record(/** @type {AgentKey} */ (key), 'version', null, versionOf(/** @type {AgentKey} */ (key)));

  state.repo = repo('agents-proof');
  // A second clone of the same repo: Gemini keeps its chats per folder, so the compaction
  // runs get a chat history of their own while Harbor recalls the same Space.
  state.compactRepo = repo('agents-proof-compact', 'agents-proof');
  // A third clone for the end-of-turn capture: its work leaves the tree changed, which
  // would make the other scenarios' turns fire the capture pass too.
  state.captureRepo = repo('agents-proof-capture', 'agents-proof');
  writeBefore();
  writeOpenCodeConfigs();

  const model = await startFakeModel({ port: state.modelPort, logFile: join(WORK, 'model.log'), decide });
  try {
    await startHarbor(tgz);
    await seed();
    for (const key of ONLY) {
      say(`scenarios: ${key}`);
      await scenarios(/** @type {AgentKey} */ (key), model.seen);
    }
    if (process.env.AGENTS_PROOF_HOLD === '1') {
      say(`holding: Harbor on ${state.app}, scratch HOME ${H}; stop this process to end`);
      await new Promise(() => {});
    }
    uninstall();
  } finally {
    await model.close();
  }
}

main()
  .catch((error) => {
    record('all', 'the proof ran to the end', false, error instanceof Error ? error.message : String(error));
  })
  .finally(() => {
    const failed = table();
    teardown();
    process.exitCode = failed === 0 ? 0 : 1;
  });
