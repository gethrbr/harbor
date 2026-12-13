#!/usr/bin/env node
// harbor CLI/IDE KG-parity hook - `Stop`.
//
// The capture safety net. Recall is automatic (`session-context.mjs`), but capture
// depends on the model calling `harbor_record_learning`. On the first `Stop` of a
// substantive session in a harbor-bound repo this hook blocks the stop with a
// one-line `record_learning` instruction (`CAPTURE_TRIGGER`); the bar itself
// arrives as silent `additionalContext` from `session-context.mjs`. `Stop` fires
// every turn, so the latch (`hasCaptureMarker`) allows one pass per leg; a
// compaction re-opens it (`rearmCaptureMarker`).
//
// Runs in the user's own Node: built-ins and `./_shared.mjs` only.
// Any error or gate miss is `exit 0`, never exit 2 (which would surface stderr).

import { join } from 'node:path';

import { reportCitationsAtTurnEnd } from './_citation-report.mjs';
import { answerForStatus, drainFireQueue } from './_fire-drain.mjs';
import { reportSessionEvent } from './_session-row.mjs';
import {
  CAPTURE_MAX_RETRIES,
  HARBOR_DIR,
  adoptHookInput,
  captureBarHeld,
  codexHeadless,
  waitsOnPerson,
  captureHints,
  capturePassOutcome,
  gitRoot,
  hasCaptureMarker,
  hookAgent,
  hostAgentName,
  hostIsCopilot,
  lastAgentText,
  lastRequestFailureReason,
  liveChangeAfter,
  noteLiveScan,
  postJson,
  pruneCaptureMarkers,
  readAuthHeader,
  readCaptureMarker,
  readStdin,
  readSyncedConfig,
  rearmCaptureMarker,
  recordLandedAfterWork,
  renderCaptureTrigger,
  repoArms,
  ruleFollowUpScan,
  sessionChangedLiveSystems,
  sessionDidRepoWork,
  sessionOrigin,
  sessionHeldConversation,
  sessionLastReadUnreachable,
  settleCaptureMarker,
  transcriptHostVersion,
  tryLock,
  versionAtLeast,
  writeCaptureMarker,
} from './_shared.mjs';
import {
  askedRuleIn,
  oldCursorNoticeDue,
  readRuleNote,
  renderRuleFollowUp,
  ruleHint,
  writeRuleNote,
} from './_spoken-rule.mjs';
import { receiptCapable, usedRulesNotice } from './_receipt.mjs';
import { handoffAtStop } from './_handoff.mjs';
import { deferCaptureAsk } from './_deferred-capture.mjs';
import { sendBackOnce, sentBackNotice, sentBackReason } from './_turn-check.mjs';

/** One batch's budget. Stop's own timeout is 10 s, and a batch is one request. */
const FIRE_POST_TIMEOUT_MS = 4000;

/**
 * The first Claude Code that continues a turn on Stop `additionalContext`
 * (its changelog, 2.1.163). Older ones ignore the field, and the pass would
 * silently never run.
 */
const CLAUDE_STOP_CONTEXT_SINCE = [2, 1, 163];

/**
 * Can this host take the pass as Stop `additionalContext`? Only a Claude Code
 * whose own transcript proves it is new enough; anything unproven gets the block.
 *
 * The block reads as an error (`Stop hook error: <reason>`), while
 * `additionalContext` shows as `Stop hook feedback` with no error status and
 * continues the turn the same way. A `systemMessage` beside it still shows.
 *
 * @param {string} transcriptPath
 */
function stopContextCapable(transcriptPath) {
  if (hostAgentName() !== 'claude') return false;
  return versionAtLeast(transcriptHostVersion(transcriptPath), CLAUDE_STOP_CONTEXT_SINCE);
}

/**
 * Emit the Stop block decision (force one more turn) and await the stdout flush
 * so the forced exit can't truncate it. `{ decision: 'block', reason }` is the
 * documented mechanism: Claude does not stop and receives `reason` as the
 * instruction for how to proceed (MCP tools work normally in that continuation).
 * A Claude Code that can take it (`stopContextCapable`) is sent the same text as
 * `additionalContext` instead, which continues the turn without an error label.
 */
