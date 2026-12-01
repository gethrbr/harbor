#!/usr/bin/env node
// The capture net's decision gate: when does the forced pass fire, and when does
// it fire again? (`hooks.e2e.mjs` covers breaking the script from outside and
// `loop.e2e.mjs` the live backend; neither covers the decision itself.)
//
// Fully offline: every gate the hook consults before it decides (origin
// allowlist, per-repo arm, bearer, transcript) is a local file read.
//
// `session-capture.mjs` writes its once-per-session latch before it emits the
// Stop block, so the latch records attempted, not completed. A pass the user
// declined or the server refused never ran, and must not be counted as one.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  REPO_ROOT,
  assistantText,
  at,
  captureLatchPath,
  captureTriggerTurn,
  codexPatchTurn,
  codexRecordTurn,
  codexTriggerTurn,
  createReporter,
  cursorEditTurn,
  cursorRecordTurn,
  cursorTriggerTurn,
  cursorUserTurn,
  codexUserTurn,
  editTurn,
  readRuleNote,
  recordLearningTurn,
  recordedResultTurn,
  failedResultTurn,
  rejectedResultTurn,
  repoOriginOf,
  runHook,
  scratchHome,
  seedHome,
  userTurn,
  writeRuleNote,
  writeTranscript,
} from './_harness.mjs';

const ORIGIN = await repoOriginOf(REPO_ROOT);
if (!ORIGIN) {
  console.log('SKIP: no git origin on this checkout.');
  process.exit(0);
}

const r = createReporter('CAPTURE NET · when the forced pass fires, and when it fires again');
const HOME = scratchHome('capture');

// A machine that looks installed. `apiBase` is a port with nothing behind it: the
// paths under test decide and return before any request, so an unreachable backend
// is the proof that they never needed one.
seedHome(HOME, {
  bearer: 'Bearer x',
  apiBase: 'http://127.0.0.1:1/v1',
  origins: [ORIGIN],
});

const stop = (id, transcript, extra = {}) =>
  runHook(
    'session-capture.mjs',
    { session_id: id, cwd: REPO_ROOT, transcript_path: transcript, ...extra },
    { home: HOME }
  );

/** The Stop block's decision, or null when the hook let the agent stop. */
const decisionOf = (result) => {
  if (!result.stdout.trim()) return null;
  try {
    return JSON.parse(result.stdout).decision ?? null;
  } catch {
    return null;
  }
};
const fired = (result) => decisionOf(result) === 'block';
const latch = (id) => {
  try {
    return JSON.parse(readFileSync(captureLatchPath(HOME, id), 'utf8'));
  } catch {
    return null;
  }
};

// Transcripts. `WORK` is the substance gate's input; the rest replay a pass that
// already rode out and then ended in one of the three ways it can end.
const t = (name, entries) => writeTranscript(join(HOME, `t-${name}.jsonl`), entries);
const WORK = [editTurn(join(REPO_ROOT, 'package.json'))];
const T_WORK = t('work', WORK);
const T_REJECTED = t('rejected', [...WORK, captureTriggerTurn(), recordLearningTurn('tu_1'), rejectedResultTurn('tu_1')]);
const T_FAILED = t('failed', [...WORK, captureTriggerTurn(), recordLearningTurn('tu_1'), failedResultTurn('tu_1')]);
const T_LANDED = t('landed', [...WORK, captureTriggerTurn(), recordLearningTurn('tu_1'), recordedResultTurn('tu_1')]);
const T_NOTHING = t('nothing', [...WORK, captureTriggerTurn(), assistantText('Nothing here clears the bar.')]);
const T_SCRATCH = t('scratch', [editTurn('/tmp/scratch/x.md')]);

// ── A. the gate, unchanged ───────────────────────────────────────────────────
r.section('A. THE FORCED PASS: one per session, on real work only');

r.ok('a session that touched nothing in the repo never fires', !fired(await stop('cap-ro', T_SCRATCH)));
r.ok('...and leaves no latch behind', !existsSync(captureLatchPath(HOME, 'cap-ro')));

