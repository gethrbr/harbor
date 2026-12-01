#!/usr/bin/env node
// The hook robustness gate - "a hook must never break the user's session".
//
// What happens when everything around the hooks is wrong? They run inside
// somebody else's agent on every prompt, so a throw stops their terminal.
// The contract each script states in its own header, asserted from outside:
//   1. exit 0, always. Only exit 2 blocks a `UserPromptSubmit`.
//   2. never hang, even on a backend that accepts the socket and never answers.
//   3. stdout is empty or valid JSON (a half-written object is worse than silence).
//   4. stay inside ~/.harbor. A `session_id` is server-supplied data, not a path.
//
// Runs fully offline: the "backend" is a socket that never replies, plus a port
// with nothing behind it.

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { HOOKS_SRC, REPO_ROOT, createReporter, cursorPayload, repoOriginOf, scratchHome } from './_harness.mjs';

// Read off the hooks directory, never written out here. This gate's whole
// claim is that no hook can break the session, and a hardcoded list would
// silently exempt the newest script. `_`-prefixed files are imported, not
// executed, so they have no stdin contract to be hostile to.
const SCRIPTS = readdirSync(HOOKS_SRC)
  .filter((n) => n.endsWith('.mjs') && !n.startsWith('_'))
  .sort();

const ORIGIN = await repoOriginOf(REPO_ROOT);
if (!ORIGIN) {
  console.log('SKIP: no git origin on this checkout.');
  process.exit(0);
}

const r = createReporter('HOOK ROBUSTNESS GATE · a hook must never break the session');
const HOME = scratchHome('hooks');

// A black hole: accepts the connection, reads the body, never answers. This is
// the case a refused port does not cover - connection-refused fails fast, a
// silent peer is what actually hangs a terminal.
const heldOpen = [];
const blackHole = createServer((_req, res) => heldOpen.push(res));
await new Promise((resolve) => blackHole.listen(0, '127.0.0.1', resolve));
const BLACK_HOLE = `http://127.0.0.1:${blackHole.address().port}/v1`;

/**
 * A machine that looks fully installed, so the network path is actually entered.
 *
 * `agent` picks WHICH config carries the credential. It matters here and not
 * only in the install suite: under Cursor the hooks take a different read path
 * (JSONC, a different file) and a different write path, and a robustness gate
 * that only ever seeds Claude's file would exercise neither - every Cursor
 * payload would no-op at the credential read and exit 0 for the wrong reason,
 * which is precisely the shape of green this suite exists to refuse.
 */
function seed(apiBase, agent = 'claude') {
  rmSync(HOME, { recursive: true, force: true });
  mkdirSync(join(HOME, '.claude'), { recursive: true });
  mkdirSync(join(HOME, '.cursor'), { recursive: true });
  mkdirSync(join(HOME, '.harbor'), { recursive: true });
  const entry = JSON.stringify({ mcpServers: { harbor: { url: `${apiBase}/mcp`, headers: { Authorization: 'Bearer x' } } } });
  writeFileSync(join(HOME, agent === 'cursor' ? '.cursor/mcp.json' : '.claude/settings.json'), entry);
  writeFileSync(join(HOME, '.harbor/synced-origins.json'), JSON.stringify({ apiBase, origins: [ORIGIN] }));
}

const fixtures = join(HOME, 'fixtures');
function writeFixtures() {
  mkdirSync(fixtures, { recursive: true });
  const ok = join(fixtures, 'ok.jsonl');
  writeFileSync(ok, `${JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })}\n`);
  const huge = join(fixtures, 'huge.jsonl');
  writeFileSync(
    huge,
    Array.from({ length: 20000 }, (_, i) =>
      JSON.stringify({ message: { role: 'assistant', content: [{ type: 'text', text: `${'x'.repeat(200)}${i}` }] } })
    ).join('\n')
  );
  const binary = join(fixtures, 'binary.jsonl');
  writeFileSync(binary, Buffer.from([0x00, 0xff, 0xfe, 0x01, 0x02, 0x0a, 0x7b, 0x7d]));
  const truncated = join(fixtures, 'truncated.jsonl');
  writeFileSync(truncated, '{"message":{"role":"assistant","content":[{"type":"text","tex');
  return { ok, huge, binary, truncated };
}

