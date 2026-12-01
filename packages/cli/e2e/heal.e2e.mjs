#!/usr/bin/env node
// The 401 self-heal, end to end: 401, rotate, re-mint, persist, replay.
//
// This uses a stub backend rather than a live one: the heal's first call rotates
// the runner token and the server blacklists the old one behind a 60s grace, so
// a live run would burn the developer's stored credential. A stub makes the
// sequence repeatable and shows which token was presented to which endpoint, and
// in what order. The live half is covered by `loop.e2e.mjs` section E.
//
// Needs no backend and no install: runs fully offline.

import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { REPO_ROOT, contextOf, createReporter, cursorPayload, repoOriginOf, runHook, scratchHome, seedHome, writeTranscript } from './_harness.mjs';

const DEAD_BEARER = 'Bearer dead.token.value';
const NEW_MCP = 'freshly-minted-mcp-token';
const OLD_RUNNER = 'old-runner-token';
const NEW_RUNNER = 'rotated-runner-token';
// The mint answers with a different token per provider, which makes the Cursor
// arm falsifiable: a stub that handed the same string to everyone would let a
// heal that minted under `claude_code` and wrote into Cursor's file pass.
const NEW_CURSOR_MCP = 'freshly-minted-cursor-token';
const MINTED_BY_PROVIDER = { claude_code: NEW_MCP, cursor: NEW_CURSOR_MCP };
/** A Claude bearer that is ALIVE - the other half of the divergence case. */
const LIVE_CLAUDE = 'live-claude-token';
/** Runner tokens the rotate endpoint honours. `'expired'` is pointedly not one. */
const VALID_RUNNERS = new Set([`Bearer ${OLD_RUNNER}`, `Bearer ${NEW_RUNNER}`]);
/** Everything the bundle endpoint will serve. `DEAD_BEARER` is pointedly not in it. */
const SERVED_BEARERS = new Set([`Bearer ${NEW_MCP}`, `Bearer ${NEW_CURSOR_MCP}`, `Bearer ${LIVE_CLAUDE}`]);
// Derived, not hardcoded. The hooks gate on the allowlist before any network
// call, so an origin that does not match this checkout makes every hook exit
// early and every assertion fail for a reason unrelated to the heal.
const ORIGIN = await repoOriginOf(REPO_ROOT);
if (!ORIGIN) {
  console.log('\n  SKIP: this checkout has no git origin to gate the allowlist on.\n');
  process.exit(0);
}

const HOME = scratchHome('heal');
const r = createReporter('SELF-HEAL E2E · 401 ⇒ rotate ⇒ re-mint ⇒ persist ⇒ replay');

const calls = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const auth = req.headers.authorization ?? '';
    calls.push({ url: req.url, auth, body });
    const json = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.url === '/v1/auth/runner-token/refresh') {
      // Accepts the ALREADY-ROTATED token too, because the real endpoint does:
      // rotating a valid runner token is not a one-shot. A stub that 401'd the
      // second rotate would make every *repeat* heal look like an expired browser
      // sign-in - which is the one condition this suite reads as "fail closed",
      // so a machine that heals fine forever would be indistinguishable from one
      // that healed once and gave up.
      return VALID_RUNNERS.has(auth) ? json(200, { token: NEW_RUNNER }) : json(401, { error: 'Runner token revoked' });
    }
    if (req.url?.includes('/context/setup/token')) {
      // The mint must present the freshly rotated runner token, not the stale one.
      const provider = (() => {
        try {
          return JSON.parse(body || '{}').provider;
        } catch {
          return undefined;
        }
      })();
      if (auth !== `Bearer ${NEW_RUNNER}`) return json(401, { error: 'stale runner token presented to mint' });
      // An unknown provider is the backend's closed enum saying no - the same
      // 400 the `provider: 'cli'` bug got, rather than a token the hook would
      // happily go on to use.
      const token = MINTED_BY_PROVIDER[provider];
      return token ? json(201, { success: true, data: { token } }) : json(400, { error: `provider not in enum: ${provider}` });
    }
    if (req.url === '/v1/context/session-bundle') {
      return SERVED_BEARERS.has(auth)
        ? json(200, { success: true, block: '<knowledge_graph>\n- [#1] healed\n</knowledge_graph>', chars: 40, atomIds: ['a1'] })
        : json(401, { success: false, error: 'token invalid' });
    }
    return json(404, {});
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const API = `http://127.0.0.1:${server.address().port}/v1`;

