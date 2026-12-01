#!/usr/bin/env node
// The way out: a machine with the person's own agent setup → `harbor init` with
// all four agents → `harbor uninstall` → nothing of Harbor's anywhere under HOME,
// every credential cancelled on the server, and every file the person had put
// back as it was.
//
// The unit suite (`uninstall.test.ts`) pins each remover against files it seeds
// itself, so it only checks shapes somebody wrote down. This drives the real
// `init` and then reads every byte it left, which finds files nobody listed.
//
// Against a stub backend, like `install.e2e.mjs`, so no real key is minted.
// Needs `npm run build` first: it drives `dist/index.js`, the artifact users get.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, relative } from 'node:path';

import { CLI_ENTRY, REPO_ROOT, createReporter, repoOriginOf, runCli, scratchHome } from './_harness.mjs';

/** The npm name this CLI is published as, which `uninstall` names last. */
const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name;

if (!existsSync(CLI_ENTRY)) {
  console.log('SKIP: dist/index.js is missing. Run `npm run build` in packages/cli first.');
  process.exit(0);
}

const ORIGIN = await repoOriginOf(REPO_ROOT);
if (!ORIGIN) {
  console.log('\n  ⚠ SKIP: this checkout has no git origin to bind.\n');
  process.exit(0);
}

const HOME = scratchHome('uninstall');
const r = createReporter('UNINSTALL GATE: NOTHING LEFT BEHIND');

// ─── stub backend ────────────────────────────────────────────────────────────

const minted = [];
/** Every credential the CLI asked the server to cancel, by its bearer. */
const revoked = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const json = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const url = req.url ?? '';
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (url.includes('/context/setup/token')) {
      const provider = JSON.parse(body || '{}').provider;
      const token = `mcp-token-for-${provider}`;
      minted.push(token);
      return json(201, { success: true, data: { token, expiresIn: '365d', connectionId: `conn-${provider}` } });
    }
    if (url.endsWith('/mcp-proxy/setup/token') && req.method === 'DELETE') {
      revoked.push(bearer);
      return json(200, { success: true, data: { revoked: true } });
    }
    if (url.endsWith('/auth/runner-token/revoke')) {
      revoked.push(bearer);
      return json(200, { revoked: true });
    }
    if (url.includes('/context/repo-bindings')) {
      return req.method === 'POST'
        ? json(201, { success: true, data: { id: 'rb1', originUrl: JSON.parse(body).originUrl, spaceId: null } })
        : json(200, { success: true, data: [{ id: 'rb1', originUrl: ORIGIN, spaceId: null }] });
    }
    if (url === '/v1/workspaces') {
      return json(200, { success: true, data: [{ id: 'ws1', name: 'Acme' }] });
    }
    return json(404, {});
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const API = `http://127.0.0.1:${server.address().port}/v1`;

// Every home an agent or Harbor resolves is pinned inside HOME, and so is
// npm's global prefix: the harness passes the developer's own environment
// through, and `uninstall` asks `npm root -g` where the `harbor` command lives.
const NPM_PREFIX = join(HOME, 'npm-global');
const env = {
  HARBOR_API_URL: API,
  HARBOR_MCP_URL: `${API}/mcp`,
  HARBOR_WEB_URL: 'http://127.0.0.1:1/web',
  HARBOR_HOME: join(HOME, '.harbor'),
  CODEX_HOME: join(HOME, '.codex'),
  COPILOT_HOME: join(HOME, '.copilot'),
  npm_config_prefix: NPM_PREFIX,
};
const cli = (...args) => runCli(args, { home: HOME, endpoints: env });

// ─── the person's machine, before Harbor ─────────────────────────────────────

/** What a person already had in each agent's config. Harbor must give each back. */
const THEIRS = {
  '.claude.json': `${JSON.stringify({ numStartups: 3, mcpServers: { mine: { command: 'my-server' } } }, null, 2)}\n`,
  '.claude/settings.json': `${JSON.stringify(
    { theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } },
    null,
    2
  )}\n`,
  '.cursor/mcp.json': `${JSON.stringify({ mcpServers: { mine: { command: 'my-server' } } }, null, 2)}\n`,
  '.codex/config.toml': 'model = "o3"\n\n[mcp_servers.mine]\ncommand = "my-server"\n',
  '.copilot/mcp-config.json': `${JSON.stringify({ mcpServers: { mine: { command: 'my-server' } } }, null, 2)}\n`,
};

/** Every file under `dir`, as paths relative to HOME. */
function listFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(path));
    else out.push(relative(HOME, path));
  }
  return out;
}