/** Spawn a hook with a hard kill, so a hang is a RESULT rather than a hung suite. */
function runHookRaw(script, input, timeoutMs) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [join(HOOKS_SRC, script)], { env: { ...process.env, HOME: HOME } });
    let stdout = '';
    let stderr = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
      resolve({ stdout, stderr, status: 'TIMEOUT', ms: Date.now() - startedAt });
    }, timeoutMs);
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => {
      if (killed) return;
      clearTimeout(timer);
      resolve({ stdout, stderr, status, ms: Date.now() - startedAt });
    });
    child.stdin.on('error', () => {
      /* a hook that exits before reading stdin is allowed, not a broken pipe crash */
    });
    child.stdin.end(input);
  });
}

// ─── 1 + 3. hostile stdin ────────────────────────────────────────────────────

seed('http://127.0.0.1:1/v1'); // nothing listening: fails fast, exercises the error paths
const F = writeFixtures();

// Not a valid UTF-8 path, an ANSI escape, a CR, a lone surrogate: the things that
// arrive from a real terminal and a real model, not from a well-formed fixture.
const NASTY_TEXT = 'a b[31m\u{1F680}\r\n\t\uD800';

const CASES = [
  ['empty stdin', ''],
  ['not json at all', 'hello world'],
  ['json null', 'null'],
  ['json array', '[]'],
  ['json string', '"a string"'],
  ['json number', '42'],
  ['empty object', '{}'],
  ['missing session_id', JSON.stringify({ prompt: 'x', cwd: REPO_ROOT, transcript_path: F.ok })],
  ['every field null', JSON.stringify({ session_id: null, prompt: null, cwd: null, transcript_path: null })],
  ['every field the wrong type', JSON.stringify({ session_id: 123, prompt: {}, cwd: [], transcript_path: true })],
  ['transcript does not exist', JSON.stringify({ session_id: 'h1', prompt: 'x', cwd: REPO_ROOT, transcript_path: '/no/such/file.jsonl' })],
  ['transcript is a directory', JSON.stringify({ session_id: 'h2', prompt: 'x', cwd: REPO_ROOT, transcript_path: HOME })],
  ['transcript is binary', JSON.stringify({ session_id: 'h3', prompt: 'x', cwd: REPO_ROOT, transcript_path: F.binary })],
  ['transcript ends mid-token', JSON.stringify({ session_id: 'h4', prompt: 'x', cwd: REPO_ROOT, transcript_path: F.truncated })],
  ['transcript of 20k turns', JSON.stringify({ session_id: 'h5', prompt: 'x', cwd: REPO_ROOT, transcript_path: F.huge })],
  ['cwd does not exist', JSON.stringify({ session_id: 'h6', prompt: 'x', cwd: '/no/such/dir', transcript_path: F.ok })],
  ['a 1MB prompt', JSON.stringify({ session_id: 'h7', prompt: 'y'.repeat(1_000_000), cwd: REPO_ROOT, transcript_path: F.ok })],
  ['ANSI, CR and a lone surrogate', JSON.stringify({ session_id: 'h8', prompt: NASTY_TEXT, cwd: REPO_ROOT, transcript_path: F.ok })],
  ['200-deep nested json', JSON.stringify({ session_id: 'h9', prompt: 'x', cwd: REPO_ROOT, transcript_path: F.ok, extra: JSON.parse(`${'['.repeat(200)}${']'.repeat(200)}`) })],
];

for (const script of SCRIPTS) {
  r.section(`${script}: hostile input`);
  let exits = 0;
  let json = 0;
  const bad = [];
  for (const [name, input] of CASES) {
    const res = await runHookRaw(script, input, 30_000);
    if (res.status === 0) exits += 1;
    else bad.push(`${name} → exit=${res.status}${res.stderr.trim() ? ` (${res.stderr.trim().split('\n')[0].slice(0, 70)})` : ''}`);
    if (!res.stdout.trim()) json += 1;
    else {
      try {
        JSON.parse(res.stdout);
        json += 1;
      } catch {
        bad.push(`${name} → stdout is not JSON`);
      }
    }
  }
  r.ok(`exits 0 on all ${CASES.length} hostile inputs`, exits === CASES.length, bad.slice(0, 3).join(' · '));
  r.ok('stdout is always empty or valid JSON', json === CASES.length);
}

// ─── 2. a backend that accepts and never answers ─────────────────────────────

