#!/usr/bin/env node
// harbor CLI/IDE KG-parity hook - `UserPromptSubmit`.
//
// Restores the eager, ranked `<prior_knowledge>` channel for a bare `claude`
// terminal and the IDE extension, and drives the write-back: each prompt first
// drains any session a crash left un-reported, then reads Harbor's context. Turn 1
// gets the full bundle (and seeds the change-detector signature); later turns get
// a delta, only on a topic shift (`_recall.mjs`). It also carries the capture net's
// silent half (`captureBar()` on turn 1; the net is the `Stop` block in
// `session-capture.mjs`) and a hidden note when a typed line may state a standing
// rule (`_spoken-rule.mjs`). Runs in the user's Node: built-ins and `./_shared.mjs`
// only. Any error is a silent no-op (exit 0), never a blocked prompt.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ownWords } from './_carried.mjs';
import { handoffForPrompt } from './_handoff.mjs';
import { keptAfterCompactBlock, readKeptWork } from './_kept-work.mjs';
import {
  continuesEarlier,
  leftOffBlock,
  leftOffChats,
  leftOffExcluded,
  leftOffNotice,
  leftOffSince,
  leftOffWanted,
} from './_left-off.mjs';
import { oneTurnBlock } from './_one-turn.mjs';
import {
  captureBar,
  adoptHookInput,
  DRAIN_IDLE_MS,
  HARBOR_DIR,
  MAX_DRAIN,
  MAX_SCRAPE_PER_DRAIN,
  OUTSIDE_REPOS_ORIGIN,
  RECALL_OUTCOMES,
  gitRoot,
  hookAgent,
  hostAgentName,
  isCaptureTriggerPrompt,
  isHomeFolder,
  isHostCommand,
  isHostNotice,
  isUnreachableReason,
  listMarkers,
  markReported,
  markerPathFor,
  mergeToolServedKeys,
  noteCheckout,
  newTextPullTurn,
  placeOf,
  lastRequestFailureReason,
  clearRecallStall,
  deadlineFor,
  DELTA_TIMEOUT_MS,
  firstReadBudget,
  noteRecallStall,
  postJson,
  priorKnowledge,
  readAuthHeader,
  readJsonFile,
  readMarker,
  readPreviousTurn,
  readStdin,
  readSyncedConfig,
  recordRecallOutcome,
  redactSecrets,
  refreshSyncedOrigins,
  repoArms,
  scanForContextTruncation,
  scrapeSessionTranscript,
  sessionOrigin,
  setRecallOrigin,
  touchMarker,
  turnWords,
  updateMarkerEmptyAsk,
  updateMarkerRecall,
  updateMarkerSignature,
  wrapRedelivery,
  writeMarker,
  said,
} from './_shared.mjs';
import {
  MIN_SHIFT_NEW_TOKENS,
  askedAndEmpty,
  buildRecallQuery,
  commitSignature,
  evaluateShift,
  foldEmptyAsk,
} from './_recall.mjs';
import { citationReportBody, withSubagentServes } from './_citation-report.mjs';
import { guardrailAnnouncement } from './_guardrail-announce.mjs';
import { printable } from './_printable.mjs';
import { receiptCapable, rememberServed } from './_receipt.mjs';
import {
  liveNowBlock,
  newRulesBlock,
  newRulesNotice,
  replacedRulesBlock,
  replacedRulesNotice,
  reportSessionEvent,
} from './_session-row.mjs';
import {
  pendingSubagentServes,
  queueSubagentServe,
  rememberDelivery,
  settleSubagentServes,
  subagentContext,
  subagentStartPayload,
} from './_subagent.mjs';
import { reportCorrection } from './_correction.mjs';
import { cursorDropsNotes, planRuleNote } from './_spoken-rule.mjs';
import { takeDeferredCaptureAsk } from './_deferred-capture.mjs';
import { upgradeNotice } from './_upgrade.mjs';
import { startDaily } from './_daily.mjs';
import { LOCAL_STARTING_NOTICE, startLocalApp } from './_local-start.mjs';
import { reviewWaitingNotice } from './_review-waiting.mjs';

/**
 * Whether this hook starts the daily job as it exits, and how: `null` for none,
 * `{ force: true }` when this prompt registered a new checkout. `_daily.mjs`.
 *
 * Started on the way out, not where it is decided, because the job reads the
 * checkout registry this hook writes further down. Started first, it could read the
 * registry before the new row and leave that repo's origin entry to tomorrow.
 *
 * Module-level because a hook process handles exactly one event: `main` decides it on
 * one of a dozen return paths, and the exit handler below is the one place they all pass.
 */
let dailyStart = null;

/**
 * Why this turn's read came back with nothing, when the cause was a fault:
 * `'timeout'`, `'ENOTFOUND'`, `'503'`. `null` means no fault, including every turn
 * that made no call at all.
 *
 * It cannot be read off the return value: both readers return `null` for a 204, a
 * below-floor bundle and a 500 alike. The re-delivery retry (a fault is worth one
 * more try, a 204 never is) and the line said to the person (a fault is news) need
 * the difference. Module-level because a hook process handles exactly one event.
 */
let recallFailure = null;

/**
 * True when this turn's first read was given `STALLED_READ_TIMEOUT_MS` rather
 * than the full budget, because this machine's connection has hung twice
 * running.
 *
 * It exists so the one line we say to the person can be true. "The recall
 * request timed out" describes an outage; on a stalled machine the honest
 * sentence is that we stopped waiting on purpose, and that we will try the
 * long way again shortly. Same module-level reason as `recallFailure`.
 */
let recallShortened = false;

/**
 * The Space this repo's rules come from when this person is not in it, off the
 * turn-1 bundle's `X-Harbor-Not-In-Space` header, or `null`. The server serves such
 * a person workspace items only and syncs them none of that Space's guardrails.
 * Module-level for the reason `recallFailure` above is.
 */
let notInSpace = null;


/**
 * How many sessions this install has started, as one integer in a file, and how
 * many of them count as "new".
 *
 * An empty brain answers 204 and the receipt is opt-in, so without this the first
 * turn of a fresh install says nothing to the person, and a dead install and a
 * working one look identical. The count is bumped only on a turn 1 whose read
 * landed (the marker is absent and the server answered), so a machine that cannot
 * reach the server stays "new" until it can.
 */
const SESSIONS_SEEN_PATH = join(HARBOR_DIR, 'sessions-seen');
const NEW_INSTALL_SESSIONS = 3;

/** This session's ordinal on this install: 1 for the first, then 2, 3, … */
function noteSessionSeen() {
  let seen = 0;
  try {
    seen = Number.parseInt(readFileSync(SESSIONS_SEEN_PATH, 'utf8'), 10) || 0;
  } catch {
    // no file yet: this is the first session
  }
  try {
    mkdirSync(HARBOR_DIR, { recursive: true });
    writeFileSync(SESSIONS_SEEN_PATH, `${seen + 1}\n`, 'utf8');
  } catch {
    // best effort: a count that cannot be written reads as "new" again next time
  }
  return seen + 1;
}

/**
 * Turn 1 on an empty answer, on a new install: the one line that says Harbor is
 * there. It names the workspace `harbor init` signed into (`auth.json`, absent on
 * a machine set up by hand), says plainly that Harbor had
 * nothing for this prompt, and that every ready-made guardrail is off.
 *
 * No count: a number would be a second list to keep equal to the guardrails page.
 * "Off" is literally true: a built-in does nothing until a rule names it
 * (`effectiveCandidates`), and whether one blocks also takes `toolGuard`. The
 * middle sentence is what a new person cannot guess: the agent saves what it learns
 * as it works (the Stop hook's capture pass), so an empty first answer is the start.
 */