const first = await stop('cap-once', T_WORK);
r.ok('a repo edit arms exactly one capture pass', fired(first), first.stdout.slice(0, 160));
r.ok('the trigger names the tool and the bar', /harbor_record_learning/.test(JSON.parse(first.stdout).reason) && /capture_bar/.test(JSON.parse(first.stdout).reason));
r.ok('a latch is written, starting at zero retries', latch('cap-once')?.retries === 0);
r.ok('a second Stop on a transcript with no pass in it does not re-fire', !fired(await stop('cap-once', T_WORK)));
r.ok('...and that decision is SETTLED, so no later turn re-reads the transcript', latch('cap-once')?.settled === true);
r.ok('stop_hook_active short-circuits (no block loop)', !fired(await stop('cap-active', T_WORK, { stop_hook_active: true })));

// ── B. a rejected pass never ran ─────────────────────────────────────────────
r.section('B. A REJECTED PASS: the 2h 32m that session 8d17535c lost');

r.ok('the pass fires', fired(await stop('cap-rej', T_WORK)));
const rearm = await stop('cap-rej', T_REJECTED);
r.ok('a REJECTED pass re-arms, because it never ran', fired(rearm), rearm.stdout.slice(0, 160));
r.ok('...and the retry is counted on the latch', latch('cap-rej')?.retries === 1);
r.ok('...and a second rejection STOPS (one retry, never a per-turn nag)', !fired(await stop('cap-rej', T_REJECTED)));

// ── B, again. a pass the SERVER refused never ran either ─────────────────────
r.section('B, again. A FAILED PASS: the same loss, arriving from the other side');

r.ok('the pass fires', fired(await stop('cap-fail', T_WORK)));
const refire = await stop('cap-fail', T_FAILED);
r.ok('a pass the SERVER refused re-arms, because nothing was written', fired(refire), refire.stdout.slice(0, 160));
// `writeCaptureMarker` omits `settled` on a re-arm rather than writing `false`,
// so this checks the latch exists and is not settled: `?.settled !== true` alone
// would also pass against no latch at all.
r.ok('...and the latch stays OPEN rather than settling on a write that never happened', latch('cap-fail') !== null && latch('cap-fail').settled !== true);
r.ok('...and the retry is counted, exactly as a decline is', latch('cap-fail')?.retries === 1);
r.ok('...and a second failure STOPS (one retry, never a per-turn nag)', !fired(await stop('cap-fail', T_FAILED)));

// ── C. the two outcomes that do not re-arm ─────────────────────────────────
r.section('C. A PASS THAT RAN: landing and declining both count');

r.ok('the pass fires', fired(await stop('cap-landed', T_WORK)));
r.ok('a pass that LANDED does not re-arm', !fired(await stop('cap-landed', T_LANDED)));
r.ok('...and settles', latch('cap-landed')?.settled === true);

r.ok('the pass fires', fired(await stop('cap-none', T_WORK)));
// The bar tells the model "zero is the normal outcome". A net that re-asked after
// an honest "nothing qualified" would be arguing with its own instruction.
r.ok('a pass that recorded NOTHING does not re-arm', !fired(await stop('cap-none', T_NOTHING)));
r.ok('...and settles', latch('cap-none')?.settled === true);

// ── D. degrade toward today's behaviour ──────────────────────────────────────
r.section('D. WHEN THE TRANSCRIPT CANNOT ANSWER');

r.ok('the pass fires', fired(await stop('cap-gone', T_WORK)));
// An unreadable transcript must behave exactly as the bare `hasCaptureMarker` did:
// stop. The re-arm is an exception carved out of the latch, never a weakening of it.
r.ok('a missing transcript does not re-arm', !fired(await stop('cap-gone', join(HOME, 'does-not-exist.jsonl'))));
r.ok('...and settles rather than re-reading it every turn', latch('cap-gone')?.settled === true);

// ── E. a compaction re-opens the latch ───────────────────────────────────────
r.section('E. A COMPACTION RE-OPENS THE LATCH: the 40 hours dceffdf0 lost');

// The latch fires once per session, but a long session can run through many
// compactions. Without a re-open, everything learned after the first pass would
// arrive behind a closed latch, which loses the most from the busiest sessions.