r.section('a backend that accepts the socket and NEVER answers');
seed(BLACK_HOLE);
writeFixtures();
// Generous: this asserts a self-timeout EXISTS, not that it is tuned. A hook that
// only returns because the suite killed it is the failure being ruled out.
const HANG_BUDGET_MS = 60_000;
for (const script of ['session-context.mjs', 'session-capture.mjs', 'session-toolcontext.mjs']) {
  const res = await runHookRaw(
    script,
    JSON.stringify({ session_id: 'hang-1', prompt: 'how does the corpus ledger record atom retirement', cwd: REPO_ROOT, transcript_path: F.ok }),
    HANG_BUDGET_MS
  );
  r.ok(
    `${script} returns on its own against a silent peer`,
    res.status === 0,
    res.status === 'TIMEOUT' ? `HUNG: still running after ${HANG_BUDGET_MS}ms, no self-timeout` : `exit=${res.status}`
  );
}

// ─── 4. a session_id is data, not a path ─────────────────────────────────────

r.section('`session_id` is server-supplied DATA, never a path');
seed('http://127.0.0.1:1/v1');
writeFixtures();
const ESCAPE_PROBE = join(HOME, 'ESCAPED-THE-SANDBOX');
const before = readdirSync(HOME).sort().join(',');
for (const sid of ['../../../../ESCAPED-THE-SANDBOX', '../ESCAPED-THE-SANDBOX', 'a/b/c', '..', '.']) {
  await runHookRaw('session-context.mjs', JSON.stringify({ session_id: sid, prompt: 'x', cwd: REPO_ROOT, transcript_path: F.ok }), 30_000);
}
r.ok('a traversing session_id writes nothing outside ~/.harbor', !existsSync(ESCAPE_PROBE) && !existsSync(`${ESCAPE_PROBE}.json`));
r.ok('and creates no stray sibling of ~/.harbor', readdirSync(HOME).sort().join(',') === before, readdirSync(HOME).sort().join(','));

// ─── 5. the same four contracts, in CURSOR's vocabulary ─────────────────────
//
// Under Cursor the fields, events and tools are named differently and the output
// has a different shape. The payload is built raw rather than through a
// validating helper, which could fix up a null root and test itself.

seed('http://127.0.0.1:1/v1', 'cursor');
const CF = writeFixtures();

/** A well-formed Cursor payload, before each case breaks one thing about it. */
const cursorBase = (sessionId, event = 'sessionStart') =>
  cursorPayload({ sessionId, event, cwd: REPO_ROOT, transcriptPath: CF.ok });
/** …with one field overwritten, INCLUDING with a value of the wrong type. */
const broken = (sessionId, event, patch) => ({ ...cursorBase(sessionId, event), ...patch });