function newInstallNotice(originUrl) {
  const auth = readJsonFile(join(HARBOR_DIR, 'auth.json'));
  // Someone with manage rights named the workspace, and the server wrote it here at sign-in.
  const name = printable(typeof auth?.workspaceName === 'string' ? auth.workspaceName : '');
  const where = name === '' ? 'your workspace' : `"${name}"`;
  return (
    `⚓ Harbor is connected to ${where} and on ${placeOf(originUrl)}. ` +
    'Nothing to hand your agent for this prompt yet: when it finishes a task, it saves ' +
    'what it learned, and Harbor gives that back when it fits. Ready-made guardrails ' +
    'for risky commands are off until you turn one on.'
  );
}

/**
 * The repos this machine has already been told "Harbor is off here" about, as
 * hashes of their origin, never the origin itself: these are the repos Harbor
 * promises to know nothing about (personal and client work), so a plain list on
 * disk would be a record of them.
 */
const OFF_NOTICED_PATH = join(HARBOR_DIR, 'off-repos-noticed.json');
/** A machine with more unbound repos than this forgets the oldest, and says it once more. */
const OFF_NOTICED_MAX = 500;

const OFF_HERE_NOTICE =
  '⚓ Harbor is off in this repo, so your agent gets nothing from Harbor here. ' +
  'To turn it on, run `harbor bind`.';

/**
 * Once per repo per machine, in a repo Harbor is off in: say so, to the person.
 * Without it, Harbor on in one repo and silent in the next reads as broken, and
 * nothing names `harbor bind`.
 *
 * Local only: this runs after the allowlist said no, so nothing about this repo
 * may leave the machine. The line goes to the host's person channel
 * (`systemMessage`) and the agent's context gets nothing; Cursor has no such
 * channel. It is recorded before it is said, so a list that cannot be written
 * says nothing rather than repeating the line on every prompt.
 */
async function tellOffHereOnce(originUrl) {
  if (!receiptCapable(hookAgent())) return;
  if (!noteNoticeOnce(originUrl)) return;
  await emitAdditionalContext(null, OFF_HERE_NOTICE);
}

/**
 * True the first time `entry` is seen on this machine, recorded as it answers; false
 * after that, and false when the list cannot be written (see above: silence then).
 * Stored as a hash of `entry` like every other row, so the file stays one shape.
 */
function noteNoticeOnce(entry) {
  const key = createHash('sha256').update(entry).digest('hex').slice(0, 16);
  const stored = readJsonFile(OFF_NOTICED_PATH);
  const seen = Array.isArray(stored?.repos)
    ? stored.repos.filter((k) => typeof k === 'string')
    : [];
  if (seen.includes(key)) return false;
  try {
    mkdirSync(HARBOR_DIR, { recursive: true });
    writeFileSync(
      OFF_NOTICED_PATH,
      `${JSON.stringify({ repos: [...seen, key].slice(-OFF_NOTICED_MAX) })}\n`,
      'utf8'
    );
  } catch {
    return false;
  }
  return true;
}

/**
 * Work outside a repo: a session in a folder with no git remote. Each line below is
 * said once per machine, since it is about every such folder at once. The entries
 * are fixed names rather than a folder's path, so nothing about the folder is kept.
 */
const OUTSIDE_OFF_ENTRY = 'outside-repos:off';
const OUTSIDE_ON_ENTRY = 'outside-repos:on';

const OUTSIDE_OFF_NOTICE =
  "⚓ Harbor is off in folders that aren't a git repo with a remote, so your agent gets " +
  'nothing from Harbor here. To turn it on here, make this folder a git repo with a first commit, ' +
  'then run `harbor bind`.';

/**
 * Where the workspace sends this work, named when the synced config knows the Space.
 * The name was typed by a person, synced from the server, so it is printed clean.
 */
function outsideOnNotice(spaceName) {
  const name = printable(typeof spaceName === 'string' ? spaceName : '');
  const space =
    name !== ''
      ? `the "${name}" Space ${said('(your choice for work outside a repo)')}`
      : said('the Space you chose for work outside a repo');
  return (
    `⚓ Harbor is on in this folder: it isn't a git repo, so your agent uses ${space}. ` +
    'To turn it off on this machine, run `harbor off` here.'
  );
}

/**
 * The Space a bundle reply says this person is not in, or `null`. The server
 * URI-encodes the name, which is prose a person wrote, so a header can carry it.
 * A value that does not decode is no answer rather than a garbled line.
 *
 * Decoding is what turns `%1B` into a real ESC, so the name is cleaned after it.
 */
function notInSpaceOf(bundle) {
  const raw = bundle?.headers?.get?.('x-harbor-not-in-space');
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    const name = printable(decodeURIComponent(raw));
    return name === '' ? null : name;
  } catch {
    return null;
  }
}


/**
 * Said once per session, on its first prompt, to the person: the agent cannot fix
 * this, and someone with manage rights can. Per session rather than per machine (`noteNoticeOnce`),
 * because it stays true until someone with manage rights acts, and a line said once per machine
 * would be said on the first day and never again.
 */
function notInSpaceNotice(spaceName) {
  return (
    `⚓ You're not in ${spaceName}, so its rules and guardrails are off. ` +
    said("Who is in it is set in Harbor's Spaces settings.")
  );
}

/**
 * A folder with no remote, with the workspace sending such work nowhere: said once
 * per machine, to the person, under `tellOffHereOnce`'s rules (local only, the agent
 * gets nothing, Cursor and Copilot have no line for it).
 */
async function tellOutsideOffOnce() {
  if (!receiptCapable(hookAgent())) return;
  if (!noteNoticeOnce(OUTSIDE_OFF_ENTRY)) return;
  await emitAdditionalContext(null, said(OUTSIDE_OFF_NOTICE));
}

/**
 * Delta budget for a per-turn re-pull - tighter than the first-message bundle.
 *
 * 2,400, not 1,200: the block's fixed wrapper (trust lead, citation line, heading)
 * costs ~570 chars (~810 while a connector fact is in play), and an agent-recorded
 * rule renders at 400-600, so at 1,200 a delta could fit one short rule at best.
 */
const DELTA_CHAR_BUDGET = 2400;
/** Lead line prefixed to a per-turn delta block. */
const DELTA_LEAD = 'New context surfaced for this turn:';

/**
 * How many extra prompts a failed post-compaction repair may take before the
 * session stops trying. One: the failure this covers is a 4 s timeout on a laptop
 * that reconnects, not an outage, and re-firing a full bundle on every prompt would
 * be worse.
 */
const REDELIVERY_MAX_ATTEMPTS = 1;

/**
 * Reinforce every other session's server-recorded served-set. A marker left
 * `reported:false` by a killed or crashed session is closed here on the next
 * session's prompt. The client sends only `{ sessionId }` plus the ordinals the
 * server itself issued, so a replayed report reinforces nothing.
 *
 * It must carry `citedOrdinals` (scraped from the stale session's own transcript),
 * or the server skips the citation write after the drain deletes the served-set
 * rows. The field is sent only when the scrape succeeded: `null` means "no
 * information" and stays absent, never `[]`. "Stale" means idle (`DRAIN_IDLE_MS`),
 * so a session another terminal is using is left alone.
 */
