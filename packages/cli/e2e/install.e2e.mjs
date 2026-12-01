#!/usr/bin/env node
// The WC gate: a CLEAN machine → `harbor init` → a prompt in the bound repo → a
// `<prior_knowledge>` block. Then doctor's falsifier in BOTH directions - it has
// to say yes here, and say *paused* (never "problem") on a repo the user silenced
// on purpose, because a doctor that cries wolf teaches you to stop reading it.
//
// Against a stub backend, so a full install can be driven repeatably without
// consuming real mints or rotating the developer's runner token.
//
// Needs `npm run build` first - it drives `dist/index.js`, the artifact users get.

import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

import {
  CLI_BIN,
  CLI_COMPILED,
  CLI_ENTRY,
  HOOKS_SRC,
  REPO_ROOT,
  contextOf,
  createReporter,
  cursorPayload,
  repoOriginOf,
  runCli,
  runHook,
  scratchHome,
  writeTranscript,
} from './_harness.mjs';
import { mkdirSync } from 'node:fs';

if (!existsSync(CLI_ENTRY)) {
  console.log('SKIP: dist/index.js is missing. Run `npm run build` in packages/cli first.');
  process.exit(0);
}

// Derived, not hardcoded. This is the origin the stub backend reports as bound,
// and the hooks gate recall on it matching this checkout. A literal would still
// satisfy the "allowlist carries this repo" assertion (it is compared against
// itself) while silently failing every gate assertion below.
const ORIGIN = await repoOriginOf(REPO_ROOT);
if (!ORIGIN) {
  console.log('\n  ⚠ SKIP: this checkout has no git origin to bind.\n');
  process.exit(0);
}
const HOME = scratchHome('install');
const r = createReporter('CLEAN-MACHINE INSTALL GATE');

const minted = [];
/** Which agent's bearer each served bundle was requested with. */
const bundlesServed = [];
const ACCEPTED = {
  'Bearer mcp-token-for-claude_code': 'claude',
  'Bearer mcp-token-for-cursor': 'cursor',
};
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const json = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const url = req.url ?? '';
    if (url === '/v1/health/ready') return json(200, { ready: true });
    if (url.includes('/context/setup/token')) {
      const provider = JSON.parse(body || '{}').provider;
      minted.push(provider);
      return json(201, {
        success: true,
        data: { token: `mcp-token-for-${provider}`, expiresIn: '365d', connectionId: `conn-${provider}` },
      });
    }
    if (url.includes('/context/repo-bindings')) {
      return req.method === 'POST'
        ? json(201, { success: true, data: { id: 'rb1', originUrl: JSON.parse(body).originUrl, spaceId: null } })
        : json(200, { success: true, data: [{ id: 'rb1', originUrl: ORIGIN, spaceId: null }] });
    }
    if (url === '/v1/workspaces') {
      // `login` asks whether the stored sign-in is still live before reusing it
      // (98be49aa). Without this route the 404 reads as a broken server and init
      // exits 1 before it installs anything.
      return json(200, { success: true, data: [{ id: 'ws1', name: 'Acme' }] });
    }
    if (url === '/v1/context/session-bundle') {
      // Only a bearer `init` actually wrote may be served, which proves the
      // install wired the credential through. Accepted bearers are per agent
      // and the recorded value is the assertion: one shared string would let a
      // Cursor session authenticate with Claude's bearer and still look green.
      const auth = req.headers.authorization ?? '';
      const agent = ACCEPTED[auth];
      if (agent === undefined) return json(401, { success: false });
      bundlesServed.push(agent);
      return json(200, {
        success: true,
        block: '<knowledge_graph>\n## Relevant Conventions\n- [#1][conv] the loop is installed and serving\n</knowledge_graph>',
        chars: 80,
        atomIds: ['a1'],
      });
    }
    if (url.startsWith('/v1/context/loop-metrics')) {
      return json(200, {
        success: true,
        data: {
          spaceId: null,
          windowDays: 7,
          recall: { sessions: 10, served: 9 },
          fit: { servedAtoms: 40, citedAtoms: 12, avgBundle: 4.4 },
          attribution: { recalls: 10, keyed: 10 },
          contributed: { total: 3, approved: 2, pending: 1 },
          corpus: { admitted: 12, retired: 4, liveAtoms: 612, ledgerEmpty: false },
        },
      });
    }
    return json(404, {});
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const API = `${origin}/v1`;
const endpoints = { HARBOR_API_URL: API, HARBOR_MCP_URL: `${API}/mcp`, HARBOR_WEB_URL: origin };
const cli = (...args) => runCli(args, { home: HOME, endpoints });