/** The host telling us it threw this session's context away. */
const compact = (id) =>
  runHook(
    'session-compact.mjs',
    { session_id: id, hook_event_name: 'SessionStart', source: 'compact', cwd: REPO_ROOT },
    { home: HOME }
  );

// Hour one, and the pass that already ran on it. Every record is stamped, because
// a long session's transcript keeps its whole history and the re-arm has to be
// able to tell the two eras apart.
const HOUR_AGO = Date.now() - 3_600_000;
const OLD_WORK = [at(editTurn(join(REPO_ROOT, 'package.json')), HOUR_AGO)];
const OLD_DONE = [
  ...OLD_WORK,
  at(captureTriggerTurn(), HOUR_AGO),
  at(recordLearningTurn('tu_old'), HOUR_AGO),
  at(recordedResultTurn('tu_old'), HOUR_AGO),
];
const T_OLD_WORK = t('old-work', OLD_WORK);
const T_OLD_DONE = t('old-done', OLD_DONE);

r.ok('the pass fires', fired(await stop('cap-rearm', T_OLD_WORK)));
r.ok('...and the landed pass settles the latch', !fired(await stop('cap-rearm', T_OLD_DONE)) && latch('cap-rearm')?.settled === true);

const beforeCompact = latch('cap-rearm');
await compact('cap-rearm');
const afterCompact = latch('cap-rearm');
r.ok('a compaction re-opens the settled latch', afterCompact?.settled === false, JSON.stringify(afterCompact));
r.ok('...and stamps the window every gate below is measured against', typeof afterCompact?.rearmedAt === 'string');
r.ok('...and resets the retry budget rather than inheriting a spent one', afterCompact?.retries === 0);
r.ok('...and does NOT touch createdAt, so the TTL can still expire this marker', afterCompact?.createdAt === beforeCompact?.createdAt);

// The trap: the transcript still holds hour one. A latch cleared without a
// window would re-fire on the edits that already earned the first pass, which
// turns the re-arm into a nag.
r.ok('a re-armed session that has done NOTHING new stays silent', !fired(await stop('cap-rearm', T_OLD_DONE)));
r.ok('...and does not re-settle itself while it waits for work', latch('cap-rearm')?.settled === false);

const NEW_WORK = [...OLD_DONE, at(editTurn(join(REPO_ROOT, 'README.md')), Date.now())];
const second = await stop('cap-rearm', t('new-work', NEW_WORK));
r.ok('NEW repo work after the compaction fires a SECOND pass', fired(second), second.stdout.slice(0, 160));
r.ok('...and the leg keeps its window across that fire', typeof latch('cap-rearm')?.rearmedAt === 'string');

// The new leg closes exactly the way the first one did.
const T_NEW_DONE = t('new-done', [
  ...NEW_WORK,
  at(captureTriggerTurn(), Date.now()),
  at(recordLearningTurn('tu_new'), Date.now()),
  at(recordedResultTurn('tu_new'), Date.now()),
]);
r.ok('a pass that LANDED in the new leg settles it again', !fired(await stop('cap-rearm', T_NEW_DONE)));
r.ok('...and settles', latch('cap-rearm')?.settled === true);

// ── F. a "no" is honoured for the whole leg ──────────────────────────────────
r.section('F. A DECLINE STILL MEANS NO: the re-arm is a new leg, not an appeal');

const OLD_NONE = [...OLD_WORK, at(captureTriggerTurn(), HOUR_AGO), at(assistantText('Nothing clears the bar.'), HOUR_AGO)];
const T_OLD_NONE = t('old-none', OLD_NONE);

r.ok('the pass fires', fired(await stop('cap-no', T_OLD_WORK)));
r.ok('a pass that recorded NOTHING settles', !fired(await stop('cap-no', T_OLD_NONE)) && latch('cap-no')?.settled === true);
r.ok('...and no number of later Stops re-opens it', !fired(await stop('cap-no', T_OLD_NONE)) && !fired(await stop('cap-no', T_OLD_NONE)));
await compact('cap-no');
r.ok('...until a compaction opens a new leg', latch('cap-no')?.settled === false);
r.ok('...which still asks for nothing until there IS new work', !fired(await stop('cap-no', T_OLD_NONE)));