async function drainOtherSessions(apiBase, authHeader, currentSid) {
  const now = Date.now();
  const stale = listMarkers()
    .filter(
      (m) =>
        !m.reported &&
        m.sessionId !== currentSid &&
        now - m.lastSeenAt >= DRAIN_IDLE_MS
    )
    .slice(0, MAX_DRAIN);
  if (stale.length === 0) return;
  // Newest first: if the scrape budget binds, spend it on the sessions whose
  // transcripts are most likely to still exist on disk.
  const scrapeOrder = [...stale].sort(
    (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)
  );
  const scrapable = new Set(
    scrapeOrder.slice(0, MAX_SCRAPE_PER_DRAIN).map((m) => m.sessionId)
  );
  await Promise.all(
    stale.map(async (m) => {
      // Past the scrape budget, or with no stored path: drain anyway, since
      // reinforcement must never depend on a scrape, but omit the field.
      const scrape = scrapable.has(m.sessionId)
        ? scrapeSessionTranscript(m.transcriptPath)
        : null;
      const subagents = pendingSubagentServes(m.sessionId);
      const res = await postJson(
        `${apiBase}/context/session-report`,
        authHeader,
        // The same body the end of a turn and SessionEnd send (`citationReportBody`): the
        // drain is the path that closes CRASHED sessions, so a field missing here would make
        // exactly the un-exited ones look like stale clients or lose their
        // captures' bridge.
        withSubagentServes(
          scrape === null ? { sessionId: m.sessionId } : citationReportBody(m.sessionId, scrape),
          subagents
        )
      );
      // Only flip the marker on a confirmed 200; anything else retries later. Stamp
      // the path it was found at, so a marker in the older state dir is not re-drained.
      if (res && res.status === 200) {
        markReported(m.sessionId, m.path);
        settleSubagentServes(m.sessionId, subagents);
      }
    })
  );
}

/**
 * Emit an `additionalContext` block to the agent via `hookSpecificOutput` (a
 * top-level `additionalContext` is ignored), plus, where the host has a channel
 * for it, the person's lines (`systemMessage`). Awaited so the forced exit cannot
 * truncate it.
 *
 * Called at most once per run: stdout is one JSON payload, so a second write would
 * be trailing garbage. The builders below return their text and `main` composes
 * them, which is why the capture bar survives an empty recall.
 *
 * @param systemMessage the person's lines, or `null` to send none.
 */
function emitAdditionalContext(additionalContext, systemMessage = null) {
  // Two vocabularies, chosen by knowledge, not hope. Cursor takes a top-level
  // `additional_context` and discards a nested `hookSpecificOutput`; Claude is the
  // reverse. Sending both keys to every vendor risks one strict validator rejecting
  // the whole payload, and `cursor_version` makes the branch knowable. The same
  // goes for `systemMessage`: Cursor's `sessionStart` runner reads only `env` and
  // `additional_context`, so it is never sent one.
  const agent = hookAgent();
  const receipt =
    systemMessage && receiptCapable(agent) ? { systemMessage } : {};
  // A null context omits the key rather than sending `null`: the update notice can
  // be the only thing to say, and omitting is what a hook with nothing to add sends.
  const context =
    typeof additionalContext === 'string' && additionalContext !== ''
      ? additionalContext
      : null;
  // Cursor takes no `systemMessage`, so a notice-only turn has literally nothing
  // to say to it. Writing `{}` would be a no-op the host still has to parse.
  if (agent === 'cursor' && context === null) return Promise.resolve();
  // Copilot is Cursor's case in Claude's spelling: it reads a top-level
  // `additionalContext` and ignores the nested one. VS Code's agent mode runs the
  // same hook file and reads only the nested one. So Copilot is sent both, and
  // neither sees the text twice. It has no person channel either (`receiptCapable`),
  // so a notice-only turn says nothing.
  if (agent === 'copilot') {
    if (context === null) return Promise.resolve();
    const payload = JSON.stringify({
      additionalContext: context,
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context },
    });
    return new Promise((resolve) => {
      process.stdout.write(payload, () => resolve());
    });
  }
  const payload =
    agent === 'cursor'
      ? JSON.stringify({ additional_context: context })
      : JSON.stringify({
          ...(context === null
            ? {}
            : {
                hookSpecificOutput: {
                  hookEventName: 'UserPromptSubmit',
                  additionalContext: context,
                },
              }),
          ...receipt,
        });
  return new Promise((resolve) => {
    process.stdout.write(payload, () => resolve());
  });
}

/**
 * Turn-1 full bundle. The hook adds the outer `<prior_knowledge>` fence - the
 * server emits only `<knowledge_graph>`.
 */
function wrapContext(block) {
  return priorKnowledge(block);
}

/**
 * Per-turn delta. Same fence, prefixed with the delta lead so the model
 * reads it as "new since the opener" rather than a re-statement of turn 1.
 */
function wrapDelta(block) {
  return priorKnowledge(said(DELTA_LEAD), block);
}


/**
 * The turn before this prompt, for the server's reader: `{ conversation }`, or
 * nothing on a first turn. A follow-up like "so how do we fix it" names
 * nothing, and judged alone the reader would pass any fact that shares a word.
 * Read here, after the gates, so a turn that asks nothing reads nothing.
 */
function conversationOf(ctx) {
  const conversation = readPreviousTurn(ctx.transcriptPath, ctx.prompt);
  return conversation ? { conversation } : {};
}

/**
 * A prompt too thin to search by itself is searched with the turn before it.
 * `{ conversation, query }`, or `null` when the prompt has words enough of its
 * own or there is no turn before it to borrow from.
 *
 * Thin is fewer words than `MIN_SHIFT_NEW_TOKENS`, a prompt that could never pass
 * the shift gate alone ("continue", "ok so what now"). The server is told the
 * prompt is thin (`thinPrompt`) and decides what to do with the turn: it searches
 * with it, or, switched off, answers the prompt alone.
 */
function thinTurnOf(ctx) {
  if (ctx.query && ctx.query.tokens.length >= MIN_SHIFT_NEW_TOKENS) return null;
  const conversation = readPreviousTurn(ctx.transcriptPath, ctx.prompt);
  if (!conversation) return null;
  return {
    conversation,
    query: buildRecallQuery({ text: `${ctx.prompt}\n${turnWords(conversation)}` }),
  };
}

/**
 * Turn 1 (no marker yet): the eager full bundle read, and the change-detector
 * seeded off this turn's tokens (empty on a greeting, so a later substantive turn
 * reads as a shift). A `200`/`204` writes the marker so it is not re-read; only
 * `200`-with-block injects. A network error writes no marker, so the read retries.
 *
 * Also the re-delivery path after a context truncation (`ctx.redelivery`): the
 * same full bundle, since after a compaction the model holds nothing and a delta
 * would repair a fraction. Only the outcome vocabulary differs (`outcomeFor`).
 */
