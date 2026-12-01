#!/usr/bin/env node
// The loop, end to end, against a live backend.
//
// Covers what unit tests cannot: whether a real prompt in a bound repo comes back
// with Harbor context, whether a session's books get closed, and whether the two
// arms stop when the user says stop. Assertions are on observables: hook stdout,
// marker files, backend responses.
//
// Needs a backend at the `apiBase` in your `~/.harbor/synced-origins.json` (or
// `$HARBOR_E2E_API`) and a valid MCP bearer in your `~/.claude/settings.json`,
// both read-only. Hooks run against a scratch `HOME`. Each served bundle writes
// a `sessionRetrievalLog` row under an `e2e-*` session id; sweep them afterwards.

import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  REPO_ROOT,
  assistantText,
  captureLatchPath,
  contextOf,
  createReporter,
  discoverLiveTarget,
  editTurn,
  markerPath,
  readMarker,
  repoOriginOf,
  runHook,
  scratchHome,
  seedHome,
  spawnAsync,
  writeTranscript,
} from './_harness.mjs';

const target = discoverLiveTarget();
if (!target) {
  console.log('SKIP: this machine has no harbor install to borrow a backend + bearer from.');
  process.exit(0);
}
const ORIGIN = await repoOriginOf(REPO_ROOT);
if (!ORIGIN) {
  console.log('SKIP: no git origin on this checkout.');
  process.exit(0);
}

/**
 * Is the backend actually there?
 *
 * The hooks fail closed by design: when the backend is unreachable they inject
 * nothing and exit 0, which is correct behaviour and indistinguishable, from
 * inside this suite, from "recall is broken". A dev backend restarting under its
 * watcher therefore renders as a wall of red in section A. Checked before and
 * after the run so a mid-run disappearance is named as such.
 */
async function backendReachable() {
  try {
    const res = await fetch(`${target.apiBase}/health`, { method: 'GET' });
    return res.status < 500;
  } catch {
    return false;
  }
}

if (!(await backendReachable())) {
  console.log(`\n  ⚠ BACKEND UNREACHABLE at ${target.apiBase}: this suite is live and cannot run.`);
  console.log('    Start it and re-run:  npm run dev -w @harbor/backend   # :8100');
  console.log('    (Not a CLI failure. The offline gate is `npm run e2e:offline`.)\n');
  process.exit(3);
}

const RUN = process.env.HARBOR_E2E_RUN ?? String(process.pid);
const HOME = scratchHome('loop');
const r = createReporter(`CLI LOOP E2E · live · run ${RUN}`);
const sid = (name) => `e2e-${RUN}-${name}`;

const fixtures = join(HOME, 'fixtures');
const EMPTY = writeTranscript(join(fixtures, 'empty.jsonl'), []);
const T_REPO = writeTranscript(join(fixtures, 'repo-edit.jsonl'), [
  editTurn(join(REPO_ROOT, 'packages/cli/src/api.ts')),
]);
const T_SCRATCH = writeTranscript(join(fixtures, 'scratch-edit.jsonl'), [editTurn('/tmp/throwaway.py')]);
const T_NODE_MODULES = writeTranscript(join(fixtures, 'node-modules.jsonl'), [
  editTurn(join(REPO_ROOT, 'node_modules/foo/index.js')),
]);

const fresh = (opts = {}) =>
  seedHome(HOME, { bearer: target.bearer, apiBase: target.apiBase, mcpUrl: target.mcpUrl, origins: [ORIGIN], ...opts });

// Re-seeding wipes HOME, so the fixtures live outside it in spirit - rewrite them.
const reseed = (opts = {}) => {
  fresh(opts);
  writeTranscript(EMPTY, []);
  writeTranscript(T_REPO, [editTurn(join(REPO_ROOT, 'packages/cli/src/api.ts'))]);
  writeTranscript(T_SCRATCH, [editTurn('/tmp/throwaway.py')]);
  writeTranscript(T_NODE_MODULES, [editTurn(join(REPO_ROOT, 'node_modules/foo/index.js'))]);
};