// ── G. the pruning hole the re-arm exposed ───────────────────────────────────
r.section('G. PRUNING: a machine whose sessions all settle used to GC nothing');

// `pruneCaptureMarkers()` must run before the settled early-return, not only on
// the turn a pass fires, or settled latches past the 3-day TTL are never removed.
const FOUR_DAYS_AGO = new Date(Date.now() - 4 * 24 * 3_600_000).toISOString();
const seedLatch = (id, body) => {
  const path = captureLatchPath(HOME, id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ sessionId: id, ...body }));
  return path;
};

seedLatch('cap-expired', { createdAt: FOUR_DAYS_AGO, retries: 0, settled: true });
r.ok('an expired latch is there before the Stop', existsSync(captureLatchPath(HOME, 'cap-expired')));
// A different session, already settled, so this turn decides nothing and fires
// nothing. Pruning must still run on it.
r.ok('a settled session still lets the agent stop', !fired(await stop('cap-once', T_WORK)));
r.ok('...and the expired latch was GC\'d on that same turn', !existsSync(captureLatchPath(HOME, 'cap-expired')));

// The re-arm must not become a way to keep a dead session's latch alive forever.
seedLatch('cap-old-rearm', { createdAt: FOUR_DAYS_AGO, retries: 1, settled: true });
await compact('cap-old-rearm');
r.ok('a re-arm leaves createdAt at its original value', latch('cap-old-rearm')?.createdAt === FOUR_DAYS_AGO, JSON.stringify(latch('cap-old-rearm')));
r.ok('...so an expired latch is still pruned after being re-armed', !fired(await stop('cap-once', T_WORK)) && !existsSync(captureLatchPath(HOME, 'cap-old-rearm')));

// ── H. Codex: a landed pass settles the leg a compaction opened ──────────────
r.section('H. CODEX: a landed pass settles the leg a compaction opened');

// Seven steps. The outcome reader must read Codex blocks, not only Claude's:
// a Codex pass read as `unknown` keeps the latch open after a compaction, so a
// landed record would fire the pass again on every Stop after it.
const codexCompact = (id) =>
  runHook('session-compact.mjs', { session_id: id, hook_event_name: 'PostCompact', cwd: REPO_ROOT }, { home: HOME });

const C_OLD_WORK = [at(codexPatchTurn(join(REPO_ROOT, 'package.json')), HOUR_AGO)];
const C_OLD_DONE = [...C_OLD_WORK, at(codexTriggerTurn(), HOUR_AGO), at(codexRecordTurn(), HOUR_AGO)];
r.ok('1. leg one: a Codex patch fires the pass', fired(await stop('cx', t('cx-1', C_OLD_WORK))));
r.ok('2. leg one: the trigger and a landed record settle it', !fired(await stop('cx', t('cx-2', C_OLD_DONE))) && latch('cx')?.settled === true);
await codexCompact('cx');
r.ok('3. after PostCompact, no new work: silent', !fired(await stop('cx', t('cx-3', C_OLD_DONE))));
const C_NEW = [...C_OLD_DONE, at(codexPatchTurn(join(REPO_ROOT, 'README.md')), Date.now())];
r.ok('4. leg two: new work fires the second pass', fired(await stop('cx', t('cx-4', C_NEW))));
const C_NEW_DONE = [...C_NEW, at(codexTriggerTurn(), Date.now() + 1), at(codexRecordTurn(), Date.now() + 2)];
r.ok('5. leg two: a landed record does NOT fire again', !fired(await stop('cx', t('cx-5', C_NEW_DONE))));
r.ok('...and settles', latch('cx')?.settled === true);
r.ok('6 and 7. the turns after stay silent', !fired(await stop('cx', t('cx-5', C_NEW_DONE))) && !fired(await stop('cx', t('cx-5', C_NEW_DONE))));