async function firstPromptRead(apiBase, authHeader, ctx) {
  // One outcome per prompt: a truncation turn must not add a second row. On these
  // turns `redelivered-after-compact` / `context-lost` is the denominator: their sum
  // is how often context was lost, the first how often it was put back. The
  // underlying reason survives in `detail`.
  const outcomeFor = (ok, fallback) =>
    ctx.redelivery
      ? ok
        ? RECALL_OUTCOMES.REDELIVERED_AFTER_COMPACT
        : RECALL_OUTCOMES.CONTEXT_LOST
      : fallback;
  const stage = ctx.redelivery ? 'redelivery' : 'first';
  // The budget is a property of this machine, not of this turn: on a connection
  // that hangs, a fault writes no marker, so every prompt would pay the full
  // `FIRST_READ_TIMEOUT_MS`. `firstReadBudget` remembers that across processes.
  const budget = firstReadBudget(apiBase);
  // For a resumed session whose first prompt here is "continue". A repair
  // re-serves what was held and searches for nothing.
  const thin = ctx.redelivery ? null : thinTurnOf(ctx);
  const query = thin ? thin.query : ctx.query;
  const bundle = await postJson(`${apiBase}/context/session-bundle`, authHeader, {
    taskContext: redactSecrets(ctx.prompt),
    sessionId: ctx.sessionId,
    originUrl: ctx.originUrl,
    // No folder for work outside a repo: the path of a personal folder is not
    // ours to collect, and the reserved key is all the server scopes by there.
    ...(ctx.originUrl === OUTSIDE_REPOS_ORIGIN ? {} : { cwd: ctx.cwd }),
    // Tell the server how long it has, so the reader
    // spends what is left instead of what it would like.
    deadlineMs: deadlineFor(budget.timeoutMs),
    // A repair asks a different question than a first read. The turn that notices a
    // compaction is usually "continue", which the low-signal gate and the coverage
    // floor admit nothing for, so ranking on `ctx.prompt` mostly fails there.
    // `restore: true` re-serves this session's own served set instead, with the
    // ordinals the agent already read. `taskContext` is still sent: a server without
    // `restore` ignores it and ranks on `taskContext`.
    ...(ctx.redelivery ? { restore: true } : {}),
    // So the rules this agent already read from the
    // repo's own rules file are not sent back. `null` skips nothing.
    agent: hostAgentName(),
    ...(thin
      ? { conversation: thin.conversation, thinPrompt: true }
      : conversationOf(ctx)),
  }, budget.timeoutMs);
  if (!bundle) {
    recallFailure = lastRequestFailureReason();
    // Said on the first prompt this machine pays the short budget, and not again
    // until the connection answers. See `noteRecallStall`.
    recallShortened = budget.shortened && !budget.announced;
    // Only a socket that never answers is a stall. Everything else came back,
    // and came back fast, so the long budget is still the right one for it.
    if (recallFailure === 'timeout') noteRecallStall(apiBase, budget.shortened);
    else clearRecallStall();
    recordRecallOutcome(
      ctx.sessionId,
      outcomeFor(false, RECALL_OUTCOMES.REQUEST_FAILED),
      // The budget goes in the detail: a 1 s `timeout` row and a 6.5 s one are
      // different events, and without it a run of short waits on a stalled
      // machine reads as a worsening outage.
      `${stage}:${recallFailure}${budget.shortened ? ':short' : ''}`
    );
    return null;
  }
  // A reply of any status ends the streak, including a 500 and a 401.
  // What this file remembers is a connection that never answers; a server that
  // answered badly is a different fault with a different, cheap, cost.
  clearRecallStall();
  if (bundle.status === 200 || bundle.status === 204) {
    // Stash this session's transcript path on its marker. If this
    // session dies before SessionEnd completes, the NEXT session's drain is the
    // only thing that will ever close it, and by then this payload is gone.
    writeMarker(
      ctx.sessionId,
      false,
      // Fold, never replace: this path is also the post-compaction re-delivery, and
      // an array passed to `writeMarker` is authoritative, so replacing would wipe
      // every topic the session has covered. On turn 1 `ctx.marker` is absent and
      // there is nothing to fold into. `undefined` on a query-less turn leaves the
      // existing signature as it stands.
      query
        ? commitSignature(ctx.marker ? ctx.marker.signature : [], query.tokens)
        : undefined,
      ctx.transcriptPath
    );
    // Read on a 200 and a 204 alike: the 204 is the commoner answer for a person
    // outside the Space, whose workspace items are often nothing.
    notInSpace = notInSpaceOf(bundle);
    if (
      bundle.status === 200 &&
      typeof bundle.body?.block === 'string' &&
      bundle.body.block.length > 0
    ) {
      recordRecallOutcome(
        ctx.sessionId,
        outcomeFor(true, RECALL_OUTCOMES.DELIVERED),
        thin ? 'thin' : undefined
      );
      updateMarkerRecall(ctx.sessionId, { deliveredAt: new Date().toISOString() });
      // The rules' titles, for the end of the turn to name the ones the answer
      // cites (`_receipt.mjs`). Only where a person can be shown them.
      if (receiptCapable(hookAgent())) rememberServed(ctx.sessionId, bundle.body.receipt);
      // Kept for this session's subagents (`_subagent.mjs`). A re-delivery is a
      // full block too, and replaces what was kept.
      if (hookAgent() !== 'cursor') {
        rememberDelivery(ctx.sessionId, bundle.body.block, 'full');
      }
      return ctx.redelivery
        ? wrapRedelivery(bundle.body.block)
        : wrapContext(bundle.body.block);
    }
    // A 204, or a 200 whose bundle fell below the floor: the server chose to serve
    // nothing. Distinct from `request-failed`: a decision, not a fault.
    recordRecallOutcome(
      ctx.sessionId,
      outcomeFor(false, RECALL_OUTCOMES.EMPTY_BUNDLE),
      `${stage}:${bundle.status}${thin ? ':thin' : ''}`
    );
    return null;
  }
  recallFailure = String(bundle.status);
  recordRecallOutcome(
    ctx.sessionId,
    outcomeFor(false, RECALL_OUTCOMES.REQUEST_FAILED),
    `${stage}:${recallFailure}`
  );
  return null;
}

/**
 * Which read this turn earns, if any.
 *
 * The self-echo check sits above the marker branch, so one gate covers both
 * paths: the capture trigger is nearly always a delta, but a session whose first
 * read failed reaches `firstPromptRead` again on the next prompt. It silences the
 * recall only; the rest of this hook still runs on that turn (prior sessions are
 * drained, `lastSeenAt` is refreshed, the marker is written).
 */
async function recallForTurn(apiBase, authHeader, ctx) {
  if (isCaptureTriggerPrompt(ctx.prompt)) {
    recordRecallOutcome(ctx.sessionId, RECALL_OUTCOMES.SELF_ECHO);
    return null;
  }
  // A truncated session is turn 1 again. The delta
  // path would ask *what is new since the topic we last saw*, and after a
  // compaction the honest answer is *everything, you are holding none of it*.
  return ctx.marker && !ctx.redelivery
    ? maybeDelta(apiBase, authHeader, ctx)
    : firstPromptRead(apiBase, authHeader, ctx);
}

/**
 * Turns 2..N (marker present): fire a focused delta only on a topic shift against
 * the persisted signature. Chatter (`null` query) or a steady on-topic turn
 * (`no-shift`) makes no network call. A thin prompt with a turn before it is gated
 * on that turn's words (`thinTurnOf`). The folded signature is committed before the
 * fetch, so a `204` cannot re-fire the same query every turn; a failed request
 * rolls the commit back, so the next prompt on the topic can ask again.
 */