function emitBlock(reason, systemMessage = null, { asContext = false } = {}) {
  // Cursor translates `{decision:'block', reason}` into its own `followup_message`,
  // so this payload needs no Cursor arm. Copilot is the exception: VS Code's agent
  // mode ignores the top-level block and reads `hookSpecificOutput: {hookEventName:
  // 'Stop', decision, reason}`, so Copilot gets both. Claude Code is not sent the
  // nested one: its Stop has none.
  const block = { decision: 'block', reason };
  const said = systemMessage === null ? {} : { systemMessage };
  const payload = JSON.stringify(
    hostIsCopilot()
      ? { ...block, hookSpecificOutput: { hookEventName: 'Stop', ...block } }
      : asContext
        ? { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: reason }, ...said }
        : { ...block, ...said }
  );
  return new Promise((resolve) => {
    process.stdout.write(payload, () => resolve());
  });
}

/**
 * Gemini CLI: its turn end has no quiet way to continue. A `deny` there is shown as
 * "Agent execution blocked: <reason>" with "This request failed" under it, and the
 * reason is sent as a prompt of its own, so the ask goes to the next prompt's hidden
 * context instead (`_deferred-capture.mjs`). A rule the person stated goes the way a
 * loose one already does: the next prompt's note (`unrecordedRule`). The person's
 * line of used rules still shows now.
 *
 * @param {string} sessionId
 * @param {{ reason?: string, rule?: { quote: string, proposed?: string, tier: string, at: string } | null }} ask
 * @param {string|null} used
 */
async function deferToNextPrompt(sessionId, { reason, rule = null }, used) {
  if (typeof reason === 'string') deferCaptureAsk(sessionId, reason);
  if (rule !== null) {
    writeRuleNote(sessionId, {
      pendingRule: null,
      unrecordedRule: { quote: rule.proposed ?? rule.quote, tier: rule.tier, at: rule.at },
    });
  }
  if (used !== null) await emitMessage(used);
}

/** The person's line alone, on a Stop that lets the agent stop. */
function emitMessage(systemMessage) {
  return new Promise((resolve) => {
    process.stdout.write(JSON.stringify({ systemMessage }), () => resolve());
  });
}

/**
 * The rules this turn's answer says it used, for the person, or `null`
 * (`_receipt.mjs`). Only where the host shows a line and the receipt is on.
 *
 * Decided before the capture pass and sent with its block, because the
 * Stop that follows the forced turn is `stop_hook_active` and carries the pass's
 * "Done.", not the answer. One payload either way: stdout is one JSON object.
 */
function usedRules(sessionId, lastAssistantMessage) {
  if (!receiptCapable(hookAgent())) return null;
  if (readSyncedConfig()?.receipt !== true) return null;
  return usedRulesNotice(sessionId, lastAssistantMessage);
}

/**
 * The window a re-armed latch must judge everything against, or `undefined` when
 * the whole transcript still counts.
 *
 * Present only after `rearmCaptureMarker`, i.e. only on a session whose context
 * the host has thrown away at least once. An unparseable stamp degrades to
 * `undefined`, which is the first-pass behaviour rather than a broken window.
 *
 * @returns {number|undefined}
 */
function rearmWindow(marker) {
  const at = Date.parse(marker?.rearmedAt ?? '');
  return Number.isFinite(at) ? at : undefined;
}

/**
 * A settled latch, re-opened when a live system was changed after its pass; the
 * latch as it stands after the check.
 *
 * Reads only the transcript bytes since the last Stop (`liveChangeAfter`). The
 * window starts at the change itself, so the outcome scan cannot read the earlier
 * pass as this leg's and settle again. Every gate still has to pass after this.
 * @param {string} sessionId
 * @param {object} marker a settled latch.
 * @param {string} transcriptPath
 * @returns {object}
 */