// A REJECTED record is the assertion that cannot pass by accident: the backstop
// below settles an unreadable pass, so only a reader that SEES the trigger and the
// refusal can re-arm.
r.ok('the pass fires', fired(await stop('cx-dev', t('cx-dev-0', C_OLD_WORK))));
r.ok('a trigger handed back as a DEVELOPER message is read too: a refusal after it re-arms', fired(await stop('cx-dev', t('cx-dev-1', [...C_OLD_WORK, at(codexTriggerTurn('developer'), HOUR_AGO), at(codexRecordTurn({ rejected: true }), HOUR_AGO)]))));

r.ok('a Codex REJECTED record re-arms, as a Claude one does', fired(await stop('cx-rej', t('cx-rej-0', C_OLD_WORK))) && fired(await stop('cx-rej', t('cx-rej', [...C_OLD_WORK, at(codexTriggerTurn(), HOUR_AGO), at(codexRecordTurn({ rejected: true }), HOUR_AGO)]))));
r.ok('...and the retry is counted', latch('cx-rej')?.retries === 1);

// The backstop, for a shape no reader knows yet. A pass that fired in this
// leg and whose outcome the transcript cannot show settles; it never waits.
r.ok('the pass fires', fired(await stop('cx-blind', t('cx-blind-0', C_OLD_WORK))));
r.ok('...settles on its first leg', !fired(await stop('cx-blind', t('cx-blind-0', C_OLD_WORK))));
await codexCompact('cx-blind');
const C_BLIND = [...C_OLD_WORK, at(codexPatchTurn(join(REPO_ROOT, 'README.md')), Date.now())];
r.ok('a re-armed leg with new work fires', fired(await stop('cx-blind', t('cx-blind-1', C_BLIND))));
r.ok('...and an outcome the transcript cannot show SETTLES rather than firing again', !fired(await stop('cx-blind', t('cx-blind-1', C_BLIND))) && latch('cx-blind')?.settled === true);

// ── I. Cursor: no ids, no results, no timestamps ─────────────────────────────
r.section('I. CURSOR: its call is the only evidence, and it counts');

const K_WORK = [cursorEditTurn(join(REPO_ROOT, 'package.json'))];
r.ok('a Cursor edit fires the pass', fired(await stop('cu', t('cu-0', K_WORK))));
r.ok('a Cursor record call after the trigger settles it (there is never a result to wait for)', !fired(await stop('cu', t('cu-1', [...K_WORK, cursorTriggerTurn(), cursorRecordTurn()]))) && latch('cu')?.settled === true);
await compact('cu');
// Cursor stamps no record, so a windowed gate can see no new work: the re-arm
// never fires there. That is an ability Cursor does not gain, never a nag.
r.ok('a re-armed Cursor session never fires on undated records', !fired(await stop('cu', t('cu-2', [...K_WORK, cursorTriggerTurn(), cursorRecordTurn(), cursorEditTurn(join(REPO_ROOT, 'README.md'))]))));

// ── J. a record the agent already made ───────────────────────────────────────
r.section('J. THE AGENT ALREADY RECORDED: no forced pass to say it twice');

const SELF_RECORDED = [...WORK, recordLearningTurn('tu_self'), recordedResultTurn('tu_self')];
r.ok('a record that landed AFTER the leg\'s work skips the pass', !fired(await stop('cap-self', t('self', SELF_RECORDED))));
r.ok('...and writes no latch, so later work can still fire it', !existsSync(captureLatchPath(HOME, 'cap-self')));
r.ok('work AFTER that record fires the pass', fired(await stop('cap-self', t('self-more', [...SELF_RECORDED, editTurn(join(REPO_ROOT, 'README.md'))]))));
r.ok('a record that FAILED does not count as one', fired(await stop('cap-self-fail', t('self-fail', [...WORK, recordLearningTurn('tu_sf'), failedResultTurn('tu_sf')]))));
r.ok('a Codex record after Codex work skips the pass', !fired(await stop('cx-self', t('cx-self', [codexPatchTurn(join(REPO_ROOT, 'package.json')), codexRecordTurn()]))));
r.ok('a Cursor record after Cursor work skips the pass', !fired(await stop('cu-self', t('cu-self', [...K_WORK, cursorRecordTurn()]))));