// A clean machine: no ~/.claude, no hooks, no allowlist - only a stored sign-in,
// which is what `login` reuses when its `apiUrl` matches (so no browser hop).
rmSync(HOME, { recursive: true, force: true });
mkdirSync(join(HOME, '.harbor'), { recursive: true });
writeFileSync(
  join(HOME, '.harbor/auth.json'),
  `${JSON.stringify({ runnerToken: 'runner-tok', workspaceId: 'ws1', workspaceName: 'Acme', apiUrl: API }, null, 2)}\n`
);
const EMPTY = writeTranscript(join(HOME, 'fixtures/empty.jsonl'), []);

// This machine is an update, not a clean install. On an empty `~/.harbor/bin`
// the compiled-mode check that `_shared.mjs` is gone would be vacuously true.
// So seed the directory as an older version left it: `_shared.mjs` is a name the
// source build still installs (replaced there, removed in compiled mode), and
// `_retired.mjs` is a name no build installs (must go in both, which a list of
// current filenames cannot catch).
const STALE_MARKER = '// left behind by an older harbor install\n';
mkdirSync(join(HOME, '.harbor/bin'), { recursive: true });
writeFileSync(join(HOME, '.harbor/bin/_shared.mjs'), STALE_MARKER);
writeFileSync(join(HOME, '.harbor/bin/_retired.mjs'), STALE_MARKER);

r.section('1. harbor init');
// Init takes the old sync job off (`retire-sync.ts`), and launchd keys that job
// on one label whatever HOME is. It only unloads when the plist is in HOME, and
// this scratch home never has one, so nothing here reaches the developer's own
// job.
const init = await cli('init', '--no-codex');
r.ok('init exits 0', init.status === 0, init.stderr.slice(0, 300));
r.ok('init names the workspace it connected to', /Acme/.test(init.stdout), init.stdout.slice(0, 200));
r.ok('init minted under the backend enum provider', minted.includes('claude_code'), minted.join(','));

r.ok('hooks install to ~/.harbor/bin: independent of any app bundle', existsSync(join(HOME, '.harbor/bin/session-context.mjs')));

// `_retired.mjs` is in no build's install list, so
// nothing that copies a list of current names can remove it; only a sweep can.
r.ok(
  '  ⭐ an install SWEEPS a module no current build installs',
  !existsSync(join(HOME, '.harbor/bin/_retired.mjs'))
);
const sharedAfter = existsSync(join(HOME, '.harbor/bin/_shared.mjs'))
  ? readFileSync(join(HOME, '.harbor/bin/_shared.mjs'), 'utf8')
  : null;