function rearmOnLiveChange(sessionId, marker, transcriptPath) {
  const firedAt = Date.parse(marker.firedAt ?? '');
  if (!Number.isFinite(firedAt)) return marker;
  const { at, scannedTo } = liveChangeAfter(transcriptPath, marker.liveScannedTo, firedAt);
  if (at === null || !Number.isFinite(at)) {
    noteLiveScan(sessionId, scannedTo);
    return marker;
  }
  rearmCaptureMarker(sessionId, new Date(at).toISOString());
  return readCaptureMarker(sessionId) ?? marker;
}

/**
 * Did this latch fire a pass at or after `since`? `firedAt` is written by
 * `writeCaptureMarker` on every fire; a latch from before it existed has none and
 * reads as not fired, which is the behaviour it had.
 *
 * @param {object} marker
 * @param {number} since
 * @returns {boolean}
 */
function firedInLeg(marker, since) {
  const fired = Date.parse(marker?.firedAt ?? '');
  return Number.isFinite(fired) && fired >= since;
}

/**
 * How many times this session has already re-armed, or `null` to stop now. Reads
 * the one transcript scan that tells a rejected pass from a completed one, then
 * settles the latch. An `unknown` outcome settles too, except under a re-arm
 * window, where the first Stop after a compaction finds no trigger by design.
 * @param {string} sessionId
 * @param {object|null} marker the latch body, or null when this session has none.
 * @param {string} transcriptPath
 * @param {number|undefined} since the re-arm window, from `rearmWindow`.
 * @returns {number|null}
 */
function captureRetryCount(sessionId, marker, transcriptPath, since) {
  if (!marker) return 0;
  if (marker.settled) return null;
  const retries = Number.isInteger(marker.retries) ? marker.retries : 0;
  if (retries >= CAPTURE_MAX_RETRIES) {
    settleCaptureMarker(sessionId);
    return null;
  }
  const outcome = capturePassOutcome(transcriptPath, since);
  // Under a window `unknown` keeps waiting, unless the latch says a pass already
  // went out in this leg: then the transcript cannot show the pass (a host shape
  // the reader does not know), and waiting would fire the pass on every Stop.
  if (since !== undefined && outcome === 'unknown' && !firedInLeg(marker, since)) return retries;
  // 'landed' did its job; 'none' is the bar's own normal outcome and is not
  // nagged. Only a rejection means the pass never got to run.
  if (outcome !== 'rejected') {
    settleCaptureMarker(sessionId);
    return null;
  }
  return retries + 1;
}

/**
 * Is this repo bound, recording, and signed in? The rule follow-up's own gate,
 * the same three facts the capture pass checks, read only when there is a rule
 * to follow up, so a Stop with none pays no `git` call for it.
 *
 * @param {string} cwd
 * @returns {boolean}
 */
function captureArmOn(cwd) {
  const config = readSyncedConfig();
  if (!config) return false;
  const originUrl = sessionOrigin(cwd, config.origins);
  if (!originUrl || !config.origins.has(originUrl)) return false;
  return repoArms(config, originUrl).capture && Boolean(readAuthHeader());
}

/**
 * The rule to put in front of the agent at this Stop, or null. A tight pending
 * rule nothing recorded blocks once (`blockedAt` marks it); a loose one, or a
 * turn the transcript cannot place, goes to `unrecordedRule` for the next prompt's
 * hidden note. An agent that ended on a question about keeping a rule leaves
 * `askedRule`, so a bare "yes" is read as that rule (door 3). Sends nothing.
 * @param {string} sessionId
 * @param {string} cwd
 * @param {string} transcriptPath
 * @param {string} lastAssistantMessage the payload's, `''` on a host that sends none.
 * @returns {{quote: string, tier: string, at: string, proposed?: string}|null}
 */