seedHome(HOME, {
  bearer: DEAD_BEARER,
  apiBase: API,
  origins: [ORIGIN],
  auth: { runnerToken: OLD_RUNNER, workspaceId: 'ws_test', apiUrl: API },
});
const EMPTY = writeTranscript(join(HOME, 'fixtures/empty.jsonl'), []);

const promptOnce = (id, text) =>
  runHook('session-context.mjs', { session_id: id, prompt: text, cwd: REPO_ROOT, transcript_path: EMPTY }, { home: HOME });

const first = await promptOnce('heal-sid-1', 'how does the corpus ledger record atom retirement');
const ctx = contextOf(first);

r.ok('the hook exits 0', first.status === 0);
r.ok('a dead bearer still serves the prompt', !!ctx && ctx.includes('healed'), 'no block after heal');

const bundles = calls.filter((c) => c.url === '/v1/context/session-bundle');
r.ok('the bundle was retried after healing', bundles.length === 2, `${bundles.length} bundle call(s)`);
r.ok('the retry carried the NEW bearer', bundles[1]?.auth === `Bearer ${NEW_MCP}`);

const refreshes = calls.filter((c) => c.url === '/v1/auth/runner-token/refresh');
r.ok('the runner token rotated exactly once', refreshes.length === 1, `${refreshes.length} refresh call(s)`);

const mints = calls.filter((c) => c.url?.includes('/context/setup/token'));
r.ok('the mint presented the ROTATED runner token', mints[0]?.auth === `Bearer ${NEW_RUNNER}`);
// `provider: 'cli'` is not in the backend's enum: a heal that sent it would 400,
// read as "the server said no", and leave the hook inert.
r.ok('the mint sent a provider from the backend enum, not "cli"', JSON.parse(mints[0]?.body ?? '{}').provider === 'claude_code', mints[0]?.body);

const settings = JSON.parse(readFileSync(join(HOME, '.claude/settings.json'), 'utf8'));
r.ok('the healed bearer is persisted into settings.json',
  settings.mcpServers.harbor.headers.Authorization === `Bearer ${NEW_MCP}`,
  settings.mcpServers.harbor.headers.Authorization);
r.ok('the heal replaces only the Authorization value', settings.mcpServers.harbor.url === `${API}/mcp`);

const auth = JSON.parse(readFileSync(join(HOME, '.harbor/auth.json'), 'utf8'));
r.ok('the rotated runner token is persisted into auth.json', auth.runnerToken === NEW_RUNNER, auth.runnerToken);
r.ok('auth.json keeps its other fields', auth.workspaceId === 'ws_test' && auth.apiUrl === API);

// The whole point of persisting: the next prompt must not pay rotate + mint again
// against a 200/hr cap. This is the assertion that catches a heal which "works"
// for the current prompt and throws the result away.
calls.length = 0;
await promptOnce('heal-sid-2', 'a completely different question about payment provider webhooks');
r.ok('the next prompt heals nothing: the write-back stuck',
  calls.filter((c) => c.url === '/v1/auth/runner-token/refresh').length === 0);

// A genuinely expired browser sign-in is not healable; it must fail closed.
writeFileSync(join(HOME, '.harbor/auth.json'), JSON.stringify({ runnerToken: 'expired', workspaceId: 'ws_test', apiUrl: API }));
const s = JSON.parse(readFileSync(join(HOME, '.claude/settings.json'), 'utf8'));
s.mcpServers.harbor.headers.Authorization = DEAD_BEARER;
writeFileSync(join(HOME, '.claude/settings.json'), JSON.stringify(s, null, 2));
calls.length = 0;
const expired = await promptOnce('heal-sid-3', 'how does the corpus ledger record atom retirement');
const expiredCtx = contextOf(expired) ?? '';
r.ok('an expired sign-in fails closed: no recall, exit 0', !expiredCtx.includes('<prior_knowledge>') && expired.status === 0);
r.ok('an expired sign-in stops at the rotate: no mint is attempted',
  calls.filter((c) => c.url?.includes('/context/setup/token')).length === 0);
// The capture bar is composed independently of recall on purpose - a `204` or
// an unreachable backend must not silence capture. So it still rides here, and
// that is the contract, not a leak.
r.ok('the capture bar still rides a turn the backend could not serve', expiredCtx.includes('<capture_bar>'));