async function maybeDelta(apiBase, authHeader, ctx) {
  // A thin prompt is gated and asked with the turn before it.
  const thin = thinTurnOf(ctx);
  const query = thin ? thin.query : ctx.query;
  if (!query) {
    recordRecallOutcome(ctx.sessionId, RECALL_OUTCOMES.NO_QUERY);
    return null;
  }
  const { shift, newTokens } = evaluateShift(
    ctx.marker.signature,
    query.tokens
  );
  if (!shift) {
    // The steady-state outcome, and the reason this log needs its successes:
    // `no-shift` is the hook working as designed, not a miss. Without it in the
    // denominator every quiet turn would read as a failed delivery.
    recordRecallOutcome(ctx.sessionId, RECALL_OUTCOMES.NO_SHIFT);
    return null;
  }
  // The ranker has already answered these words with nothing. The signature cannot
  // catch this alone: it is committed before each fetch, but it evicts at 40 tokens,
  // so a term can age out and be asked again. Logged as `no-shift`, since it is the
  // same fact from the reader's side; `detail` keeps the two distinguishable.
  if (askedAndEmpty(newTokens, ctx.marker.emptyAsk)) {
    recordRecallOutcome(ctx.sessionId, RECALL_OUTCOMES.NO_SHIFT, 'asked-empty');
    return null;
  }
  updateMarkerSignature(
    ctx.sessionId,
    commitSignature(ctx.marker.signature, query.tokens)
  );
  // A connection this machine knows hangs gets the short budget here too.
  const timeoutMs = Math.min(DELTA_TIMEOUT_MS, firstReadBudget(apiBase).timeoutMs);
  const bundle = await postJson(`${apiBase}/context/session-bundle`, authHeader, {
    // The prompt, not `ctx.query.query` (the stopword-stripped token list): the
    // server's reader judges facts against whatever arrives here, and the bare
    // tokens scored unrelated rules far higher than the sentence did. The tokens
    // still drive the shift gate above; the server tokenizes the prompt itself.
    taskContext: redactSecrets(ctx.prompt),
    sessionId: ctx.sessionId,
    originUrl: ctx.originUrl,
    ...(ctx.originUrl === OUTSIDE_REPOS_ORIGIN ? {} : { cwd: ctx.cwd }),
    charBudget: DELTA_CHAR_BUDGET,
    // Always-on rules land once on the first prompt (`firstPromptRead`); the
    // per-turn delta must not re-inject them on every topic shift.
    includeAlwaysInject: false,
    // The server's reader gets what is left of the fetch. See DELTA_TIMEOUT_MS.
    deadlineMs: deadlineFor(timeoutMs),
    // As on the first read.
    agent: hostAgentName(),
    // So a rule this session's `harbor_get_knowledge` calls already served is not sent again.
    ...(ctx.toolServedKeys?.length > 0 ? { toolServedKeys: ctx.toolServedKeys } : {}),
    ...(thin
      ? { conversation: thin.conversation, thinPrompt: true }
      : conversationOf(ctx)),
  }, timeoutMs);
  if (!bundle) {
    // Roll the signature back to what it was before this turn. Left committed, a
    // timeout counts as an answer: the next prompt on the same topic would read
    // `no-shift` and the topic would never be fetched again this session.
    updateMarkerSignature(ctx.sessionId, ctx.marker.signature);
    // The detail carries a `:reason` suffix, as the first-prompt path's does.
    recallFailure = lastRequestFailureReason();
    recordRecallOutcome(
      ctx.sessionId,
      RECALL_OUTCOMES.REQUEST_FAILED,
      `delta:${recallFailure}`
    );
    return null;
  }

  // A fault is not an empty answer. A 500, a 503 or an unhealed 401 must not fall
  // through to the `empty-bundle` tail: that would count a backend fault as the
  // server deciding to serve nothing, fold the turn's words into `emptyAsk` (which
  // suppresses the re-ask for the rest of the session), and leave the signature
  // committed. So it rolls the commit back, like the `!bundle` arm above.
  if (bundle.status !== 200 && bundle.status !== 204) {
    recallFailure = String(bundle.status);
    updateMarkerSignature(ctx.sessionId, ctx.marker.signature);
    recordRecallOutcome(
      ctx.sessionId,
      RECALL_OUTCOMES.REQUEST_FAILED,
      `delta:${recallFailure}`
    );
    return null;
  }

  // New material was served, so this session is not yet reported. Both 200 and
  // 204 write a served-set row server-side. Without this, `reported` is a terminal
  // flag: with two `claude` sessions the newer one's drain could close the older
  // one's books while it is still going, and every rule served to it afterwards
  // would be orphaned (never reinforced). Re-reporting is safe: the drain is
  // read-once, so a replayed report reinforces nothing. Only 200 and 204 reach here.
  writeMarker(ctx.sessionId, false, undefined, ctx.transcriptPath);

  if (
    bundle.status === 200 &&
    typeof bundle.body?.block === 'string' &&
    bundle.body.block.length > 0
  ) {
    recordRecallOutcome(
      ctx.sessionId,
      RECALL_OUTCOMES.DELIVERED_DELTA,
      thin ? 'thin' : undefined
    );
    // A delta is context in the window too, so it re-arms the loss
    // detector for a session whose turn-1 read served nothing.
    updateMarkerRecall(ctx.sessionId, { deliveredAt: new Date().toISOString() });
    if (receiptCapable(hookAgent())) rememberServed(ctx.sessionId, bundle.body.receipt);
    if (hookAgent() !== 'cursor') {
      rememberDelivery(ctx.sessionId, bundle.body.block, 'delta');
    }
    return wrapDelta(bundle.body.block);
  }
  // Remember that these words came back empty, so a later turn whose only new
  // material is drawn from them does not pay for the same answer twice. Recorded on
  // the empty path only: a cache of everything asked would suppress a re-ask that
  // would have succeeded. Not for a thin turn: its words are mostly the last
  // reply's, and an empty answer to them would silence a later prompt that asks
  // about one of those words on purpose.
  if (!thin) {
    updateMarkerEmptyAsk(
      ctx.sessionId,
      foldEmptyAsk(ctx.marker.emptyAsk, query.tokens)
    );
  }
  recordRecallOutcome(
    ctx.sessionId,
    RECALL_OUTCOMES.EMPTY_BUNDLE,
    `delta:${bundle.status}${thin ? ':thin' : ''}`
  );
  return null;
}

/**
 * `SubagentStart` on Claude Code, Codex and Copilot: hand the subagent what its
 * parent was given (`_subagent.mjs`), and queue the serve for the parent's next
 * report.
 *
 * The prompt path's gates, without its network: a repo not on the local allowlist,
 * or switched off with `harbor off`, gets nothing. Cursor is never served here: its
 * `subagentStart` response has no field for context.
 */
async function serveSubagent(input, { agent, sessionId, cwd }) {
  if (agent === 'cursor' || !sessionId || !cwd) return;
  const config = readSyncedConfig();
  if (!config) return;
  const originUrl = sessionOrigin(cwd, config.origins);
  if (!originUrl || !config.origins.has(originUrl)) return;
  if (!repoArms(config, originUrl).recall) return;
  const context = subagentContext(sessionId);
  // The parent was given nothing, or nothing was kept for it: the subagent
  // starts as it always has. No request is made to find out more.
  if (context === null) return;
  const agentId = typeof input?.agent_id === 'string' ? input.agent_id : '';
  if (agentId !== '') {
    queueSubagentServe(sessionId, {
      agentId,
      ordinals: context.ordinals,
      chars: context.chars,
    });
  }
  await new Promise((resolve) => {
    process.stdout.write(subagentStartPayload(context.text), () => resolve());
  });
}