function ruleAtStop(sessionId, cwd, transcriptPath, lastAssistantMessage) {
  const note = readRuleNote(sessionId);
  const pending = typeof note?.pendingRule?.quote === 'string' ? note.pendingRule : null;
  let agentText = lastAssistantMessage;
  let armOn = null;
  if (pending !== null) {
    armOn = captureArmOn(cwd);
    if (!armOn) {
      writeRuleNote(sessionId, { pendingRule: null });
      return null;
    }
    const scan = ruleFollowUpScan(transcriptPath, pending.quote, Date.parse(pending.at ?? ''));
    if (agentText === '') agentText = scan.agentText;
    if (scan.anchored && scan.landed) {
      writeRuleNote(sessionId, { pendingRule: null, unrecordedRule: null });
    } else if (typeof pending.blockedAt === 'string') {
      // The block was the last lever this build has. Lever 3, the held draft, is
      // still undecided and is not built.
      writeRuleNote(sessionId, { pendingRule: null });
    } else if (pending.tier === 'tight' && scan.anchored) {
      // The agent is asking the person something. A block now arrives as the next user
      // message on Codex, Cursor and Copilot and gets answered in the person's place (the
      // 0.6.26 bug, by this route). The rule stays pending for the next Stop.
      if (!waitsOnPerson(agentText)) {
        writeRuleNote(sessionId, { pendingRule: { ...pending, blockedAt: new Date().toISOString() } });
        return pending;
      }
    } else {
      writeRuleNote(sessionId, {
        pendingRule: null,
        unrecordedRule: { quote: pending.proposed ?? pending.quote, tier: pending.tier, at: pending.at },
      });
    }
  }
  // With a pending rule the scan already read the turn; its silence is the answer.
  if (agentText === '' && pending === null) agentText = lastAgentText(transcriptPath);
  const question = askedRuleIn(agentText);
  if (question !== null && (armOn ?? captureArmOn(cwd))) {
    writeRuleNote(sessionId, { askedRule: { quote: question, at: new Date().toISOString() } });
  }
  return null;
}

/**
 * The payload, read once for the jobs at the bottom; null when stdin is not JSON (a manual TTY run).
 *
 * Null for a subagent stopping, too. Copilot fires `Stop` when a subagent ends its
 * turn (Copilot CLI 1.0.98, with `agent_id` on it), and `adoptHookInput` reads that as
 * `SubagentStop`. None of the three payload jobs is for it: the capture pass would ask a
 * subagent to record what its parent is still working on, and the session row and the
 * citation report belong to the session, which has not stopped. The fire queue still goes.
 */
async function readPayload() {
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    return null;
  }
  if (adoptHookInput(input).event === 'SubagentStop') return null;
  return input;
}