const CURSOR_CASES = [
  ['a valid Cursor session payload', cursorBase('c0')],
  ['workspace_roots is empty', broken('c1', 'sessionStart', { workspace_roots: [] })],
  ['workspace_roots[0] is null', broken('c2', 'sessionStart', { workspace_roots: [null] })],
  ['workspace_roots[0] is a number', broken('c3', 'sessionStart', { workspace_roots: [42] })],
  ['workspace_roots[0] is an empty string', broken('c4', 'sessionStart', { workspace_roots: [''] })],
  ['workspace_roots is an object, not an array', broken('c5', 'sessionStart', { workspace_roots: { 0: REPO_ROOT } })],
  ['workspace_roots is a bare string', broken('c6', 'sessionStart', { workspace_roots: REPO_ROOT })],
  ['workspace_roots points nowhere', broken('c7', 'sessionStart', { workspace_roots: ['/no/such/dir'] })],
  // Both keys present and disagreeing. `cwd` wins, and the case exists because
  // "prefer whichever is truthy" and "prefer cwd" differ only when both are set.
  ['cwd AND workspace_roots, disagreeing', broken('c8', 'sessionStart', { cwd: REPO_ROOT, workspace_roots: ['/no/such/dir'] })],
  ['200-deep nested workspace_roots', broken('c9', 'sessionStart', { workspace_roots: JSON.parse(`${'['.repeat(200)}${']'.repeat(200)}`) })],
  // `cursor_version` is the whole attribution mechanism; a wrong type must read
  // as "not Cursor", never as a crash and never as a truthy hint.
  // These three carry a `prompt` because a payload that does not say Cursor is a
  // Claude payload, and recall requires a prompt there. Without it these cases
  // no-op before the output branch and the fallback arm is never exercised.
  ['cursor_version is a number', broken('c10', 'sessionStart', { cursor_version: 2026, cwd: REPO_ROOT, prompt: 'how does the corpus ledger record atom retirement' })],
  ['cursor_version is an empty string', broken('c11', 'sessionStart', { cursor_version: '', cwd: REPO_ROOT, prompt: 'how does the corpus ledger record atom retirement' })],
  ['cursor_version is an object', broken('c12', 'sessionStart', { cursor_version: {}, cwd: REPO_ROOT, prompt: 'how does the corpus ledger record atom retirement' })],
  ['an event name Cursor has not shipped yet', broken('c13', 'someFutureStep', {})],
  ['hook_event_name is null', broken('c14', 'sessionStart', { hook_event_name: null })],
  // Recall is registered here since the 3.17 app took context on it, and
  // Cursor's Claude bridge fires it too: a payload with nothing in it must not crash.
  ['beforeSubmitPrompt with an empty payload', broken('c15', 'beforeSubmitPrompt', {})],
  ['postToolUse with Cursor’s `Shell`', broken('c16', 'postToolUse', { tool_name: 'Shell', tool_input: { command: 'rm -rf /' } })],
  ['postToolUse with an unknown tool', broken('c17', 'postToolUse', { tool_name: 'SomeNewTool', tool_input: { file_path: CF.ok } })],
  ['preToolUse with `Shell` and no tool_input', broken('c18', 'preToolUse', { tool_name: 'Shell' })],
  ['a tool_input file_path full of ANSI and a lone surrogate', broken('c19', 'postToolUse', { tool_name: 'Write', tool_input: { file_path: NASTY_TEXT } })],
  ['a binary transcript, under Cursor', broken('c20', 'sessionEnd', { transcript_path: CF.binary })],
  ['no session_id', broken('c21', 'sessionStart', { session_id: undefined })],
];

/** Does this payload name Cursor the way `adoptHookInput` decides it does? */
const saysCursor = (payload) => typeof payload.cursor_version === 'string' && payload.cursor_version !== '';

for (const script of SCRIPTS) {
  r.section(`${script}: hostile input, Cursor vocabulary`);
  let exits = 0;
  let json = 0;
  let shaped = 0;
  let sawCursorShape = 0;
  let sawNestedShape = 0;
  const bad = [];
  for (const [name, payload] of CURSOR_CASES) {
    const res = await runHookRaw(script, JSON.stringify(payload), 30_000);
    if (res.status === 0) exits += 1;
    else bad.push(`${name} → exit=${res.status}${res.stderr.trim() ? ` (${res.stderr.trim().split('\n')[0].slice(0, 70)})` : ''}`);

    let parsed = null;
    if (!res.stdout.trim()) json += 1;
    else {
      try {
        parsed = JSON.parse(res.stdout);
        json += 1;
      } catch {
        bad.push(`${name} → stdout is not JSON`);
      }
    }
    // The contract that has no Claude equivalent. Cursor DISCARDS a nested
    // `hookSpecificOutput` - so emitting one under a Cursor payload is not a
    // wrong answer, it is silence that reads exactly like success: exit 0, valid
    // JSON, nothing delivered. The inverse costs just as much, which is why both
    // directions are asserted rather than just the one we changed.
    const wrongShape = parsed && (saysCursor(payload) ? parsed.hookSpecificOutput !== undefined : parsed.additional_context !== undefined);
    if (wrongShape) bad.push(`${name} → emitted the other agent's output shape`);
    else shaped += 1;
    if (parsed?.additional_context !== undefined) sawCursorShape += 1;
    if (parsed?.hookSpecificOutput !== undefined) sawNestedShape += 1;
  }
  r.ok(`exits 0 on all ${CURSOR_CASES.length} hostile Cursor inputs`, exits === CURSOR_CASES.length, bad.slice(0, 3).join(' · '));
  r.ok('stdout is always empty or valid JSON', json === CURSOR_CASES.length);
  r.ok('never emits the other agent’s output shape', shaped === CURSOR_CASES.length, bad.filter((b) => b.includes('output shape')).slice(0, 2).join(' · '));
  // The assertion above is satisfied by silence, and three of these four
  // scripts are legitimately silent on every one of these payloads. For the one
  // that is not, prove BOTH arms of the branch actually ran - otherwise the day
  // recall stops emitting anything at all, this section stays green and reads
  // like coverage.
  if (script === 'session-context.mjs') {
    r.ok('…and it is not vacuous: both output shapes were actually produced',
      sawCursorShape > 0 && sawNestedShape > 0,
      `${sawCursorShape} cursor-shaped, ${sawNestedShape} nested: a 0 means the branch never ran`);
  }
}