/** A parsed view of a config, so key order and whitespace are not the assertion. */
function parsed(path, text) {
  if (path.endsWith('.json')) return JSON.parse(text);
  return text.trim();
}

/** Recursively drop the `{}` a teardown leaves where Harbor's key was. */
function withoutEmpty(value) {
  if (Array.isArray(value)) return value.map(withoutEmpty);
  if (value === null || typeof value !== 'object') return value;
  const out = {};
  for (const [key, inner] of Object.entries(value)) {
    const cleaned = withoutEmpty(inner);
    if (cleaned !== null && typeof cleaned === 'object' && !Array.isArray(cleaned) && Object.keys(cleaned).length === 0) {
      continue;
    }
    out[key] = cleaned;
  }
  return out;
}

/** Every file under HOME that still names one of `needles`, with the first it names. */
function filesNaming(needles) {
  const hits = [];
  for (const file of listFiles(HOME)) {
    if (file.startsWith('npm-global/')) continue;
    const text = readFileSync(join(HOME, file), 'utf8');
    const needle = needles.find((n) => text.includes(n));
    if (needle) hits.push(`${file} (${needle})`);
  }
  return hits;
}

function freshMachine() {
  rmSync(HOME, { recursive: true, force: true });
  for (const [path, text] of Object.entries(THEIRS)) {
    mkdirSync(join(HOME, path, '..'), { recursive: true });
    writeFileSync(join(HOME, path), text);
  }
  // A stored sign-in, which `login` reuses when its `apiUrl` matches, so `init`
  // needs no browser.
  mkdirSync(join(HOME, '.harbor'), { recursive: true });
  writeFileSync(
    join(HOME, '.harbor/auth.json'),
    `${JSON.stringify({ runnerToken: 'runner-tok', workspaceId: 'ws1', workspaceName: 'Acme', apiUrl: API }, null, 2)}\n`
  );
}

const repoStatus = async () => {
  const { spawnSync } = await import('node:child_process');
  return spawnSync('git', ['-C', REPO_ROOT, 'status', '--porcelain'], { encoding: 'utf8' }).stdout;
};
const repoBefore = await repoStatus();

// ─── 1. install everything ───────────────────────────────────────────────────

r.section('1. harbor init, all four agents');
freshMachine();
const init = await cli('init', '--cursor', '--codex', '--copilot', '--no-import-rules');
r.ok('init exits 0', init.status === 0, `${init.stdout.slice(-400)}\n${init.stderr.slice(0, 400)}`);
r.ok('init minted a key for each of the four agents', minted.length >= 4, minted.join(','));
const claudeJson = JSON.parse(readFileSync(join(HOME, '.claude.json'), 'utf8'));
r.ok('Claude Code is wired (user entry)', typeof claudeJson.mcpServers?.harbor === 'object');
r.ok(
  'Claude Code is wired for this repo too (a project copy of the bearer)',
  Object.values(claudeJson.projects ?? {}).some((p) => typeof p?.mcpServers?.harbor === 'object'),
  JSON.stringify(Object.keys(claudeJson.projects ?? {}))
);
r.ok('Cursor is wired', /"harbor"/.test(readFileSync(join(HOME, '.cursor/mcp.json'), 'utf8')));
r.ok('Codex is wired', /mcp_servers\.harbor/.test(readFileSync(join(HOME, '.codex/config.toml'), 'utf8')));
r.ok('Copilot is wired', /"harbor"/.test(readFileSync(join(HOME, '.copilot/mcp-config.json'), 'utf8')));
r.ok('hooks are installed in ~/.harbor/bin', existsSync(join(HOME, '.harbor/bin/session-context.mjs')));
const installedFiles = listFiles(HOME).filter((f) => !f.startsWith('.harbor/'));
r.note(`init touched these files outside ~/.harbor: ${installedFiles.join(', ')}`);

// ─── 2. take it all off ──────────────────────────────────────────────────────

r.section('2. harbor uninstall');
const credentials = [...new Set(minted), 'runner-tok'];
const gone = await cli('uninstall');
r.ok('uninstall exits 0', gone.status === 0, `${gone.stdout}\n${gone.stderr.slice(0, 400)}`);
r.ok('it says it removed Harbor', /Removed Harbor from this machine/.test(gone.stdout), gone.stdout);
r.ok('~/.harbor is gone', !existsSync(join(HOME, '.harbor')));

// The whole gate: no credential, no hook path and no Harbor endpoint in ANY
// file under HOME, including the ones nobody thought to list.
const leftovers = filesNaming([...credentials, '.harbor/bin', API]);
r.ok('⭐ no file under HOME still holds a key, a hook path or the Harbor endpoint', leftovers.length === 0, leftovers.join('; '));