// ─── the heal must write through a symlinked settings.json ───────────────────
//
// `~/.claude/settings.json` is often a symlink into a dotfiles repo. `rename(2)`
// replaces a symlink rather than following it, so the heal must write through
// the link or it detaches the repo and leaves a dead token in the dotfiles.
seedHome(HOME, { bearer: DEAD_BEARER, apiBase: API, origins: [ORIGIN], auth: { runnerToken: OLD_RUNNER, workspaceId: 'ws_test', apiUrl: API } });
const DOTFILES = join(HOME, 'dotfiles/settings.json');
mkdirSync(join(HOME, 'dotfiles'), { recursive: true });
renameSync(join(HOME, '.claude/settings.json'), DOTFILES);
symlinkSync(DOTFILES, join(HOME, '.claude/settings.json'));

await promptOnce('heal-sid-symlink', 'how does the corpus ledger record atom retirement');

r.ok('a symlinked settings.json is STILL a symlink after the heal',
  lstatSync(join(HOME, '.claude/settings.json')).isSymbolicLink(),
  'the heal replaced the link with a regular file, so the dotfiles repo is detached');
r.ok('the healed bearer landed in the DOTFILES repo, not a detached copy',
  JSON.parse(readFileSync(DOTFILES, 'utf8')).mcpServers.harbor.headers.Authorization === `Bearer ${NEW_MCP}`,
  JSON.parse(readFileSync(DOTFILES, 'utf8')).mcpServers.harbor.headers.Authorization);

// ─── the same heal, under Cursor ─────────────────────────────────────────────
//
// This drives Cursor's payload (no `prompt`, no `cwd`, `cursor_version` set), and
// the whole chain has to land in Cursor's vocabulary: mint under `cursor`,
// persist into `~/.cursor/mcp.json`, emit a top-level `additional_context`. All
// of it must hold in the same subprocess at the same time.
r.section('Cursor: its own payload, its own provider, its own file');

const AUTH_SEED = { runnerToken: OLD_RUNNER, workspaceId: 'ws_test', apiUrl: API };
const cursorSession = (id) =>
  runHook(
    'session-context.mjs',
    // `sessionStart`, the first event of a Cursor session, before any prompt.
    // Recall rides `beforeSubmitPrompt` too.
    cursorPayload({ sessionId: id, event: 'sessionStart', cwd: REPO_ROOT, transcriptPath: EMPTY }),
    { home: HOME }
  );
const mintsIn = (log) => log.filter((c) => c.url?.includes('/context/setup/token'));
const bundlesIn = (log) => log.filter((c) => c.url === '/v1/context/session-bundle');
const refreshesIn = (log) => log.filter((c) => c.url === '/v1/auth/runner-token/refresh');

seedHome(HOME, { cursorBearer: DEAD_BEARER, apiBase: API, origins: [ORIGIN], auth: AUTH_SEED });
writeTranscript(EMPTY, []);
calls.length = 0;
const cursorFirst = await cursorSession('heal-cursor-1');
const cursorCtx = contextOf(cursorFirst);

r.ok('the hook exits 0 under Cursor', cursorFirst.status === 0, cursorFirst.stderr.slice(0, 200));
r.ok('a dead Cursor bearer still serves the session', !!cursorCtx && cursorCtx.includes('healed'), cursorFirst.stdout.slice(0, 200));
// The heal is only worth anything if what comes back out is in the shape Cursor
// reads. A healed bundle emitted as `hookSpecificOutput` is discarded whole.
r.ok('the healed bundle is emitted as top-level `additional_context`',
  (() => {
    const payload = JSON.parse(cursorFirst.stdout || '{}');
    return typeof payload.additional_context === 'string' && payload.hookSpecificOutput === undefined;
  })(),
  cursorFirst.stdout.slice(0, 120));

r.ok('the mint named CURSOR as the provider', mintsIn(calls)[0] && JSON.parse(mintsIn(calls)[0].body || '{}').provider === 'cursor', mintsIn(calls)[0]?.body);
r.ok('the bundle was retried after healing', bundlesIn(calls).length === 2, `${bundlesIn(calls).length} bundle call(s)`);
// Not "a new bearer" - the bearer minted FOR CURSOR. This is the assertion the
// per-provider stub token exists for.
r.ok('the retry carried the bearer minted for Cursor', bundlesIn(calls)[1]?.auth === `Bearer ${NEW_CURSOR_MCP}`, bundlesIn(calls)[1]?.auth);

const cursorMcp = JSON.parse(readFileSync(join(HOME, '.cursor/mcp.json'), 'utf8'));
r.ok('the healed bearer is persisted into ~/.cursor/mcp.json',
  cursorMcp.mcpServers.harbor.headers.Authorization === `Bearer ${NEW_CURSOR_MCP}`,
  cursorMcp.mcpServers.harbor.headers.Authorization);