// ─── 6. a hostile ~/.cursor/mcp.json ─────────────────────────────────────────
//
// Cursor's config is JSONC and the user owns it, so the reader runs a comment
// stripper over whatever is there before parsing. It must not throw, and it must
// not rewrite: a heal that "repairs" a config it failed to understand would
// delete the user's own MCP servers.

r.section('a hostile ~/.cursor/mcp.json: never throws, never rewrites');

const CURSOR_MCP = join(HOME, '.cursor/mcp.json');
const BROKEN_CONFIGS = [
  ['binary bytes', Buffer.from([0x00, 0xff, 0xfe, 0x7b, 0x22, 0x0a])],
  ['truncated mid-token', '{"mcpServers":{"harbor":{"url":"http://x/mcp","headers":{"Auth'],
  ['an array at the root', '[]'],
  ['mcpServers is an array', '{"mcpServers":[]}'],
  ['the harbor entry is a string', '{"mcpServers":{"harbor":"nope"}}'],
  ['Authorization is a number', '{"mcpServers":{"harbor":{"url":"http://x/mcp","headers":{"Authorization":404}}}}'],
  ['a trailing comma: JSONC-legal, JSON.parse-fatal', '{"mcpServers":{"harbor":{"url":"http://x/mcp"},},}'],
  ['an unterminated block comment', '/* {"mcpServers":{}}'],
  ['a comment marker inside a STRING value', '{"mcpServers":{"harbor":{"url":"http://x/mcp","headers":{"Authorization":"Bearer //not-a-comment"}}}}'],
  ['empty file', ''],
  ['1MB of whitespace', ' '.repeat(1_000_000)],
];

let cfgExits = 0;
let cfgUntouched = 0;
const cfgBad = [];
for (const [name, contents] of BROKEN_CONFIGS) {
  writeFileSync(CURSOR_MCP, contents);
  const beforeBytes = readFileSync(CURSOR_MCP);
  const res = await runHookRaw('session-context.mjs', JSON.stringify(cursorBase(`cfg-${cfgExits}`)), 30_000);
  if (res.status === 0) cfgExits += 1;
  else cfgBad.push(`${name} → exit=${res.status}`);
  if (readFileSync(CURSOR_MCP).equals(beforeBytes)) cfgUntouched += 1;
  else cfgBad.push(`${name} → the hook REWROTE the user's config`);
}
r.ok(`exits 0 on all ${BROKEN_CONFIGS.length} malformed Cursor configs`, cfgExits === BROKEN_CONFIGS.length, cfgBad.slice(0, 3).join(' · '));
r.ok('and leaves every one of them byte-identical', cfgUntouched === BROKEN_CONFIGS.length, cfgBad.filter((b) => b.includes('REWROTE')).join(' · '));

// `~/.cursor/mcp.json` as a DIRECTORY - the read is an EISDIR, not a parse error,
// so it takes a different branch than every case above.
rmSync(CURSOR_MCP, { force: true });
mkdirSync(CURSOR_MCP, { recursive: true });
const asDir = await runHookRaw('session-context.mjs', JSON.stringify(cursorBase('cfg-dir')), 30_000);
r.ok('a ~/.cursor/mcp.json that is a DIRECTORY exits 0', asDir.status === 0, `exit=${asDir.status}`);
r.ok('and writes no output rather than half of one', !asDir.stdout.trim() || (() => { try { JSON.parse(asDir.stdout); return true; } catch { return false; } })());

// ─── 7. `session_id` is data under Cursor too ────────────────────────────────
//
// The traversal probe again, in the vocabulary that reaches a DIFFERENT branch:
// the Cursor payload takes the `workspace_roots` path into the same marker
// write. A guard applied where `cwd` is read and not where the session id is
// used would pass section 4 and fail here.