// ── K. a rule the person said, followed up at Stop ───────────────────────────
r.section('K. A SPOKEN RULE: blocked once if tight and unrecorded, carried if loose');

// The prompt hook's half (the note, the pending
// rule it writes) is `spoken-rule-inject.test.ts`; here the pending rule is written
// the way that hook writes it, so this suite stays socket-free.
const TIGHT = 'we always run ./gradlew test before committing';
const LOOSE = 'commits need green tests';
const pend = (id, quote, tier, extra = {}) =>
  writeRuleNote(HOME, id, { pendingRule: { quote, tier, at: new Date(Date.now() - 1000).toISOString(), ...extra } });
const reasonOf = (result) => {
  try {
    return JSON.parse(result.stdout).reason ?? '';
  } catch {
    return '';
  }
};

const SAID = [userTurn(TIGHT), assistantText('Noted, I will run them first.')];
pend('rule-t', TIGHT, 'tight');
const tightStop = await stop('rule-t', t('rule-t', SAID));
r.ok('a tight rule nothing recorded blocks the Stop, in a talk-only session', fired(tightStop));
r.ok('...naming the product and quoting the person', reasonOf(tightStop).startsWith('Harbor:') && reasonOf(tightStop).includes(TIGHT));
r.ok('...and it is not a capture pass: no latch', !existsSync(captureLatchPath(HOME, 'rule-t')));
r.ok('...the lever is marked used', typeof readRuleNote(HOME, 'rule-t')?.pendingRule?.blockedAt === 'string');
r.ok('the Stop after the block never blocks again, and drops the rule', !fired(await stop('rule-t', t('rule-t-2', [...SAID, assistantText('It is a task note, not a rule.')]))) && !readRuleNote(HOME, 'rule-t')?.pendingRule);

pend('rule-rec', TIGHT, 'tight');
r.ok('a tight rule the agent recorded is silent', !fired(await stop('rule-rec', t('rule-rec', [userTurn(TIGHT), recordLearningTurn('tu_r'), recordedResultTurn('tu_r')]))));
r.ok('...and the pending rule is cleared', !readRuleNote(HOME, 'rule-rec')?.pendingRule);

pend('rule-before', TIGHT, 'tight');
r.ok('a record that landed BEFORE the rule was said does not count', fired(await stop('rule-before', t('rule-before', [recordLearningTurn('tu_b'), recordedResultTurn('tu_b'), userTurn(TIGHT)]))));

pend('rule-rej', TIGHT, 'tight');
r.ok('a record the person declined does not count', fired(await stop('rule-rej', t('rule-rej', [userTurn(TIGHT), recordLearningTurn('tu_x'), rejectedResultTurn('tu_x')]))));

pend('rule-l', LOOSE, 'loose');
r.ok('a loose rule nothing recorded never blocks', !fired(await stop('rule-l', t('rule-l', [userTurn(LOOSE), assistantText('ok')]))));
r.ok('...it is carried to the next prompt instead', readRuleNote(HOME, 'rule-l')?.unrecordedRule?.quote === LOOSE && !readRuleNote(HOME, 'rule-l')?.pendingRule);

pend('rule-blind', TIGHT, 'tight', { at: new Date(Date.now() + 60_000).toISOString() });
r.ok('a turn the transcript cannot place is carried, never blocked on', !fired(await stop('rule-blind', t('rule-blind', [assistantText('hi')]))) && readRuleNote(HOME, 'rule-blind')?.unrecordedRule?.quote === TIGHT);

// Codex: the record is ONE event with its outcome.
pend('rule-cx', TIGHT, 'tight');
r.ok('Codex: an unrecorded tight rule blocks', fired(await stop('rule-cx', t('rule-cx', [codexUserTurn(TIGHT)]))));
pend('rule-cx-ok', TIGHT, 'tight');
r.ok('Codex: a landed record after it is silent', !fired(await stop('rule-cx-ok', t('rule-cx-ok', [codexUserTurn(TIGHT), codexRecordTurn()]))));
pend('rule-cx-err', TIGHT, 'tight');
r.ok('Codex: a refused record still blocks', fired(await stop('rule-cx-err', t('rule-cx-err', [codexUserTurn(TIGHT), codexRecordTurn({ rejected: true })]))));
pend('rule-cx-l', LOOSE, 'loose');
r.ok('Codex: a loose rule is carried, not blocked', !fired(await stop('rule-cx-l', t('rule-cx-l', [codexUserTurn(LOOSE)]))) && readRuleNote(HOME, 'rule-cx-l')?.unrecordedRule?.quote === LOOSE);