async function main(payload) {
  const input = await payload;
  if (input === null) return; // let the agent stop

  // If we're already continuing BECAUSE a prior Stop block fired, never re-block.
  // (Undocumented for Stop, so belt-and-suspenders - the latch below is the real
  // loop guard; this is a cheap early-out when the field IS present.)
  if (input?.stop_hook_active === true) return;

  // One normalisation, at the entry: `cwd` is `workspace_roots[0]` under Cursor,
  // and every gate below hangs off it.
  const { sessionId, cwd, transcriptPath, lastAssistantMessage } = adoptHookInput(input);
  if (!sessionId || !cwd) return;
  // A headless `codex exec` run hands back the agent's last words: any block here would
  // turn the answer a script asked for into `Done.` (`codexHeadless`).
  if (codexHeadless(transcriptPath)) return;

  // Prune old latches first, so a machine whose sessions all settle early still
  // gets them removed (one readdir plus a small read per latch).
  pruneCaptureMarkers();

  // Harbor Handoffs: the reply goes into this machine's snapshot, and a turn
  // that answered `handoff` has its note saved now. That turn is the note, so nothing else
  // asks the agent for more: the capture pass waits for a later Stop.
  const handoffSaid = await handoffAtStop({
    agent: hostAgentName() ?? 'agent',
    sessionId,
    reply: lastAssistantMessage || lastAgentText(transcriptPath),
    server: () => {
      const config = readSyncedConfig();
      const authHeader = config?.apiBase ? readAuthHeader() : null;
      return config?.apiBase && authHeader ? { apiBase: config.apiBase, authHeader } : null;
    },
  });
  if (handoffSaid !== null) {
    const said = receiptCapable(hookAgent())
      ? [handoffSaid, usedRules(sessionId, lastAssistantMessage)].filter(Boolean).join('\n')
      : '';
    if (said !== '') await emitMessage(said);
    return;
  }

  // A rule the person stated this turn that
  // nothing recorded. Decided first, because when the capture pass fires on the
  // same Stop the rule rides inside it as the first hint: one block, not two.
  const usedLine = usedRules(sessionId, lastAssistantMessage);
  const rule = ruleAtStop(sessionId, cwd, transcriptPath, lastAssistantMessage);
  // The turn check (`_turn-check.mjs`): an armed rule this turn broke anyway sends the agent
  // back once. It rides in the same block as the capture pass or the spoken rule, first,
  // so the agent gets one note, never two.
  const breaks = turnCheckAtStop(sessionId, cwd, transcriptPath, lastAssistantMessage);
  const sentBack = breaks.length > 0 ? sentBackReason(breaks) : null;
  const withSentBack = (reason) => (sentBack === null ? reason : `${sentBack}\n\n${reason}`);
  // The person's line: what Harbor sent back, then the rules the answer used.
  const sentBackLine = breaks.length > 0 && receiptCapable(hookAgent()) ? sentBackNotice(breaks) : null;
  const used = [sentBackLine, usedLine].filter(Boolean).join('\n') || null;
  // No end-of-task pass under Codex: it has no quiet way to continue a turn, a Stop
  // block titles every one `Blocked by hook`, and the agent's `Done.` lands after
  // the real answer. Claude Code takes the pass as quiet `additionalContext`
  // (`stopContextCapable`). The person's own spoken rule (`rule`) still blocks, and so
  // does a broken rule (`sentBack`).
  const hints = hostAgentName() === 'codex' ? null : capturePass(sessionId, cwd, transcriptPath, lastAssistantMessage);
  const asContext = hints !== null || rule !== null || sentBack !== null ? stopContextCapable(transcriptPath) : false;
  if (hints !== null) {
    // The person's own rule outranks the correction hint, which is usually the
    // same line read back from the transcript.
    const ordered = rule === null ? hints : [ruleHint(rule), ...hints.filter((hint) => !hint.startsWith('you said "'))];
    // The short line only for an agent that provably still holds the bar.
    const reason = withSentBack(renderCaptureTrigger(ordered, { short: captureBarHeld(sessionId) }));
    if (hostAgentName() === 'gemini') {
      await deferToNextPrompt(sessionId, { reason }, used);
      return;
    }
    await emitBlock(reason, used, { asContext });
    return;
  }
  // A Cursor below 3.17 dropped the hidden note, so this block is the
  // first the person hears of it; the agent tells them why, once per machine.
  if (rule !== null && hostAgentName() === 'gemini') {
    await deferToNextPrompt(sessionId, { rule, ...(sentBack === null ? {} : { reason: sentBack }) }, used);
    return;
  }
  if (rule !== null) {
    await emitBlock(withSentBack(renderRuleFollowUp(rule, { oldCursor: oldCursorNoticeDue(input.cursor_version) })), used, { asContext });
    return;
  }
  if (sentBack !== null) {
    // Gemini CLI has no quiet way to continue: its next prompt carries the note instead.
    if (hostAgentName() === 'gemini') await deferToNextPrompt(sessionId, { reason: sentBack }, used);
    else await emitBlock(sentBack, used, { asContext });
    return;
  }
  if (used !== null) await emitMessage(used);
}

/**
 * The armed rules this turn broke that were not sent back before, or `[]`. Only in a repo
 * Harbor follows and is not switched off in (`harbor off`), and never while the agent waits
 * on the person: a block then arrives as their answer (the 0.6.26 bug). Local only.
 *
 * @param {string} sessionId
 * @param {string} cwd
 * @param {string} transcriptPath
 * @param {string} lastAssistantMessage the payload's, `''` on a host that sends none.
 */
function turnCheckAtStop(sessionId, cwd, transcriptPath, lastAssistantMessage) {
  const config = readSyncedConfig();
  if (!config) return [];
  const originUrl = sessionOrigin(cwd, config.origins);
  if (!originUrl || !config.origins.has(originUrl)) return [];
  if (!repoArms(config, originUrl).recall) return [];
  if (waitsOnPerson(lastAssistantMessage || lastAgentText(transcriptPath))) return [];
  return sendBackOnce({ sessionId, cwd, originUrl, transcriptPath });
}