async function main() {
  const raw = await readStdin();
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return; // no / non-JSON stdin (e.g. a manual TTY run) → nothing to do
  }

  // One normalisation, at the entry. `cwd` is `workspace_roots[0]` under Cursor,
  // and the agent hint this sets is what `readAuthHeader` and the emitter below
  // both read. See `adoptHookInput`.
  const { agent, sessionId, cwd, event, transcriptPath, agentId } = adoptHookInput(input);
  // A subagent starting rather than a prompt. Its payload carries the parent's
  // `session_id`, so everything below would treat it as the parent's next turn:
  // a drain, a session row, a marker write. It takes its own path.
  if (event === 'SubagentStart') {
    await serveSubagent(input, { agent, sessionId, cwd });
    return;
  }
  // Copilot fires this event for a subagent's task too, with `agent_id` on it (Claude
  // Code never does). That prompt is the parent's own instruction, which
  // `SubagentStart` already served, so a recall here would serve the same rules twice
  // and file the parent's words as the person's turn. `agentId` is set under Copilot
  // alone (`adoptHookInput`).
  if (agentId) return;
  // Only the person's own words: an earlier chat the Threads page carried into this message
  // (`_carried.mjs`) is neither what recall searches for nor something they said now, so the
  // search text, the correction report, the rule note and the handoff snapshot all skip it.
  const prompt = typeof input?.prompt === 'string' ? ownWords(input.prompt) : '';
  if (!sessionId || !cwd) return;
  // The prompt is required under Claude and Codex, and absent on Cursor's
  // `sessionStart`, which this hook also runs on before there is a prompt to read.
  // Cursor's prompt event (`beforeSubmitPrompt`) carries one and takes the same path
  // as Claude's. The `sessionStart` turn-1 bundle is requested with an empty
  // `taskContext` and ranked on the repo scope alone (`originUrl` + `cwd`).
  if (!prompt && agent !== 'cursor') return;

  // A background task finishing or a peer reporting back is not a prompt, though
  // the host fires this hook on both as on a typed message. Nothing below is for
  // them: no drain, no bundle, no session-row event (it vouches for the person's
  // words), no rule note, no marker write. Before the allowlist on purpose, since
  // that gate can ask the server; the row it leaves names no repo.
  if (isHostNotice(prompt)) {
    recordRecallOutcome(sessionId, RECALL_OUTCOMES.HOST_NOTICE);
    return;
  }

  // Once a day, in the background: renew the sign-in, report this machine's CLI version,
  // send repo facts, check for a newer harborloop. Before the allowlist gate on purpose:
  // it is about the machine, sends nothing about this repo, and never waits. Started as
  // the hook exits (`dailyStart`).
  dailyStart = { force: false };

  // The engagement gate: purely LOCAL, before any network. Resolve the repo's
  // git origin and match it against the user's mirrored harbor allowlist. An
  // unknown / personal / non-git repo no-ops here: no prompt or origin egress.
  const config = readSyncedConfig();
  if (!config) {
    // hooks installed but origins not synced yet → no-op
    recordRecallOutcome(sessionId, RECALL_OUTCOMES.NO_CONFIG);
    return;
  }
  let originUrl = sessionOrigin(cwd, config.origins);
  // The home folder itself stays off, even with work outside a repo on
  // (`isHomeFolder`): no recall, no capture, and not even the refresh below, so an
  // agent started in `~` sends nothing at all. No notice either: "someone with manage rights can turn
  // it on" would be false here, and the first real scratch folder is told what applies.
  if (!originUrl && isHomeFolder(cwd)) {
    recordRecallOutcome(sessionId, RECALL_OUTCOMES.NO_ORIGIN, 'home');
    return;
  }
  if (!originUrl || originUrl === OUTSIDE_REPOS_ORIGIN) {
    // A folder with no git remote: work outside a repo. It runs only when the
    // workspace sends that work to a Space, which someone with manage rights decides in the app, so ask
    // the server on the same rate-limited, bearer-only refresh a miss below uses,
    // whether or not the key is cached: turning it on or off reaches a machine within
    // ten minutes without `harbor init`. The request carries no folder, prompt or path.
    const refreshed = await refreshSyncedOrigins();
    // The same rule again on the fresh list: a repo with no remote bound since the
    // last sync is keyed on itself, and anything else goes outside a repo or nowhere.
    if (refreshed) originUrl = sessionOrigin(cwd, refreshed);
    if (!originUrl) {
      recordRecallOutcome(sessionId, RECALL_OUTCOMES.NO_ORIGIN);
      await tellOutsideOffOnce();
      return;
    }
  } else if (!config.origins.has(originUrl)) {
    // The allowlist is a local snapshot, so a MISS has two causes that look
    // identical from here: this repo is genuinely not ours, or somebody bound
    // it after our last `harbor bind`. Ask the server once (rate-limited, and
    // carrying no repo information) before treating silence as the answer.
    const refreshed = await refreshSyncedOrigins();
    if (!refreshed || !refreshed.has(originUrl)) {
      recordRecallOutcome(sessionId, RECALL_OUTCOMES.NOT_ALLOWLISTED);
      await tellOffHereOnce(originUrl);
      return;
    }
  }

  // From here on, every outcome row names its repo, so `harbor doctor --recall` can
  // say which repo the empty bundles came from. After the allowlist gate on
  // purpose: the repos that miss it are the personal and client ones, and naming
  // them would break the promise that Harbor learns nothing about them (a pasted
  // `doctor` output would carry them).
  setRecallOrigin(originUrl);

  // `harbor off`. Bare `off` stops both arms, and it has to stop them here, before
  // the drain or any network call, because "off" that still reports is not off. The
  // narrower `off --capture` leaves this branch alone and only silences the bar below.
  // No marker is written on the way out: the marker is this session's master
  // switch, so its absence also makes `session-report.mjs` a no-op and keeps the
  // session out of every other session's drain.
  const arms = repoArms(config, originUrl);
  if (!arms.recall) {
    recordRecallOutcome(sessionId, RECALL_OUTCOMES.RECALL_OFF);
    return;
  }

  /**
   * Register this checkout, so the machine can wire itself. This is the only moment
   * anything local learns where a bound repo is: the server binds an origin, and the
   * local repo registry is the missing half. A new row starts the daily run
   * (`src/daily.ts`) as this hook exits, which installs the `x-harbor-origin`
   * project entry (`noteCheckout`).
   *
   * Below the arms gate: `harbor off` has to mean off, and a paused repo must not
   * acquire a project entry it never asked for. Never for work outside a repo: the
   * reserved key names no checkout, and registering a personal folder would have the
   * daily job write a project MCP entry for it.
   */
  const repoRoot = originUrl === OUTSIDE_REPOS_ORIGIN ? null : gitRoot(cwd);
  if (repoRoot && noteCheckout(originUrl, repoRoot, config.origins)) dailyStart = { force: true };

  const authHeader = readAuthHeader();
  if (!authHeader) {
    // no pasted token → can't reach the backend
    recordRecallOutcome(sessionId, RECALL_OUTCOMES.NO_AUTH);
    return;
  }

  const { apiBase } = config;

  // The marker's presence is the once-per-session sentinel that splits the read:
  // absent means turn 1 (eager full bundle, seed the signature), present means turns
  // 2..N (a delta, only on a topic shift). The drain runs on every prompt
  // (self-limiting: a drained marker flips to reported:true) and is independent of
  // the read, so the two run concurrently to stay under the UserPromptSubmit timeout.
  const marker = readMarker(markerPathFor(sessionId));
  // Backfill: a marker with no `transcriptPath` could never be scraped by its drain.
  // One guarded write upgrades it, and fires at most once per such session.
  if (marker && !marker.transcriptPath && transcriptPath) {
    writeMarker(sessionId, marker.reported, undefined, transcriptPath);
  } else if (marker) {
    // Stamp liveness on every prompt, including the quiet ones: a steady on-topic
    // turn fires no network call and writes no marker, so without this a session in
    // a long focused stretch looks idle to every other terminal and gets its books
    // closed. (The backfill branch above already stamps, via `writeMarker`.)
    touchMarker(sessionId);
  }
  // Has the host thrown this session's context away since we last looked? Cheap: it
  // reads only the bytes appended to the transcript since the previous prompt.
  // `deliveredAt` is the gate: a session served a `204` on turn 1 holds no Harbor
  // context, so a compaction takes nothing from it. Two detectors, either of which
  // suffices: the transcript probe (one parseable format) and `contextReset`, the
  // latch `session-compact.mjs` sets from the host's own compaction event.
  const scan = scanForContextTruncation(transcriptPath, marker?.scanOffset);
  // The served keys of this session's own `harbor_get_knowledge` answers, so a
  // later recall leaves out what those calls served (`toolServedKeysIn`).
  const toolServedKeys = mergeToolServedKeys(marker?.toolServedKeys, scan.servedKeys);
  // A boundary older than the last repair is that repair's. A prompt typed while
  // `/compact` runs is repaired off the latch before the host appends the boundary,
  // and the next prompt would then find it and re-send the same block.
  const scannedAt = new Date().toISOString();
  const alreadyRepaired =
    typeof scan.compactedAt === 'string' &&
    typeof marker?.repairedAt === 'string' &&
    Date.parse(scan.compactedAt) <= Date.parse(marker.repairedAt);
  const contextLost = Boolean(
    marker &&
      ((scan.truncated && !alreadyRepaired) || marker.contextReset === true) &&
      typeof marker.deliveredAt === 'string'
  );
  const query = buildRecallQuery({ text: prompt });
  const ctx = {
    sessionId,
    originUrl,
    cwd,
    prompt,
    query,
    marker,
    transcriptPath,
    redelivery: contextLost,
    toolServedKeys,
  };

  // The session row's prompt event (and Cursor's `sessionStart`) runs beside the
  // read, so turn 1 pays nothing for it (`_session-row.mjs`). Its answer names the
  // other sessions on this repo, the rules replaced since, and the rules put
  // live since the last prompt. The rule note is planned first because the event
  // carries its fingerprints (hashed, never the words): the lines the note asks the
  // agent to quote as `statedBy`. Local only, and off with the capture arm. Never on a
  // slash command (`/compact keep the API notes`): its words are the command's arguments.
  const rulePlan = arms.capture && prompt !== '' && !isHostCommand(prompt) ? planRuleNote(sessionId, prompt) : null;
  // "Where you left off" (`_left-off.mjs`): a chat's first prompt hears of the person's last
  // chats in this repo, any agent, read off this machine's snapshots. Never on a slash
  // command, nor when Harbor Code was told not to carry it (`HARBOR_LEFT_OFF=0`), nor in a
  // session that continues an earlier one (a compaction or a resume: not a new chat).
  const leftOff =
    !marker && prompt !== '' && !isHostCommand(prompt) && leftOffWanted() && !continuesEarlier(transcriptPath)
      ? leftOffChats({ originUrl, sessionId, transcriptPath, exclude: leftOffExcluded() })
      : [];
  // Harbor Handoffs: `handoff` asks the agent to write the note this turn,
  // `handoff pick` loads one, and a session's first prompt hears of one waiting. Beside the
  // read, so it costs the prompt no extra wait; `null` on a prompt that is none of these.
  // A new turn: its edits may be answered from their text again (`session-toolcontext.mjs`).
  newTextPullTurn(sessionId);
  const [, knowledge, { others, replaced, newRules, learned }, , handoff, reviewWaiting] = await Promise.all([
    drainOtherSessions(apiBase, authHeader, sessionId),
    recallForTurn(apiBase, authHeader, ctx),
    reportSessionEvent({ input, sessionId, cwd }, event, {
      statedHashes: rulePlan?.hashes ?? [],
      leftOffSince: leftOffSince(leftOff),
    }),
    // The correction the person may be typing, sent
    // beside the recall so the server can read the rule in it. Capture arm
    // only, like the rule note; the response is not waited on past 2 s.
    arms.capture ? reportCorrection(apiBase, authHeader, ctx) : null,
    handoffForPrompt({
          apiBase,
          authHeader,
          // The vendor the session runs in. `agent` names only Cursor and Copilot.
          agent: hostAgentName() ?? 'agent',
          sessionId,
          originUrl,
          cwd,
          prompt,
          transcriptPath,
          firstTurn: !marker,
          // Claude Code and Codex show the person the notice; Cursor and Copilot do not, so
          // there the model is the one that says a handoff is waiting.
          noticeShown: receiptCapable(agent),
        }),
    // What waits in Review, on the local app, where nothing else tells the person.
    // Only where the person sees the notice (Claude Code and Codex).
    receiptCapable(agent) ? reviewWaitingNotice({ apiBase, firstTurn: !marker }) : null,
  ]);

  // The failure nobody was told about: a `request-failed` read was silent, the hook
  // returned null, and the agent answered with no Harbor knowledge while nothing on
  // screen distinguished that turn from one where Harbor had nothing to say. The
  // person is the one who can act on it. Read against the marker before the write
  // below stamps it, and once per session. A turn-1 failure writes no marker (so the
  // read retries), so it can say this again on the next prompt; every repeat is true.
  const sayRecallFailure =
    recallFailure !== null && typeof marker?.failureNoticedAt !== 'string';
  // The app on this machine is down (a reboot, most often): start it, and say
  // that instead of the failure. See `_local-start.mjs`.
  const startedLocalApp =
    recallFailure !== null && isUnreachableReason(recallFailure) && startLocalApp();

  // A new install is told what is going on, for its first three sessions.
  // Counted here, after the read, so only a turn 1 the server answered bumps
  // the count (see `noteSessionSeen`). What hangs off it below: an empty first
  // answer gets a line instead of silence.
  const sessionOrdinal = !marker && recallFailure === null ? noteSessionSeen() : null;
  const newInstall = sessionOrdinal !== null && sessionOrdinal <= NEW_INSTALL_SESSIONS;

  // The scan offset and the loss latch are persisted after the read, unconditionally,
  // so one compaction is detected once. A repair that hit a transport fault gets one
  // retry (`REDELIVERY_MAX_ATTEMPTS`, counted in the persisted `redeliveryAttempts`):
  // attempt 0 leaves both detectors armed, attempt 1 clears them and logs
  // `context-lost`. A 204 earns no retry: the server looked and chose to serve nothing,
  // and asking again would cost a round trip on every later prompt.
  const repairFailed = contextLost && recallFailure !== null;
  const repairAttempts = Number.isInteger(marker?.redeliveryAttempts)
    ? marker.redeliveryAttempts
    : 0;
  const retryRepair = repairFailed && repairAttempts < REDELIVERY_MAX_ATTEMPTS;
  // The capture net's silent half. The bar rides turn 1 (`marker` absent) because
  // `session-capture.mjs` can fire its trigger at the end of that very turn. It is
  // sent again on the first prompt after a compaction, or when this session has no
  // record of sending it, since the Stop hook's short line goes only to an agent that
  // provably holds the bar (`captureBarHeld`). It reads the compaction signals alone,
  // not `contextLost`, because the bar does not depend on recall.
  const contextCompacted = Boolean(
    marker && ((scan.truncated && !alreadyRepaired) || marker.contextReset === true)
  );
  const sendBar =
    arms.capture && (!marker || contextCompacted || typeof marker.barAt !== 'string');
  // Stamped only where it arrives. A Cursor below 3.17 drops what its prompt event
  // returns (`cursorDropsNotes`), so a bar sent there is not held; its
  // `sessionStart` (no prompt) does deliver.
  const barLands = !(agent === 'cursor' && prompt !== '' && cursorDropsNotes(input?.cursor_version));
  updateMarkerRecall(sessionId, {
    ...(sendBar && barLands ? { barAt: scannedAt } : {}),
    // Held back on a retry turn, so the detectors still fire next prompt. Every
    // other turn advances and clears exactly as it always has.
    ...(retryRepair ? {} : { scanOffset: scan.offset, contextReset: false }),
    // Reset on any turn that is not a retry, so a SECOND compaction later in the
    // same session gets its own attempt rather than inheriting a spent counter.
    redeliveryAttempts: retryRepair ? repairAttempts + 1 : 0,
    ...(sayRecallFailure ? { failureNoticedAt: new Date().toISOString() } : {}),
    // Stamped when this turn settled a compaction, success or a 204 alike. The
    // host created the boundary before this process started, so a late one is
    // always older than this.
    ...(contextLost && !retryRepair ? { repairedAt: scannedAt } : {}),
    toolServedKeys,
  });

  // The capture bar (`sendBar`) is composed here rather than inside the readers, so
  // it survives a recall that serves nothing: a `204` yields `knowledge === null` and
  // the bar still goes out. Order: a picked handoff first (what the turn is about), a
  // replaced rule (it corrects something the agent holds), the recalled rules, the
  // newly live rules, the "live now" lines, then the rule note (about this
  // message, so after what Harbor knows) and the bar.
  const ruleNote = rulePlan?.text ?? null;
  // The capture ask the last turn's end could not make quietly (Gemini CLI,
  // `_deferred-capture.mjs`): the agent records first, then answers this message.
  const deferredCapture = prompt !== '' ? takeDeferredCaptureAsk(sessionId) : null;
  // A picked or listed handoff already says where the work is; the brief would repeat it.
  const leftOffContext = handoff?.context ? null : leftOffBlock(leftOff, learned);
  // After a compaction, what it dropped and the rules above do not carry: the agent's plan,
  // the files it changed and the person's asks, read off the end of this chat's transcript
  // (`_kept-work.mjs`). Beside the rules sent again, on the same first prompt after it.
  const keptContext =
    contextCompacted && prompt !== '' && !isHostCommand(prompt)
      ? keptAfterCompactBlock(readKeptWork(transcriptPath), { cwd })
      : null;
  const parts = [
    handoff?.context ?? null,
    replacedRulesBlock(replaced),
    knowledge,
    keptContext,
    newRulesBlock(newRules, originUrl),
    liveNowBlock(others, Date.now(), originUrl),
    leftOffContext,
    ruleNote,
    deferredCapture,
    oneTurnBlock(),
    sendBar ? captureBar() : null,
  ].filter((part) => typeof part === 'string' && part.length > 0);
  // No rule list goes under the prompt: the end of the turn lists the rules the
  // answer cites (`session-capture.mjs`, `_receipt.mjs`). The update notice, the
  // recall-failure line, the guardrail announcement and the replaced-rule line are
  // not gated on `config.receipt`, which is about volume: these are operational. The
  // announcement is said once, on a first turn, and only where the host shows a
  // `systemMessage`, so a Cursor session never uses it up (`_guardrail-announce.mjs`).
  const announcement =
    !marker && receiptCapable(agent)
      ? guardrailAnnouncement(originUrl, { toolGuard: config.toolGuard === true, capture: arms.capture })
      : null;
  // The first session in a folder with no remote, on this machine, is told where its
  // work goes and how to stop it, once per machine (`noteNoticeOnce`). Read after
  // the refresh above, so a Space named a minute ago is named here.
  const outsideNotice =
    originUrl === OUTSIDE_REPOS_ORIGIN && receiptCapable(agent) && noteNoticeOnce(OUTSIDE_ON_ENTRY)
      ? outsideOnNotice(readSyncedConfig()?.outsideReposSpace ?? config.outsideReposSpace)
      : null;
  // Door 7's line and the replaced-rule line explain why the agent is about to change
  // course, and the server sends each once. A person outside this repo's Space is told
  // once per session, on turn 1 only, since a delta carries the same header.
  const notInSpaceLine = !marker && notInSpace !== null ? notInSpaceNotice(notInSpace) : null;
  const systemMessage = joinSystemMessages(
    receiptCapable(agent) ? (handoff?.notice ?? null) : null,
    replacedRulesNotice(replaced),
    outsideNotice,
    notInSpaceLine,
    newRulesNotice(newRules, originUrl),
    reviewWaiting,
    leftOffContext !== null && receiptCapable(agent) ? leftOffNotice(leftOff) : null,
    newInstall && knowledge === null ? newInstallNotice(originUrl) : null,
    announcement?.message ?? null,
    startedLocalApp
      ? LOCAL_STARTING_NOTICE
      : sayRecallFailure
        ? recallFailureNotice(recallFailure, recallShortened)
        : null,
    upgradeNotice(HARBOR_DIR)
  );
  // `systemMessage` alone is a valid payload: a workspace whose bundle came back 204
  // produces no `parts`, and those machines are the likeliest to be running something old.
  if (parts.length > 0 || systemMessage !== null) {
    await emitAdditionalContext(parts.length > 0 ? parts.join('\n\n') : null, systemMessage);
  }
  announcement?.commit();
}