// Cursor: no timestamps at all, so the person's words are the only anchor.
pend('rule-cu', TIGHT, 'tight');
r.ok('Cursor: an unrecorded tight rule blocks, found by its words', fired(await stop('rule-cu', t('rule-cu', [cursorUserTurn(TIGHT)]))));
pend('rule-cu-ok', TIGHT, 'tight');
r.ok('Cursor: a record call after it is silent', !fired(await stop('rule-cu-ok', t('rule-cu-ok', [cursorUserTurn(TIGHT), cursorRecordTurn()]))));
pend('rule-cu-l', LOOSE, 'loose');
r.ok('Cursor: a loose rule is carried, not blocked', !fired(await stop('rule-cu-l', t('rule-cu-l', [cursorUserTurn(LOOSE)]))) && readRuleNote(HOME, 'rule-cu-l')?.unrecordedRule?.quote === LOOSE);

// One block per Stop: a capture pass that fires anyway carries the rule.
pend('rule-pass', TIGHT, 'tight');
const both = await stop('rule-pass', t('rule-pass', [userTurn(TIGHT), editTurn(join(REPO_ROOT, 'package.json'))]));
r.ok('rule and capture pass on one Stop: ONE block, the capture trigger', fired(both) && /harbor_record_learning/.test(reasonOf(both)) && /capture_bar/.test(reasonOf(both)));
r.ok('...with the person\'s rule as its first hint', reasonOf(both).includes(`Worth a look: the person said "${TIGHT}" and nothing recorded it`));
r.ok('...and the latch is written', existsSync(captureLatchPath(HOME, 'rule-pass')));

// A yes to a rule the agent proposed (door 3).
pend('rule-yes', 'yes', 'tight', { proposed: 'Want me to save "squash merge only" as a repo convention?' });
const yesStop = await stop('rule-yes', t('rule-yes', [userTurn('yes')]));
r.ok('a yes to a proposed rule, unrecorded, blocks and names the proposal', fired(yesStop) && reasonOf(yesStop).includes('said yes to the rule you proposed'));

r.ok('an agent that ends on "save that as a convention?" leaves the question for the next prompt', !fired(await stop('rule-ask', t('rule-ask', [userTurn('run the tests'), assistantText('Done, all green.\nWant me to save that as a convention?')]))) && readRuleNote(HOME, 'rule-ask')?.askedRule?.quote === 'Want me to save that as a convention?');
r.ok('...read from the payload when the host sends its last message', !fired(await stop('rule-ask-p', t('rule-ask-p', [userTurn('run the tests')]), { last_assistant_message: 'Should I record this rule in Harbor?' })) && readRuleNote(HOME, 'rule-ask-p')?.askedRule?.quote === 'Should I record this rule in Harbor?');
r.ok('a question about this turn leaves nothing', !fired(await stop('rule-ask-no', t('rule-ask-no', [userTurn('run the tests')]), { last_assistant_message: 'Should I run the tests again?' })) && readRuleNote(HOME, 'rule-ask-no') === null);

// The capture arm is the switch for this too.
seedHome(HOME, { bearer: 'Bearer x', apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN], pause: { repos: { [ORIGIN]: 'capture' } } });
pend('rule-off', TIGHT, 'tight');
r.ok('capture arm off: no block, and the pending rule is dropped', !fired(await stop('rule-off', t('rule-off', SAID))) && !readRuleNote(HOME, 'rule-off')?.pendingRule);
seedHome(HOME, { bearer: 'Bearer x', apiBase: 'http://127.0.0.1:1/v1', origins: [ORIGIN] });

r.finish();