/**
 * The forced capture pass: its hints when it fires on this Stop (the latch is
 * written by then), or null when it does not.
 *
 * @param {string} sessionId
 * @param {string} cwd
 * @param {string} transcriptPath
 * @param {string} [lastAssistantMessage] the payload's, `''` on a host that sends none.
 * @returns {string[]|null}
 */
function capturePass(sessionId, cwd, transcriptPath, lastAssistantMessage = '') {
  // Per-session latch (a cheap fs stat, before any scan): a session that already
  // had its forced pass just stops, unless the pass was rejected (the latch records
  // attempted, not completed), the host threw the context away
  // (`rearmCaptureMarker`), or a live system changed after the pass
  // (`rearmOnLiveChange`). A latch file that will not parse still counts as
  // attempted, hence `hasCaptureMarker` before `readCaptureMarker`.
  let marker = hasCaptureMarker(sessionId) ? (readCaptureMarker(sessionId) ?? {}) : null;
  if (marker?.settled === true) marker = rearmOnLiveChange(sessionId, marker, transcriptPath);
  const since = rearmWindow(marker);
  const retryCount = captureRetryCount(sessionId, marker, transcriptPath, since);
  if (retryCount === null) return null;

  // The engagement gate: purely local, before any decision. Resolve the repo's
  // git origin and match the user's mirrored harbor allowlist. An unknown /
  // personal / non-git repo no-ops here (consistent with the read + report hooks:
  // zero egress, no forced turn). A folder with no remote passes as the reserved
  // key only when the workspace sends such work to a Space (`sessionOrigin`).
  const config = readSyncedConfig();
  if (!config) return null; // hooks installed but origins not synced yet → no-op
  const originUrl = sessionOrigin(cwd, config.origins);
  if (!originUrl || !config.origins.has(originUrl)) return null;

  // The capture arm's switch ( `harbor off --capture`, and the
  // capture half of a bare `off`). Resolved from the SAME `repoArms` the bar's
  // injection site uses, so "this repo is not recording" is one fact rather than
  // two that can disagree. It moved below the origin resolution because the
  // switch is now per-repo and there is no repo to key it on before then.
  if (!repoArms(config, originUrl).capture) return null;

  // No pasted MCP bearer → the model couldn't reach `record_learning` anyway, so
  // forcing a pass would only waste a turn. Skip.
  if (!readAuthHeader()) return null;

  // Same reason, one step on: this session's last read hit an outage (refused,
  // unresolved, a gateway's 503), so `record_learning` would fail behind it. A
  // timeout is not one: a healthy Harbor gives those too. No latch is written,
  // so the first Stop after a read that gets through decides afresh.
  if (sessionLastReadUnreachable(sessionId)) return null;

  // Substance gate last (it reads the transcript and may ask git): force a pass
  // only on a session that did work inside this repo (any working tree of it; the
  // shell arm reads `git status` of `root` only). `?? cwd` covers work outside a
  // repo. A leg with `CONVERSATION_PROMPTS` messages from the person, or one that
  // changed a live system (a deploy, a secret, a DNS record), is substantive on
  // its own.
  const root = gitRoot(cwd) ?? cwd;
  const repoWork = sessionDidRepoWork(transcriptPath, root, cwd, since);
  if (!repoWork && !sessionChangedLiveSystems(transcriptPath, since) && !sessionHeldConversation(transcriptPath, since)) {
    return null;
  }

  // The agent already recorded on its own after its last action: the pass would ask
  // it to remember what it just wrote. No latch is written, so the next Stop decides
  // again. Read after the substance gate, which is cheaper. A leg that passed on
  // conversation alone counts the person's messages as its work.
  if (recordLandedAfterWork(transcriptPath, root, cwd, since, { prompts: !repoWork })) return null;

  // Not while the agent waits on the person. A turn that ends on a question is a
  // pause, not the end of the work, and a pass fired there reads as the person's
  // next message and buries the question under "Done.". No latch is written, so
  // the pass fires at the next real end.
  if (waitsOnPerson(lastAssistantMessage || lastAgentText(transcriptPath))) return null;

  // Fire: latch first (a crash mid-pass must not re-fire next turn), then the
  // caller blocks the stop with the one-line trigger. The retry count rides along
  // so a rejected pass is retried at most `CAPTURE_MAX_RETRIES` times, and
  // `rearmedAt` rides along because this replaces the latch.
  writeCaptureMarker(sessionId, retryCount, marker?.rearmedAt);
  // The hints are read only here, after every gate has said yes, since they cost
  // one more pass over the transcript. Same window as the substance gate. With no
  // hints the reason is `CAPTURE_TRIGGER` byte for byte.
  return captureHints(transcriptPath, root, cwd, since);
}