const promptPayload = (id, text, transcript = EMPTY) => ({
  session_id: id,
  prompt: text,
  cwd: REPO_ROOT,
  transcript_path: transcript,
});
const prompt = (id, text, transcript) => runHook('session-context.mjs', promptPayload(id, text, transcript), { home: HOME });
const stop = (id, transcript, extra = {}) =>
  runHook('session-capture.mjs', { session_id: id, cwd: REPO_ROOT, transcript_path: transcript, ...extra }, { home: HOME });

async function api(path, body, bearer = target.bearer) {
  // A transport failure is an environment verdict, not a product one (a backend
  // restarting is enough to cause it). Say so and stop, rather than let a raw
  // `fetch failed` stack read like a regression in the thing under test.
  let res;
  try {
    res = await fetch(`${target.apiBase}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: bearer },
      body: JSON.stringify(body),
    });
  } catch (err) {
    const cause = err?.cause?.code ?? err?.cause?.errors?.[0]?.code ?? err?.message;
    console.log(`\n  ⚠ BACKEND UNREACHABLE at ${target.apiBase}${path} (${cause}).`);
    console.log('    This is the environment, NOT the CLI. Start the dev backend and re-run:');
    console.log('      npm run dev -w @harbor/backend   # :8100');
    console.log('    Results above this line are still valid; everything after it never ran.\n');
    process.exit(3);
  }
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    /* 204 */
  }
  return { status: res.status, body: parsed };
}

// A recall query with enough distinctive signal to rank against a real corpus.
const TOPIC = 'how does the corpus ledger record atom retirement in the knowledge graph';
const OTHER_TOPIC = 'payment webhook signature verification and invoice reconciliation';

reseed();

// ── A. the recall arm ────────────────────────────────────────────────────────
r.section('A. RECALL ARM: injection');

const sidA = sid('recall');
const a1 = await prompt(sidA, TOPIC);
const ctxA1 = contextOf(a1);
r.ok('turn 1 exits 0', a1.status === 0, `status=${a1.status}`);
r.ok('turn 1 injects a <prior_knowledge> block', !!ctxA1 && ctxA1.includes('<prior_knowledge>'));
r.ok('the hook adds the outer fence, the server the inner', !!ctxA1 && ctxA1.includes('<knowledge_graph>'));
r.ok('served atoms are numbered [#n] (the citation namespace)', !!ctxA1 && /\[#1\]/.test(ctxA1));
r.ok('the capture bar rides turn 1', !!ctxA1 && ctxA1.includes('<capture_bar>'));
r.ok('nothing is written to stderr', a1.stderr.trim() === '', a1.stderr.slice(0, 200));

const mA = readMarker(HOME, sidA);
r.ok('a marker is written, unreported', mA?.reported === false);
r.ok('the marker seeds the change-detector signature', Array.isArray(mA?.signature) && mA.signature.includes('corpus'));
r.ok('the marker carries transcriptPath (a future drain must scrape it)', typeof mA?.transcriptPath === 'string' && mA.transcriptPath !== '');

const a2 = await prompt(sidA, 'more about the corpus ledger and atom retirement');
r.ok('an on-topic turn 2 injects nothing (no-shift gate)', contextOf(a2) === null);

const a3 = await prompt(sidA, OTHER_TOPIC);
const ctxA3 = contextOf(a3);
if (ctxA3) {
  r.ok('a topic shift fires a delta', ctxA3.includes('context surfaced for this turn:'));
  r.ok('the delta omits always-on rules (includeAlwaysInject:false)', !ctxA3.includes('Always-On Rules'));
  r.ok('the delta does not re-inject the capture bar', !ctxA3.includes('<capture_bar>'));
} else {
  r.note('the shift query served nothing on this corpus: delta path ran, content not assertable');
}

r.ok('pure chatter injects nothing', contextOf(await prompt(sidA, 'ok thanks')) === null);

const unbound = sid('unbound');
const a5 = await runHook('session-context.mjs', { ...promptPayload(unbound, TOPIC), cwd: '/tmp' }, { home: HOME });
r.ok('an unlisted repo injects nothing (the engagement gate)', contextOf(a5) === null);
r.ok('an unlisted repo writes no marker: zero egress', readMarker(HOME, unbound) === null);

rmSync(join(HOME, '.harbor/synced-origins.json'), { force: true });
const a6 = await prompt(sid('nocfg'), TOPIC);
r.ok('hooks installed but origins unsynced ⇒ silent no-op, exit 0', contextOf(a6) === null && a6.status === 0);
reseed();

const a7 = await spawnAsync(process.execPath, [join(REPO_ROOT, 'packages/cli/hooks/session-context.mjs')], {
  env: { HOME },
  input: 'not json at all',
});
r.ok('malformed stdin exits 0: a hook must never block a prompt', a7.status === 0 && a7.stdout.trim() === '');

// ── B. the capture arm ───────────────────────────────────────────────────────
r.section('B. CAPTURE ARM: the learning back-loop');

r.ok('a scratch-only session does not arm capture (substance gate)', (await stop(sid('ro'), T_SCRATCH)).stdout.trim() === '');
r.ok('no latch is written for a non-substantive session', !(await import('node:fs')).existsSync(captureLatchPath(HOME, sid('ro'))));
r.ok('a node_modules-only session does not arm capture', (await stop(sid('nm'), T_NODE_MODULES)).stdout.trim() === '');

const sidB = sid('capture');
const b2 = await stop(sidB, T_REPO);
let block = null;
try {
  block = JSON.parse(b2.stdout);
} catch {
  /* asserted next */
}
r.ok('a repo edit arms exactly one capture pass', block?.decision === 'block', b2.stdout.slice(0, 200));
r.ok('the trigger names the tool and the bar', /harbor_record_learning/.test(block?.reason ?? '') && /capture_bar/.test(block?.reason ?? ''));
r.ok('the trigger is ONE line (the bar rides the silent channel)', (block?.reason ?? '').split('\n').length === 1);
r.ok('a latch is written', (await import('node:fs')).existsSync(captureLatchPath(HOME, sidB)));
r.ok('a second Stop does not re-fire (once-per-session latch)', (await stop(sidB, T_REPO)).stdout.trim() === '');
r.ok('stop_hook_active short-circuits (no block loop)', (await stop(sid('active'), T_REPO, { stop_hook_active: true })).stdout.trim() === '');

const b5 = await runHook('session-capture.mjs', { session_id: sid('unbound-stop'), cwd: '/tmp', transcript_path: T_REPO }, { home: HOME });
r.ok('an unlisted repo never forces a turn', b5.stdout.trim() === '');

// ── C. the return leg ────────────────────────────────────────────────────────
r.section('C. RETURN LEG: reinforcement, citation, and the drain');

const sidC = sid('close');
const c0 = await prompt(sidC, TOPIC);
const ctxC0 = contextOf(c0);
r.ok('a bundle was served to close against', !!ctxC0 && /\[#1\]/.test(ctxC0));
const ordinals = [...(ctxC0 ?? '').matchAll(/\[#(\d+)\]/g)].map((m) => Number(m[1]));

const T_CITED = writeTranscript(join(fixtures, 'cited.jsonl'), [
  editTurn(join(REPO_ROOT, 'packages/cli/src/api.ts')),
  assistantText(`Done. harbor-applied: ${ordinals.slice(0, 2).map((n) => `#${n}`).join(' ')}`),
]);

const c1 = await runHook('session-report.mjs', { session_id: sidC, transcript_path: T_CITED }, { home: HOME });
r.ok('the SessionEnd report exits 0', c1.status === 0);
r.ok('the marker flips reported:true only on a confirmed 200', readMarker(HOME, sidC)?.reported === true);

const replay = await api('/context/session-report', { sessionId: sidC, citedOrdinals: ordinals.slice(0, 2) });
r.ok('a replayed report reinforces nothing (drain is read-once)', replay.status === 200 && replay.body?.reinforced === 0, JSON.stringify(replay.body));

// Forgery: an ordinal the server never issued, plus client-supplied atomIds.
const sidF = sid('forge');
await prompt(sidF, TOPIC);
const forged = await api('/context/session-report', {
  sessionId: sidF,
  citedOrdinals: [9999],
  atomIds: ['forged-atom-id'],
});
r.ok('a forged ordinal resolves to nothing', forged.body?.cited === 0, JSON.stringify(forged.body));
r.ok('client-supplied atomIds are ignored (reinforcement is server-authoritative)',
  forged.status === 200 && typeof forged.body?.reinforced === 'number');

// The drain: a session killed before SessionEnd is closed by the NEXT prompt.
const sidCrashed = sid('crashed');
await prompt(sidCrashed, TOPIC, T_CITED);
const crashed = readMarker(HOME, sidCrashed);
r.ok('a crashed session leaves an unreported marker', crashed?.reported === false);
writeFileSync(
  markerPath(HOME, sidCrashed),
  JSON.stringify({ ...crashed, lastSeenAt: new Date(Date.now() - 45 * 60 * 1000).toISOString() })
);
await prompt(sid('next'), TOPIC);
r.ok('the next session drains the idle marker (the write-back)', readMarker(HOME, sidCrashed)?.reported === true);

// Liveness: a session still prompting elsewhere must not have its books closed.
const sidLive = sid('live');
await prompt(sidLive, TOPIC);
await prompt(sid('other'), TOPIC);
r.ok('a LIVE parallel session is left alone (idle ≠ "not me")', readMarker(HOME, sidLive)?.reported === false);

// ── D. the off switch ────────────────────────────────────────────────────────
r.section('D. THE OFF SWITCH');

reseed({ pause: { global: null, repos: { [ORIGIN]: 'off' } } });
const sidOff = sid('off');
r.ok('off ⇒ no injection', contextOf(await prompt(sidOff, TOPIC)) === null);
r.ok('off ⇒ no marker, so the whole session lifecycle is off', readMarker(HOME, sidOff) === null);
r.ok('off ⇒ no forced capture pass', (await stop(sidOff, T_REPO)).stdout.trim() === '');

reseed({ pause: { global: null, repos: { [ORIGIN]: 'capture' } } });
const sidCapOff = sid('capoff');
const dCap = contextOf(await prompt(sidCapOff, TOPIC));
r.ok('off --capture keeps recall alive', !!dCap && dCap.includes('<prior_knowledge>'));
r.ok('off --capture drops the capture bar', !!dCap && !dCap.includes('<capture_bar>'));
r.ok('off --capture ⇒ no forced pass', (await stop(sidCapOff, T_REPO)).stdout.trim() === '');

reseed();
const dOn = contextOf(await prompt(sid('on'), TOPIC));
r.ok('on restores both arms without re-running init', !!dOn && dOn.includes('<capture_bar>'));

// ── E. the auth contract the self-heal depends on ────────────────────────────
r.section('E. AUTH CONTRACT: 401 is the self-heal\'s only trigger');

// The heal's first call ROTATES the runner token, so the full sequence is driven
// against a stub in `heal.e2e.mjs`. What must hold HERE is the server half: every
// unusable bearer answers 401, because `postJson` re-mints on 401 and nothing else.
const parts = target.bearer.replace('Bearer ', '').split('.');
const tampered = [...parts];
tampered[2] = parts[2].slice(0, -4) + (parts[2].slice(-4) === 'AAAA' ? 'BBBB' : 'AAAA');
const e1 = await api('/context/session-bundle', { taskContext: TOPIC, sessionId: sid('401'), originUrl: ORIGIN }, `Bearer ${tampered.join('.')}`);
r.ok('a revoked/tampered bearer answers 401', e1.status === 401, `got ${e1.status}`);

// A base64url decode that throws on a segment with non-zero trailing bits would
// 500 on a corrupted bearer. A 500 is not 401, so the heal would never fire and
// the loop would go inert.
const misaligned = [...parts];
misaligned[2] = parts[2].slice(0, -1) + 'G';
const e2 = await api('/context/session-bundle', { taskContext: TOPIC, sessionId: sid('500'), originUrl: ORIGIN }, `Bearer ${misaligned.join('.')}`);
r.ok('a CORRUPTED bearer also answers 401, never 500', e2.status === 401, `got ${e2.status}: the heal cannot fire on this`);
r.ok('an auth failure leaks no stack trace', !e2.body?.stack);

rmSync(HOME, { recursive: true, force: true });
// Postflight: if anything went red, was the backend even up the whole time?
if (!(await backendReachable())) {
  r.note('🚨 THE BACKEND WENT AWAY DURING THIS RUN: treat every failure above as suspect');
  r.note('   and re-run once it is back before believing any of it.');
}

r.finish();