r.section('`session_id` is DATA under a Cursor payload too');
seed('http://127.0.0.1:1/v1', 'cursor');
writeFixtures();
const CURSOR_ESCAPE = join(HOME, 'CURSOR-ESCAPED-THE-SANDBOX');
const cursorBefore = readdirSync(HOME).sort().join(',');
const cursorConfigBefore = readFileSync(CURSOR_MCP, 'utf8');
for (const sid of ['../../../../CURSOR-ESCAPED-THE-SANDBOX', '../CURSOR-ESCAPED-THE-SANDBOX', 'a/b/c', '..', '.']) {
  await runHookRaw('session-context.mjs', JSON.stringify({ ...cursorBase('placeholder'), session_id: sid }), 30_000);
}
r.ok('a traversing session_id writes nothing outside ~/.harbor', !existsSync(CURSOR_ESCAPE) && !existsSync(`${CURSOR_ESCAPE}.json`));
r.ok('and creates no stray sibling of ~/.harbor', readdirSync(HOME).sort().join(',') === cursorBefore, readdirSync(HOME).sort().join(','));
r.ok('and never touches ~/.cursor/mcp.json on the way', readFileSync(CURSOR_MCP, 'utf8') === cursorConfigBefore);

// ─── 8. the silent peer, under Cursor ────────────────────────────────────────
//
// Section 2 proved the self-timeout on the Claude path. Under Cursor the recall
// call is made from a different event on a different code path, and Cursor's own
// hook timeout is measured in SECONDS with a 60s default - so a hook that only
// returns because the agent killed it would look identical to one that answered.

r.section('a silent peer, under a Cursor session');
seed(BLACK_HOLE, 'cursor');
writeFixtures();
for (const script of ['session-context.mjs', 'session-toolcontext.mjs']) {
  const res = await runHookRaw(
    script,
    JSON.stringify(broken('cursor-hang-1', script === 'session-context.mjs' ? 'sessionStart' : 'postToolUse', { tool_name: 'Write', tool_input: { file_path: CF.ok } })),
    HANG_BUDGET_MS
  );
  r.ok(
    `${script} returns on its own under Cursor`,
    res.status === 0,
    res.status === 'TIMEOUT' ? `HUNG: still running after ${HANG_BUDGET_MS}ms, no self-timeout` : `exit=${res.status}`
  );
}

// ─── the failure has to say WHICH failure ────────────────────────────────────
//
// Every assertion above proves a hostile network cannot break the session. This
// one proves the row left behind says why: a timeout, a refused connection and a
// TLS error must be distinguishable in the telemetry.

r.section('a transport failure names its cause');

const outcomeDetails = (home, sid) => {
  try {
    return readFileSync(join(home, '.harbor/recall-outcomes.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((o) => o.sessionId === sid && o.outcome === 'request-failed')
      .map((o) => o.detail ?? '');
  } catch {
    return [];
  }
};

// A port that was bound and then closed - a REFUSED connection, which fails fast.
// (Port 1 would not do: undici rejects it as a "bad port" before it ever connects,
// so the test would assert on its own artefact rather than on a real refusal.)
const probe = createServer();
await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
const refusedPort = probe.address().port;
await new Promise((resolve) => probe.close(resolve));

seed(`http://127.0.0.1:${refusedPort}/v1`);
writeFixtures();
await runHookRaw('session-context.mjs', JSON.stringify({ session_id: 'why-refused', prompt: 'the connector proof pipeline and its source units', cwd: REPO_ROOT, transcript_path: CF.ok }), HANG_BUDGET_MS);
const refusedDetail = outcomeDetails(HOME, 'why-refused');
r.ok('a refused connection is recorded as ECONNREFUSED, not as "network"', refusedDetail.some((d) => d.includes('ECONNREFUSED')), refusedDetail.join(',') || '(no row)');

seed(BLACK_HOLE);
writeFixtures();
await runHookRaw('session-context.mjs', JSON.stringify({ session_id: 'why-timeout', prompt: 'the connector proof pipeline and its source units', cwd: REPO_ROOT, transcript_path: CF.ok }), HANG_BUDGET_MS);
const timeoutDetail = outcomeDetails(HOME, 'why-timeout');
r.ok('a peer that never answers is recorded as a timeout', timeoutDetail.some((d) => d.includes('timeout')), timeoutDetail.join(',') || '(no row)');
r.ok('...and the two are distinguishable', JSON.stringify(refusedDetail) !== JSON.stringify(timeoutDetail));

blackHole.close();
for (const res of heldOpen) res.destroy();
r.finish();