/**
 * Carry the guardrail fire queue to the workspace with the hooks' own bearer, at the
 * end of every turn.
 *
 * Stop is the event both vendors send every turn (Codex never sends SessionEnd),
 * and PreToolUse stays a local deny with no network call. The route takes an agent
 * key or a person's local MCP token (`postAgentGuardrailFires`). The queue rules
 * and the wire projection are `_fire-drain.mjs`'s; only the door differs, and
 * `tryLock` means a drain already holding the queue has nothing to do.
 * Never throws: the engine catches its own.
 */
async function sendFiresAtStop() {
  const config = readSyncedConfig();
  if (!config?.apiBase) return;
  const authHeader = readAuthHeader();
  if (!authHeader) return;
  const url = `${config.apiBase}/context/agent/guardrails/fires`;
  await drainFireQueue({
    // The two paths `guardrail-drain.ts` names: the live ledger `recordFire`
    // appends to, and the rotated queue.
    firesPath: join(HARBOR_DIR, 'guardrail-fires.jsonl'),
    sendingPath: join(HARBOR_DIR, 'guardrail-fires.sending.jsonl'),
    post: async (origin, fires) => {
      const res = await postJson(
        url,
        authHeader,
        { ...(origin === '' ? {} : { originUrl: origin }), fires },
        FIRE_POST_TIMEOUT_MS
      );
      if (res === null) return { kind: 'error', message: lastRequestFailureReason() };
      return answerForStatus(res.status);
    },
    withLock: async (path, critical) => {
      // Renewed: the section posts batches (up to FIRE_POST_TIMEOUT_MS each), which can
      // outlast the lock's 10s staleness bound, and a second drain breaking it would
      // rotate onto a queue still being sent.
      const release = tryLock(path, { renewMs: 2_000 });
      if (release === null) return { kind: 'idle' };
      try {
        return await critical();
      } finally {
        release();
      }
    },
  });
}

/**
 * The session row's Stop, on every turn and whatever the capture pass decides.
 *
 * Also when `stop_hook_active` is set. A turn the capture pass blocked goes
 * on working and stops a second time; skipping that Stop would leave the row on
 * whatever the capture pass's own tool calls last said (`live`) instead of
 * `waiting`. `adoptHookInput` runs here as well as in `main`: what it sets is
 * derived from the one payload, so both calls set the same values.
 */
async function reportStop(payload) {
  const input = await payload;
  if (input === null) return;
  const { sessionId, cwd } = adoptHookInput(input);
  await reportSessionEvent({ input, sessionId, cwd }, 'Stop');
}

/**
 * The citation report, at the end of every turn on every host: what this session
 * was served and what it cited, so a rule's counts land while the session is still
 * open. Codex has no SessionEnd at all (`_citation-report.mjs`).
 */
async function reportCitations(payload) {
  await reportCitationsAtTurnEnd(await payload);
}

// Four independent jobs, and all settle before the forced exit(0): the capture
// pass decides whether this Stop is blocked, and the fire queue, the session
// row and the citation report go out whatever it decides. fetch/keep-alive
// sockets aren't in play here, but mirror the sibling hooks' deterministic exit.
const payload = readPayload();
Promise.allSettled([
  main(payload),
  sendFiresAtStop(),
  reportStop(payload),
  reportCitations(payload),
]).then(() => process.exit(0));