if (CLI_COMPILED) {
  r.ok(
    '  ⭐ ...and the compiled build removes the internals outright, on an UPDATE',
    sharedAfter === null,
    'a pre-binary install left _shared.mjs on disk and the link installer kept it'
  );
} else {
  r.ok(
    '  ⭐ ...while the source build REPLACES one it still ships rather than deleting it',
    sharedAfter !== null && sharedAfter !== STALE_MARKER
  );
}
// Read off the source directory, not a hardcoded list, which could not detect a
// new hook that failed to install. A module the CLI process imports ships in
// `hooks/` without being installed, so the rule is: every shipped module is
// installed, or is a `_`-prefixed module that nothing installed imports.
const shippedHooks = readdirSync(HOOKS_SRC).filter((n) => n.endsWith('.mjs'));
if (CLI_COMPILED) {
  // The compiled build carries the hooks inside the binary and installs the
  // five entry points as hardlinks to it, so nothing is copied and the rule
  // above has nothing to range over. Instead the `_`-prefixed modules must be
  // absent from `~/.harbor/bin`.
  const entryPoints = shippedHooks.filter((n) => !n.startsWith('_'));
  const internals = shippedHooks.filter((n) => n.startsWith('_'));
  r.ok('  the binary ships five entry points, not four', entryPoints.length === 5);
  const binaryStat = statSync(CLI_COMPILED);
  for (const f of entryPoints) {
    const installed = join(HOME, '.harbor/bin', f);
    r.ok(`  hook entry present: ${f}`, existsSync(installed));
    const st = existsSync(installed) ? statSync(installed) : null;
    r.ok(
      `  ...and is a HARDLINK to the binary, not a copy: ${f}`,
      st !== null && st.ino === binaryStat.ino && st.dev === binaryStat.dev
    );
  }
  // The daily job runs as one of these links, so its own path cannot say how harbor
  // was installed; this record is how an npm machine is told `harbor update`.
  const linkedFrom = join(HOME, '.harbor/bin/.harbor-linked-from');
  const recorded = existsSync(linkedFrom) ? readFileSync(linkedFrom, 'utf8').trim() : '';
  const recordedStat = recorded !== '' && existsSync(recorded) ? statSync(recorded) : null;
  r.ok(
    '  ...and the binary they link to is recorded',
    recordedStat !== null && recordedStat.ino === binaryStat.ino && recordedStat.dev === binaryStat.dev,
    recorded
  );
  // Not vacuous in two directions now: there are internals to hide, AND one of
  // them was put on this machine before `init` ran (see the seed above), so the
  // loop below is a removal test rather than an absence test.
  r.ok('  ...and it is not vacuous: there ARE internal modules to hide', internals.length > 0);
  r.ok('  ...and one of them was on disk before init', internals.includes('_shared.mjs'));
  for (const f of internals) {
    r.ok(`  ⭐ source NOT on disk: ${f}`, !existsSync(join(HOME, '.harbor/bin', f)));
  }
} else {
  const RELATIVE_MJS = /from\s+['"]\.\/([\w.-]+\.mjs)['"]/g;
  const installedDir = join(HOME, '.harbor/bin');
  const importedByInstalled = new Set(
    readdirSync(installedDir)
      .filter((n) => n.endsWith('.mjs'))
      .flatMap((n) => [...readFileSync(join(installedDir, n), 'utf8').matchAll(RELATIVE_MJS)].map((m) => m[1]))
  );
  for (const f of shippedHooks) {
    if (existsSync(join(installedDir, f))) {
      r.ok(`  hook script present: ${f}`, true);
      continue;
    }
    r.ok(
      `  ships but is not installed, and nothing installed imports it: ${f}`,
      f.startsWith('_') && !importedByInstalled.has(f),
      f.startsWith('_') ? `${f} is imported by an installed hook` : `${f} is an entry script`
    );
  }
}

const settings = JSON.parse(readFileSync(join(HOME, '.claude/settings.json'), 'utf8'));
// Claude Code reads user-scope `mcpServers` from `~/.claude.json` only, so the
// assertion reads that file, not one we happen to write.
const mcpConfig = JSON.parse(readFileSync(join(HOME, '.claude.json'), 'utf8'));
r.ok('~/.claude.json carries the MCP entry with the minted bearer',
  mcpConfig.mcpServers?.harbor?.headers?.Authorization === 'Bearer mcp-token-for-claude_code',
  JSON.stringify(mcpConfig.mcpServers?.harbor?.headers));
r.ok('settings.json holds hooks only: no MCP entry, no stranded bearer',
  settings.mcpServers?.harbor === undefined,
  JSON.stringify(settings.mcpServers));
const events = Object.keys(settings.hooks ?? {});
// The SET, not a count - `providers/claude.ts` MANAGED_HOOK_EVENTS owns it,
// and the unit tests assert it there. This restates it because an e2e that
// checked only "some events exist" would pass on the half-install `doctor` grew
// its coverage check for. `SessionStart` is recall-after-a-compaction.
r.ok('every hook event a real install writes is registered',
  ['UserPromptSubmit', 'SessionEnd', 'Stop', 'PreToolUse', 'PostToolUse', 'SessionStart']
    .every((e) => events.includes(e)), events.join(','));
const registered = JSON.stringify(settings.hooks);
r.ok('registered commands point at ~/.harbor/bin, not inside an app bundle',
  registered.includes(join(HOME, '.harbor/bin')) && !/resourcesPath|\.app\//.test(registered));

const synced = JSON.parse(readFileSync(join(HOME, '.harbor/synced-origins.json'), 'utf8'));
// Order matters: hooks installed BEFORE an allowlist exists would fire in every
// repo and no-op, which is harmless but indistinguishable from broken.
r.ok('the allowlist was written and carries this repo', synced.origins.includes(ORIGIN));
r.ok('the allowlist carries the apiBase the hooks will call', synced.apiBase === API);

r.section('2. ⭐ THE GATE: a prompt in the bound repo');
const served = await runHook(
  'session-context.mjs',
  { session_id: 'install-sid-1', prompt: 'how does the corpus ledger record atom retirement', cwd: REPO_ROOT, transcript_path: EMPTY },
  { home: HOME, dir: join(HOME, '.harbor/bin') }
);
const ctx = contextOf(served);
r.ok('a fresh install serves <prior_knowledge>', !!ctx && ctx.includes('<prior_knowledge>'), served.stdout.slice(0, 200));
r.ok('the capture bar rides with it', !!ctx && ctx.includes('<capture_bar>'));
r.ok('the INSTALLED copy of the hook is what ran', !!ctx && ctx.includes('the loop is installed and serving'));
r.ok('it authenticated with CLAUDE’s bearer', bundlesServed.at(-1) === 'claude', bundlesServed.join(','));

r.section('3. doctor: the falsifier, in both directions');
const green = await cli('doctor');
r.ok('doctor exits 0 on a healthy install', green.status === 0, `exit=${green.status}`);
r.ok('doctor confirms the hooks', /Hooks\s+✓/.test(green.stdout), green.stdout);
r.ok('doctor confirms the token', /Token\s+✓/.test(green.stdout));
// Pairs, never bare rates: a percentage with no denominator cannot be disbelieved.
r.ok('doctor prints the loop numbers with denominators', /9 of 10|9\s*\/\s*10/.test(green.stdout), green.stdout);

await cli('off');
const paused = await cli('doctor');
r.ok('doctor exits 0 on a repo paused ON PURPOSE', paused.status === 0, `exit=${paused.status}`);
r.ok('doctor renders a paused repo as paused', /paused/i.test(paused.stdout), paused.stdout);
r.ok('a paused repo is not rendered as a failure', !/Recording\s+✗/.test(paused.stdout));

const whileOff = await runHook(
  'session-context.mjs',
  { session_id: 'install-sid-off', prompt: 'how does the corpus ledger record atom retirement', cwd: REPO_ROOT, transcript_path: EMPTY },
  { home: HOME, dir: join(HOME, '.harbor/bin') }
);
r.ok('`harbor off` actually stops the injection', whileOff.stdout.trim() === '');

await cli('on');
const whileOn = await runHook(
  'session-context.mjs',
  { session_id: 'install-sid-on', prompt: 'how does the corpus ledger record atom retirement', cwd: REPO_ROOT, transcript_path: EMPTY },
  { home: HOME, dir: join(HOME, '.harbor/bin') }
);
r.ok('`harbor on` restores it without re-running init', whileOn.stdout.includes('<prior_knowledge>'));

r.section('4. init is idempotent');
const second = await cli('init', '--no-codex');
r.ok('a second init exits 0', second.status === 0, second.stderr.slice(0, 200));
const after = JSON.parse(readFileSync(join(HOME, '.claude/settings.json'), 'utf8'));
const afterMcp = JSON.parse(readFileSync(join(HOME, '.claude.json'), 'utf8'));
// Counted per event: the recall script is registered on two of them since
// (the prompt, and a subagent starting), once on each.
const contextRegistrations = (event) =>
  JSON.stringify(after.hooks[event] ?? []).split('session-context.mjs').length - 1;
r.ok('a second init does not duplicate the hook registrations',
  contextRegistrations('UserPromptSubmit') === 1 && contextRegistrations('SubagentStart') === 1,
  `UserPromptSubmit ${contextRegistrations('UserPromptSubmit')}, SubagentStart ${contextRegistrations('SubagentStart')}`);
r.ok('a second init leaves the MCP entry intact', afterMcp.mcpServers?.harbor?.url === `${API}/mcp`);

r.section('5. Cursor: its own config, its own vocabulary, its own bearer');

// A second clean machine, so nothing here is inherited from the Claude install
// above. `--no-codex --cursor` is the flag pair a Cursor user actually types.
rmSync(HOME, { recursive: true, force: true });
mkdirSync(join(HOME, '.harbor'), { recursive: true });
writeFileSync(
  join(HOME, '.harbor/auth.json'),
  `${JSON.stringify({ runnerToken: 'runner-tok', workspaceId: 'ws1', workspaceName: 'Acme', apiUrl: API }, null, 2)}\n`
);
const cursorInit = await cli('init', '--no-codex', '--cursor');
r.ok('init --cursor exits 0', cursorInit.status === 0, cursorInit.stderr.slice(0, 300));

// A row of its own on the backend is what makes a per-client measurement
// possible: one bearer written to two agents would leave the second with no
// connection row anywhere.
r.ok('Cursor minted under its OWN provider, not claude_code',
  minted.includes('cursor'), minted.join(','));

const cursorMcp = JSON.parse(readFileSync(join(HOME, '.cursor/mcp.json'), 'utf8'));
r.ok('~/.cursor/mcp.json carries the CURSOR bearer',
  cursorMcp.mcpServers?.harbor?.headers?.Authorization === 'Bearer mcp-token-for-cursor',
  JSON.stringify(cursorMcp.mcpServers?.harbor?.headers));
// Cursor infers the transport from the shape; there is no `type` key in its
// reader, and writing Claude's would be a field nobody asked for.
r.ok('the entry is Cursor’s shape: `url` + `headers`, no `type`',
  Object.keys(cursorMcp.mcpServers.harbor).sort().join(',') === 'headers,url');

const cursorHooks = JSON.parse(readFileSync(join(HOME, '.cursor/hooks.json'), 'utf8'));
// Checked before `hooks` is even looked at - without it the file fails
// validation whole and registers ZERO hooks.
r.ok('hooks.json carries the required positive-integer `version`',
  Number.isInteger(cursorHooks.version) && cursorHooks.version >= 1, String(cursorHooks.version));
// Cursor HAS `sessionEnd`, so the report and the capture hook get an event
// each instead of sharing `stop`, and recall rides two events.
const CURSOR_EVENTS = [
  'sessionStart', 'beforeSubmitPrompt', 'sessionEnd', 'stop', 'postToolUse', 'preToolUse', 'preCompact',
];
r.ok('all seven Cursor events are registered',
  CURSOR_EVENTS.every((e) => (cursorHooks.hooks?.[e] ?? []).length > 0),
  Object.keys(cursorHooks.hooks ?? {}).join(','));

// As a gate: Cursor calls Claude's `Bash` tool `Shell`; a `Bash` matcher
// is registered, enabled, and matched against nothing: half the tool context
// gone with every other check green.
const ourEntry = (event) => cursorHooks.hooks[event].find((e) => String(e.command).includes('.harbor/bin'));
r.ok('the postToolUse matcher is `Write`: Cursor’s name, not `Write|Edit`',
  ourEntry('postToolUse')?.matcher === 'Write', String(ourEntry('postToolUse')?.matcher));
r.ok('the preToolUse matcher is `Shell`: Cursor’s name, not `Bash`',
  ourEntry('preToolUse')?.matcher === 'Shell', String(ourEntry('preToolUse')?.matcher));
// Cursor matches every event, so a matcher on a lifecycle one unregisters it.
r.ok('no matcher on the four lifecycle events',
  ['sessionStart', 'beforeSubmitPrompt', 'sessionEnd', 'stop'].every((e) => ourEntry(e)?.matcher === undefined));

// Recall rides every prompt, and `sessionStart` keeps the turn-1 bundle.
r.ok('recall rides `beforeSubmitPrompt`',
  String(ourEntry('beforeSubmitPrompt')?.command).endsWith('session-context.mjs'),
  String(ourEntry('beforeSubmitPrompt')?.command));
r.ok('and `sessionStart`',
  String(ourEntry('sessionStart')?.command).endsWith('session-context.mjs'),
  String(ourEntry('sessionStart')?.command));

r.section('6. ⭐ THE CURSOR GATE: a session in the bound repo');

// The payload Cursor actually sends: no `cwd`, no `prompt`, `workspace_roots`
// instead. Every one of those absences is a way for this to return nothing.
const cursorServed = await runHook(
  'session-context.mjs',
  cursorPayload({ sessionId: 'install-cursor-1', event: 'sessionStart', cwd: REPO_ROOT, transcriptPath: EMPTY }),
  { home: HOME, dir: join(HOME, '.harbor/bin') }
);
const cursorCtx = contextOf(cursorServed);
// Cursor's recall, as far as a stub backend can take it: the string reaches Cursor's own
// contract. Whether Cursor then puts it in front of the model is the live
// falsifier and cannot be asserted here.
r.ok('a Cursor session serves <prior_knowledge>',
  !!cursorCtx && cursorCtx.includes('<prior_knowledge>'), cursorServed.stdout.slice(0, 200));
r.ok('it is emitted as TOP-LEVEL `additional_context`, not `hookSpecificOutput`',
  (() => {
    const p = JSON.parse(cursorServed.stdout || '{}');
    return typeof p.additional_context === 'string' && p.hookSpecificOutput === undefined;
  })(),
  cursorServed.stdout.slice(0, 120));
r.ok('the capture bar rides with it', !!cursorCtx && cursorCtx.includes('<capture_bar>'));
// The real content. A Cursor session that authenticated as `claude_code`
// would serve exactly the same block and read exactly as green - and the
// per-client measurement would report that Cursor has no users.
r.ok('it authenticated with CURSOR’s bearer, not Claude’s',
  bundlesServed.at(-1) === 'cursor', bundlesServed.join(','));

// The `workspace_roots` normalisation, isolated. Without it `cwd` is empty,
// the repo gate fails, and this hook exits 0 having done nothing - which is
// indistinguishable from a repo that is simply not bound.
const noRoots = await runHook(
  'session-context.mjs',
  { session_id: 'install-cursor-2', hook_event_name: 'sessionStart', cursor_version: '2026.05.01-e2e' },
  { home: HOME, dir: join(HOME, '.harbor/bin') }
);
r.ok('a Cursor payload with no workspace_roots no-ops rather than guessing',
  noRoots.stdout.trim() === '', noRoots.stdout.slice(0, 120));

r.section('7. doctor and status, on the Cursor machine');
const cursorDoctor = await cli('doctor');
r.ok('doctor exits 0 on a Cursor install', cursorDoctor.status === 0, `exit=${cursorDoctor.status}`);
r.ok('doctor confirms Cursor', /Cursor\s+✓/.test(cursorDoctor.stdout), cursorDoctor.stdout);
// Cursor's per-turn gap is named on the healthy line rather than as a warning: it is a
// property of Cursor, not a fault of this install.
r.ok('doctor names the per-turn gap instead of implying parity',
  /session start/.test(cursorDoctor.stdout), cursorDoctor.stdout);

const cursorStatus = await cli('status');
r.ok('status exits 0 and reports Cursor', cursorStatus.status === 0 && /Cursor/.test(cursorStatus.stdout), cursorStatus.stdout);

r.section('8. init --cursor is idempotent');
const cursorSecond = await cli('init', '--no-codex', '--cursor');
r.ok('a second init exits 0', cursorSecond.status === 0, cursorSecond.stderr.slice(0, 200));
const afterCursor = JSON.parse(readFileSync(join(HOME, '.cursor/hooks.json'), 'utf8'));
// Recall is registered on two events, once on each.
const recallEntries = (event) =>
  (afterCursor.hooks[event] ?? []).filter((e) => String(e.command).endsWith('session-context.mjs')).length;
r.ok('a second init does not duplicate the Cursor registrations',
  recallEntries('sessionStart') === 1 && recallEntries('beforeSubmitPrompt') === 1,
  `sessionStart ${recallEntries('sessionStart')}, beforeSubmitPrompt ${recallEntries('beforeSubmitPrompt')}`);
r.ok('a second init leaves the Cursor MCP entry intact',
  JSON.parse(readFileSync(join(HOME, '.cursor/mcp.json'), 'utf8')).mcpServers?.harbor?.url === `${API}/mcp`);

server.close();
rmSync(HOME, { recursive: true, force: true });
r.finish();