/**
 * One line, to the person, when the read failed as a fault.
 *
 * It says what happened in words, never the error code, which stays in the outcome
 * log's `detail`. Three causes: Harbor never answered, it answered too late, or it
 * answered with an error of its own. The one command it names is bare
 * `harbor doctor`, which asks the backend for the loop numbers and says "the backend
 * is unreachable" when it cannot. Cursor never sees it: `emitAdditionalContext`
 * drops `systemMessage` for that host.
 */
function recallFailureNotice(reason, shortened) {
  const unreachable = reason === 'timeout' || isUnreachableReason(reason);
  // A 401 or 403 that got this far is a sign-in the refresh could not heal
  // (expired, revoked, another workspace's), not a fault on Harbor's side.
  const signInRefused = reason === '401' || reason === '403';
  const cause =
    reason === 'timeout'
      ? 'Harbor did not answer in time'
      : unreachable
        ? 'Harbor could not be reached'
        : signInRefused
          ? "Harbor did not accept this machine's sign-in"
          : "Harbor's server ran into an error";
  const next = unreachable
    ? 'Run `harbor doctor` to check the connection.'
    : 'Run `harbor doctor` to see why.';
  // The second sentence is the one the person can act on: plain "timed out" on a
  // stalled machine reads as a slow server, when this connection never answers and
  // we stopped waiting for it.
  const budget = shortened
    ? ` This machine's connection has hung twice, so Harbor is only waiting ` +
      `1s for it and will try the full wait again in a few minutes. ` +
      `Check your network or VPN.`
    : '';
  return (
    `${said('⚓ No Harbor context this turn')}: ${cause}.${budget} ` +
    `${said('The agent is answering without your rules.')} ${next}`
  );
}

/** Blank line between them: two unrelated facts, not one paragraph. */
function joinSystemMessages(...messages) {
  const present = messages.filter((m) => typeof m === 'string' && m.trim() !== '');
  return present.length === 0 ? null : present.join('\n\n');
}

// Force a clean exit(0) once work + any stdout flush completes: fetch's keep-
// alive sockets would otherwise delay a natural exit, stalling the prompt.
function exit() {
  if (dailyStart) startDaily(dailyStart);
  process.exit(0);
}
main().then(exit, exit);