r.ok('the heal replaces only the Authorization value', cursorMcp.mcpServers.harbor.url === `${API}/mcp`);
// Replace-only, never create. A heal that CREATED Claude's file here would be
// guessing an MCP URL on a machine that has no Claude install - and the next
// `readActiveCredential` would then prefer that invented entry over Cursor's.
r.ok('and creates no ~/.claude/settings.json on a Cursor-only machine',
  !existsSync(join(HOME, '.claude/settings.json')));

calls.length = 0;
await cursorSession('heal-cursor-2');
r.ok('the next Cursor session heals nothing: the write-back stuck', refreshesIn(calls).length === 0, `${refreshesIn(calls).length} refresh call(s)`);

// ─── the three-way divergence ────────────────────────────────────────────────
//
// Claude's bearer is alive and first in file order, Cursor's is dead, and the
// session is Cursor's. This rules out a heal that reads Cursor's dead bearer,
// mints under `claude_code` and writes into Claude's file, which would leave the
// failed agent broken and rotate the one that was fine.
r.section('the three-way divergence: heal the agent that failed, and only it');

seedHome(HOME, {
  bearer: `Bearer ${LIVE_CLAUDE}`,
  cursorBearer: DEAD_BEARER,
  apiBase: API,
  origins: [ORIGIN],
  auth: AUTH_SEED,
});
writeTranscript(EMPTY, []);
const claudeBefore = readFileSync(join(HOME, '.claude/settings.json'), 'utf8');
calls.length = 0;
const divergent = await cursorSession('heal-cursor-divergent');

r.ok('the Cursor session is served', (contextOf(divergent) ?? '').includes('healed'), divergent.stdout.slice(0, 160));
// The PAYLOAD beats file order. Claude's live bearer sits earlier in the
// precedence and is deliberately not the one sent.
r.ok('the dead CURSOR bearer was the one presented, not Claude’s live one',
  bundlesIn(calls)[0]?.auth === DEAD_BEARER, bundlesIn(calls)[0]?.auth);
r.ok('the mint still named `cursor`', JSON.parse(mintsIn(calls)[0]?.body ?? '{}').provider === 'cursor', mintsIn(calls)[0]?.body);
r.ok('Cursor’s file holds the new bearer',
  JSON.parse(readFileSync(join(HOME, '.cursor/mcp.json'), 'utf8')).mcpServers.harbor.headers.Authorization === `Bearer ${NEW_CURSOR_MCP}`);
r.ok('Claude’s settings.json is byte-identical: the agent that did not fail was not touched',
  readFileSync(join(HOME, '.claude/settings.json'), 'utf8') === claudeBefore);

// ─── a commented mcp.json: read it, serve the session, keep the comments ─────
//
// Cursor parses JSONC, so the user may have annotated this file. The read must
// still find the bearer, or a commented file silently disables recall. The write
// must decline, or the heal erases the annotations to save a token it can
// re-mint next session.
r.section('a commented ~/.cursor/mcp.json: the read survives, the comments survive');

seedHome(HOME, { cursorBearer: DEAD_BEARER, apiBase: API, origins: [ORIGIN], auth: AUTH_SEED });
writeTranscript(EMPTY, []);
const COMMENTED = `{
  // my own note, in a file that is mine
  "mcpServers": {
    "harbor": { "url": "${API}/mcp", "headers": { "Authorization": "${DEAD_BEARER}" } }
  }
}
`;
writeFileSync(join(HOME, '.cursor/mcp.json'), COMMENTED);
calls.length = 0;
const commented = await cursorSession('heal-cursor-commented');

r.ok('a commented mcp.json is still read: the dead bearer is found and healed',
  (contextOf(commented) ?? '').includes('healed'), commented.stdout.slice(0, 160));
r.ok('the session is served with the freshly minted bearer',
  bundlesIn(calls).at(-1)?.auth === `Bearer ${NEW_CURSOR_MCP}`, bundlesIn(calls).at(-1)?.auth);
r.ok('the file is left exactly as the user wrote it, comments and all',
  readFileSync(join(HOME, '.cursor/mcp.json'), 'utf8') === COMMENTED);
// The cost of that refusal, stated rather than hidden: this machine re-mints
// once per session until the user runs `harbor init` again. That is the bounded
// half of "bounded, recoverable" - worth a gate, because the alternative failure
// (a heal that quietly stops working) looks identical from the user's side.
calls.length = 0;
await cursorSession('heal-cursor-commented-2');
r.ok('so the next session re-mints: the refusal is bounded, not silent breakage',
  mintsIn(calls).length === 1, `${mintsIn(calls).length} mint(s)`);

server.close();
rmSync(HOME, { recursive: true, force: true });
r.finish();