for (const credential of credentials) {
  r.ok(`  the server was asked to cancel ${credential}`, revoked.includes(credential), revoked.join(','));
}

// Every file the person had is theirs again: same content, Harbor's keys out.
for (const [path, original] of Object.entries(THEIRS)) {
  const now = existsSync(join(HOME, path)) ? readFileSync(join(HOME, path), 'utf8') : null;
  const same =
    now !== null &&
    JSON.stringify(withoutEmpty(parsed(path, now))) === JSON.stringify(withoutEmpty(parsed(path, original)));
  r.ok(`  ${path} is back as the person had it`, same, now ?? 'missing');
}

// And no file of Harbor's own survives outside them. What else is under HOME is
// the agents' own: `init` runs the real `codex` (its sqlite state, its bundled
// skills) and npm writes its logs, all into this scratch HOME. The needle check
// above already proved none of it carries anything of ours.
const extra = listFiles(HOME).filter((f) => !(f in THEIRS) && !f.startsWith('npm-global/'));
const ours = extra.filter((f) => /harbor/i.test(f));
r.ok('no file of Harbor’s own is left anywhere under HOME', ours.length === 0, ours.join(', '));
// A shared hooks file `init` had to create stays, emptied, as every remover
// leaves a shared file: the agent's, not ours to delete.
for (const f of ['.cursor/hooks.json', '.codex/hooks.json', '.claude/settings.json']) {
  if (!existsSync(join(HOME, f)) || f in THEIRS) continue;
  r.note(`${f} stays, emptied: ${readFileSync(join(HOME, f), 'utf8').replace(/\s+/g, ' ').trim()}`);
}

r.ok('the repo it ran in is untouched', (await repoStatus()) === repoBefore);

r.section('3. a second uninstall');
const again = await cli('uninstall');
r.ok('exits 0', again.status === 0, again.stderr.slice(0, 300));
r.ok('says nothing was left, rather than claiming a removal', /Nothing of Harbor’s was left/.test(again.stdout), again.stdout);

// ─── 4. the user entry already removed by hand ───────────────────────────────

r.section('4. `claude mcp remove harbor -s user` first, then uninstall');
freshMachine();
minted.length = 0;
revoked.length = 0;
const reinit = await cli('init', '--cursor', '--codex', '--copilot', '--no-import-rules');
r.ok('init exits 0', reinit.status === 0, reinit.stderr.slice(0, 300));
const handEdited = JSON.parse(readFileSync(join(HOME, '.claude.json'), 'utf8'));
delete handEdited.mcpServers.harbor;
writeFileSync(join(HOME, '.claude.json'), `${JSON.stringify(handEdited, null, 2)}\n`);
const claudeKey = minted.find((t) => t.includes('claude'));
r.ok('only the repo copy holds the Claude key now', readFileSync(join(HOME, '.claude.json'), 'utf8').includes(claudeKey ?? '\0'));

const afterHandEdit = await cli('uninstall');
r.ok('uninstall exits 0', afterHandEdit.status === 0, afterHandEdit.stderr.slice(0, 300));
r.ok(
  '⭐ the repo copy is gone too (it used to survive, under "Removed Harbor")',
  !readFileSync(join(HOME, '.claude.json'), 'utf8').includes(claudeKey ?? '\0')
);
r.ok('⭐ and the server was asked to cancel it', revoked.includes(claudeKey), revoked.join(','));

// ─── 5. the `harbor` command init offered ────────────────────────────────────

r.section('5. a global `harbor` command');
freshMachine();
const reinit2 = await cli('init', '--no-import-rules');
r.ok('init exits 0', reinit2.status === 0, reinit2.stderr.slice(0, 300));
// What `npm install -g <package>` leaves under the prefix npm reports.
const globalDir = join(NPM_PREFIX, process.platform === 'win32' ? '' : 'lib', 'node_modules', PACKAGE);
mkdirSync(globalDir, { recursive: true });
writeFileSync(join(globalDir, 'package.json'), `${JSON.stringify({ name: PACKAGE })}\n`);
const withGlobal = await cli('uninstall');
r.ok('uninstall exits 0', withGlobal.status === 0, withGlobal.stderr.slice(0, 300));
r.ok(
  '⭐ it ends by naming the command that removes `harbor`',
  withGlobal.stdout.trimEnd().endsWith(`npm uninstall -g ${PACKAGE}`),
  withGlobal.stdout.slice(-300)
);
r.ok('and says nothing about one when npm has none', !gone.stdout.includes('npm uninstall'), gone.stdout.slice(-200));

server.close();
rmSync(HOME, { recursive: true, force: true });
r.finish();
