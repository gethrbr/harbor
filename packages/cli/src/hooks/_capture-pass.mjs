// Per-session capture latches in `~/.harbor/capture/<sid>.json`, and whether the
// capture pass at Stop recorded anything.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isHostLine, typedText } from './_capture-hints.mjs';
import { RECORD_TOOL_SUFFIX, hookAttachmentText, normalizeEntry, toolResultText } from './_citations.mjs';
import { CAPTURE_DIR, MARKER_TTL_MS, readJsonFile } from './_home.mjs';
import { liveChanges } from './_live-changes.mjs';
import { isPathInsideRepo } from './_origin.mjs';
import { BASH_WRITE, IGNORED_PATH_SEGMENTS, entryEditedPaths, entryWithinWindow, shellCommands, transcriptEntries } from './_session-work.mjs';
import { personPrompt } from './_transcript.mjs';

// ---- per-session capture latches (~/.harbor/capture/<sid>.json) -------------
// `session-context.mjs` runs on every prompt, so the capture net must arm at most one
// `record_learning` pass per session: it writes a latch the first time the instruction rides
// out and checks it on every later prompt. The latch is held in CAPTURE_DIR, never deleted on
// use (a running session must stay latched) and GC'd by age. Shape: `{ sessionId, createdAt }`;
// it carries no server state.

/** Filesystem-safe latch filename for a Claude Code session id. */
function captureMarkerFileName(sessionId) {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, '_');
  return `${safe}.json`;
}

export function captureMarkerPathFor(sessionId) {
  return join(CAPTURE_DIR, captureMarkerFileName(sessionId));
}

/** True once a session has already had its forced capture pass. */
export function hasCaptureMarker(sessionId) {
  return existsSync(captureMarkerPathFor(sessionId));
}

/**
 * How many times a session may RE-arm after a forced pass the user rejected.
 *
 * One. The net exists so a learning is never lost to nobody asking; it does not
 * exist to ask twice after somebody said no. A single retry covers the case this
 * was written for (a rejection taken to get a prompt in, not to refuse capture)
 * and cannot become a per-turn nag.
 */
export const CAPTURE_MAX_RETRIES = 1;

/** The latch body, or null when absent / unreadable. */
export function readCaptureMarker(sessionId) {
  return readJsonFile(captureMarkerPathFor(sessionId));
}

/**
 * Latch a session as "capture pass fired" (best-effort), written before the block is emitted
 * so a crash mid-pass cannot cause a re-fire on the next prompt.
 *
 * The latch records attempted, not completed; `retries` and `settled` let the next Stop tell a
 * rejected pass from a landed one. `rearmedAt` is passed back in because this replaces the
 * latch rather than merging. `createdAt` is deliberately not preserved: a fire proves the
 * session is alive, so restarting its TTL is right. `firedAt` is the latch's own word that a
 * pass went out, so an unreadable transcript outcome inside the window settles instead of
 * firing on every Stop.
 */
export function writeCaptureMarker(sessionId, retries = 0, rearmedAt) {
  const now = new Date().toISOString();
  try {
    mkdirSync(CAPTURE_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(
      captureMarkerPathFor(sessionId),
      JSON.stringify({
        sessionId,
        createdAt: now,
        firedAt: now,
        retries,
        ...(typeof rearmedAt === 'string' && rearmedAt !== '' ? { rearmedAt } : {}),
      }),
      { encoding: 'utf8', mode: 0o600 }
    );
  } catch {
    // best-effort: a missed latch only risks one extra forced capture pass.
  }
}

/**
 * Mark a latch decided: the pass landed, produced nothing (a legitimate outcome), or is past
 * re-arming. Every later `Stop` then early-outs on a cheap file read instead of re-scanning
 * the transcript, which matters because `Stop` fires at the end of every turn and transcripts
 * are large.
 */
export function settleCaptureMarker(sessionId) {
  const marker = readCaptureMarker(sessionId) ?? { sessionId };
  try {
    mkdirSync(CAPTURE_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(
      captureMarkerPathFor(sessionId),
      JSON.stringify({ ...marker, settled: true }),
      { encoding: 'utf8', mode: 0o600 }
    );
  } catch {
    // best-effort: an unsettled latch only costs one extra transcript scan.
  }
}

/**
 * Re-open a settled latch because the host threw this session's context away. A no-op when no
 * latch exists. Without it a settled latch never fires again, and long sessions have most to learn.
 *
 * A compaction (or a live change after the pass, `liveChangeAfter`) is the signal, not elapsed
 * time. Re-arming is not firing: every gate still passes, and the substance gate is measured
 * from `rearmedAt`. `retries` resets; `createdAt` is untouched, since `pruneCaptureMarkers`
 * expires markers on it.
 *
 * @param {string} sessionId
 * @param {string} [at] window start as an ISO string; defaults to now (a compaction).
 */
export function rearmCaptureMarker(sessionId, at) {
  if (!hasCaptureMarker(sessionId)) return;
  const marker = readCaptureMarker(sessionId) ?? { sessionId };
  try {
    mkdirSync(CAPTURE_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(
      captureMarkerPathFor(sessionId),
      JSON.stringify({
        ...marker,
        settled: false,
        retries: 0,
        rearmedAt: typeof at === 'string' && at !== '' ? at : new Date().toISOString(),
      }),
      { encoding: 'utf8', mode: 0o600 }
    );
  } catch {
    // best-effort: a latch that fails to re-open is today's behaviour, not a break.
  }
}

/**
 * Remember how far `liveChangeAfter` has read this session's transcript, so the
 * next Stop reads only what came after. Best-effort: a lost note costs one rescan.
 *
 * @param {string} sessionId
 * @param {number} scannedTo byte offset just past the last line read.
 */
export function noteLiveScan(sessionId, scannedTo) {
  const marker = readCaptureMarker(sessionId);
  if (!marker || marker.liveScannedTo === scannedTo) return;
  try {
    writeFileSync(captureMarkerPathFor(sessionId), JSON.stringify({ ...marker, liveScannedTo: scannedTo }), {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    // best-effort
  }
}

/**
 * Match the trigger by a stable prefix rather than the whole of `CAPTURE_TRIGGER`, so a
 * rewording of the sentence does not silently stop the detector matching. The leading "Harbor "
 * is optional so a transcript written by an older hook still reads as a pass.
 */
export const CAPTURE_TRIGGER_SENTINEL = /(?:Harbor )?capture pass: call harbor_record_learning/i;
/** The same sentinel, anchored: the trigger IS the prompt, not quoted inside one. */
const CAPTURE_TRIGGER_PROMPT_RE = /^\s*(?:Harbor )?capture pass: call harbor_record_learning/i;
/** Both spellings Claude Code uses when a human declines a pending tool call. */
export const TOOL_REJECTED_RE =
  /doesn't want to proceed with this tool use|tool use was rejected|Request interrupted/i;

/**
 * The server's own failure line, ANCHORED at the start of the result text.
 * `record-learning.ts` spells every one of its four failure exits this way.
 */
const RECORD_FAILED_RE = /^\s*Failed to record learning/i;

/**
 * Did this `tool_result` come back having written nothing?
 *
 * `is_error` answers it: a backend 500, a bad-argument rejection and an MCP abort would
 * otherwise score `landed`, closing the latch and losing the learning silently. A retry can
 * duplicate a write that did land; accepted, since staging dedupes on the body and
 * `CAPTURE_MAX_RETRIES` bounds it at one extra pass.
 *
 * The two text arms differ on anchoring on purpose: `^` stops a learning whose body quotes the
 * failure phrase from reading as its own failure, and the rejection arm stays unanchored
 * because its wording is Claude Code's.
 */
function captureCallFailed(block) {
  if (block?.is_error === true) return true;
  const text = toolResultText(block?.content);
  return RECORD_FAILED_RE.test(text) || TOOL_REJECTED_RE.test(text);
}

/**
 * Is this prompt our own Stop-hook trigger, handed back to us as a turn?
 *
 * `emitBlock` sends `CAPTURE_TRIGGER` as the Stop block reason; Claude Code writes it into the
 * transcript as a user entry and `UserPromptSubmit` fires on it, so without this check the hook
 * would recall against our own instruction text and log the empty recall as an unanswered ask.
 *
 * It is anchored at the start, because a person who pastes the trigger under a real question
 * has written a question, and uses the same sentinel as `carriesCaptureTrigger`, so there is
 * one prefix to drift. The server suppresses this turn too (`turn-gate.ts isHarborEchoTurn`);
 * this half stops the request being made at all.
 */
export function isCaptureTriggerPrompt(text) {
  return typeof text === 'string' && CAPTURE_TRIGGER_PROMPT_RE.test(text);
}

/**
 * Did this entry carry the forced-capture instruction to the model?
 *
 * Claude writes the block back as a plain-string user turn; Codex hands it back as a `message`
 * record under `payload` with `input_text` blocks, and Cursor as a user record with `text`
 * blocks. If a host's shape is not matched, `capturePassOutcome` reads the pass as `unknown`,
 * which after a compaction keeps a latch open and re-fires the pass on every Stop.
 *
 * A text that opens with a tag is the host or a hook talking, never the trigger: on Codex our
 * own recall block is a `developer` message, and an atom in it may quote this sentence.
 */
function carriesCaptureTrigger(entry) {
  const content = entry?.message?.content;
  if (typeof content === 'string' && CAPTURE_TRIGGER_SENTINEL.test(content)) return true;
  const blocking = entry?.attachment?.blockingError?.blockingError;
  if (typeof blocking === 'string' && CAPTURE_TRIGGER_SENTINEL.test(blocking)) return true;
  // Claude Code ≥ 2.1.163 is sent the pass as Stop `additionalContext`, which it
  // records as a `hook_additional_context` attachment, not as a user turn
  // Anchored: a recall block in the same kind of
  // attachment opens with a tag and may quote the trigger.
  const injected = entry?.attachment?.hookEvent === 'Stop' ? hookAttachmentText(entry) : null;
  if (injected !== null && isCaptureTriggerPrompt(injected)) return true;
  const message = normalizeEntry(entry);
  if (!message || (message.role !== 'user' && message.role !== 'developer')) return false;
  const said = typedText(message.blocks);
  return !said.startsWith('<') && CAPTURE_TRIGGER_SENTINEL.test(said);
}

/**
 * Is this tool block a `record_learning` call, in Claude's or Cursor's spelling?
 *
 * Suffix-matched, because the MCP key is part of the name and differs per host and install:
 * `mcp__harbor__harbor_record_learning` on Claude, `harbor-harbor_record_learning` or
 * `mcp_harbor_harbor_record_learning` on Cursor. Cursor also routes MCP through
 * `CallDynamicTool`, which names the real tool in its input.
 */
function isRecordToolUse(block) {
  if (block?.type !== 'tool_use') return false;
  if ((block.name ?? '').endsWith(RECORD_TOOL_SUFFIX)) return true;
  const toolName = block.name === 'CallDynamicTool' ? block.input?.toolName : undefined;
  return typeof toolName === 'string' && toolName.endsWith(RECORD_TOOL_SUFFIX);
}

/**
 * Did a Codex `mcp_tool_call_end` come back having written nothing?
 *
 * The result is a Rust-style tagged union (see `codexMcpRefText`): `Err` is a
 * refusal or a transport failure, and an `Ok` can still carry the MCP `isError`
 * flag or the server's own failure line. Same three facts `captureCallFailed`
 * reads off Claude's `tool_result`.
 */
function codexCallFailed(result) {
  if (!result || typeof result !== 'object') return true;
  if (result.Err !== undefined) return true;
  const ok = result.Ok;
  if (!ok || typeof ok !== 'object') return true;
  if (ok.isError === true || ok.is_error === true) return true;
  return RECORD_FAILED_RE.test(toolResultText(ok.content));
}

/**
 * A Codex MCP call as code mode logs it, or null.
 *
 * In code mode the model reaches MCP from inside its JS `exec` tool, and the rollout logs the
 * call as an `event_msg` whose payload is `item_completed` with an `McpToolCall` item: tool,
 * arguments, status and result side by side, the result bare rather than wrapped in `Ok`. No
 * `mcp_tool_call_end` is written for it, so reading only that event would miss the record.
 *
 * @param {unknown} payload one rollout record's payload.
 * @returns {{tool: unknown, status: unknown, result: unknown}|null}
 */
export function codexMcpItem(payload) {
  if (!payload || typeof payload !== 'object' || payload.type !== 'item_completed') return null;
  const item = payload.item;
  return item && typeof item === 'object' && item.type === 'McpToolCall' ? item : null;
}

/**
 * Did a code-mode `McpToolCall` come back having written nothing? Anything but
 * `completed` did, and so did a result carrying the MCP error flag or the
 * server's own failure line, or the tagged union an older build might wrap it in.
 */
export function codexItemFailed(item) {
  if (item.status !== 'completed') return true;
  const result = item.result;
  if (!result || typeof result !== 'object') return true;
  if (result.Ok !== undefined || result.Err !== undefined) return codexCallFailed(result);
  if (result.isError === true || result.is_error === true) return true;
  return RECORD_FAILED_RE.test(toolResultText(result.content));
}

/**
 * The `record_learning` traffic in one transcript record (all three hosts), as events:
 *
 * - `{kind: 'call', id}`: Claude asked; the answer arrives later as a `result`.
 * - `{kind: 'result', id, failed}`: the answer to a prior `call`; one with no call is dropped.
 * - `{kind: 'done', failed}`: a call and its outcome in one record (Codex `mcp_tool_call_end`
 *   or an `McpToolCall` item). Cursor never writes a result, so its call counts as done.
 *
 * @param {unknown} entry one parsed transcript record.
 * @returns {Array<{kind: 'call', id: string} | {kind: 'result', id: string, failed: boolean} | {kind: 'done', failed: boolean}>}
 */
export function recordCallEvents(entry) {
  const payload = entry?.payload;
  if (payload && typeof payload === 'object' && payload.type === 'mcp_tool_call_end') {
    const tool = payload.invocation?.tool;
    if (typeof tool !== 'string' || !tool.endsWith(RECORD_TOOL_SUFFIX)) return [];
    return [{ kind: 'done', failed: codexCallFailed(payload.result) }];
  }
  const item = codexMcpItem(payload);
  if (item !== null) {
    if (typeof item.tool !== 'string' || !item.tool.endsWith(RECORD_TOOL_SUFFIX)) return [];
    return [{ kind: 'done', failed: codexItemFailed(item) }];
  }
  const content = entry?.message?.content;
  if (!Array.isArray(content)) return [];
  const events = [];
  for (const block of content) {
    if (isRecordToolUse(block)) {
      events.push(
        typeof block.id === 'string' && block.id !== ''
          ? { kind: 'call', id: block.id }
          : { kind: 'done', failed: false }
      );
      continue;
    }
    if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      events.push({ kind: 'result', id: block.tool_use_id, failed: captureCallFailed(block) });
    }
  }
  return events;
}

/**
 * What became of the forced capture pass, judged from the last trigger on?
 *
 * - `landed`: a `record_learning` call after the trigger came back with a result.
 * - `rejected`: every call after the trigger was declined, failed or never came back.
 * - `none`: the trigger rode out and the model called nothing (a legitimate outcome).
 * - `unknown`: no trigger in the transcript; the caller treats it as settled.
 *
 * @param {string} transcriptPath
 * @param {number} [sinceMs] window start (a re-armed leg, where `unknown` means no pass forced yet); defaults to the whole transcript.
 * @returns {'landed'|'rejected'|'none'|'unknown'}
 */
export function capturePassOutcome(transcriptPath, sinceMs) {
  let verdict = 'unknown';
  const pending = new Set();
  for (const entry of transcriptEntries(transcriptPath)) {
    if (!entryWithinWindow(entry, sinceMs)) continue;
    if (carriesCaptureTrigger(entry)) {
      verdict = 'none'; // the trigger rode out; nothing has answered it yet
      pending.clear();
      continue;
    }
    if (verdict === 'unknown') continue; // still before the first trigger
    for (const event of recordCallEvents(entry)) {
      if (event.kind === 'call') {
        pending.add(event.id);
        continue;
      }
      if (event.kind === 'result') {
        if (!pending.has(event.id)) continue;
        pending.delete(event.id);
      }
      // `landed` is sticky: one write that got through means the pass did its job,
      // whatever happened to a later call in the same turn.
      if (verdict === 'landed') continue;
      verdict = event.failed ? 'rejected' : 'landed';
    }
  }
  // A call still pending when the transcript ends never came back: same loss.
  if (verdict !== 'landed' && pending.size > 0) return 'rejected';
  return verdict;
}

/**
 * Did the agent record something on its own after the leg's last piece of work? Then the forced
 * pass would only ask it to remember what it just wrote, so the Stop hook skips it. `prompts`
 * counts the person's own messages as work too, for a leg the gate passed on conversation alone.
 *
 * @param {string} transcriptPath
 * @param {string} root repo root.
 * @param {string} cwd
 * @param {number} [sinceMs] window start; defaults to the whole transcript.
 * @param {{prompts?: boolean}} [options]
 * @returns {boolean}
 */
export function recordLandedAfterWork(transcriptPath, root, cwd, sinceMs, { prompts = false } = {}) {
  let lastWork = -1;
  let lastLanded = -1;
  const pending = new Set();
  let ordinal = 0;
  for (const entry of transcriptEntries(transcriptPath)) {
    ordinal += 1;
    if (!entryWithinWindow(entry, sinceMs)) continue;
    const edited = entryEditedPaths(entry).some(
      (path) => !IGNORED_PATH_SEGMENTS.some((seg) => path.includes(seg)) && isPathInsideRepo(path, root, cwd)
    );
    if (edited || shellCommands(entry).some((command) => BASH_WRITE.test(command))) lastWork = ordinal;
    else if (liveChanges(entry).length > 0) lastWork = ordinal;
    if (prompts && personPrompt(entry) !== null) lastWork = ordinal;
    for (const event of recordCallEvents(entry)) {
      if (event.kind === 'call') {
        pending.add(event.id);
        continue;
      }
      if (event.kind === 'result') {
        if (!pending.has(event.id)) continue;
        pending.delete(event.id);
      }
      if (!event.failed) lastLanded = ordinal;
    }
  }
  return lastLanded > lastWork;
}

/**
 * What followed a rule line the person said: did a `harbor_record_learning` call land, and what did the agent say last?
 *
 * Anchored on the person's own words, not a clock: the anchor is the last typed turn that
 * contains `quote` (Cursor stamps no time on any record), never a host line such as the Stop
 * block Claude hands back as a user turn. The clock is only the fallback.
 *
 * @param {string} transcriptPath
 * @param {string} quote the line as the prompt hook stored it.
 * @param {number} [atMs] when the prompt hook saw it.
 * @returns {{anchored: boolean, landed: boolean, agentText: string}} `anchored: false` means the line's place is unknown, so `landed` means nothing.
 */
export function ruleFollowUpScan(transcriptPath, quote, atMs) {
  const needle = String(quote ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  let anchor = -1;
  let firstAfterAt = -1;
  let lastLanded = -1;
  let lastText = '';
  let lastTextAt = -1;
  const pending = new Set();
  let ordinal = 0;
  for (const entry of transcriptEntries(transcriptPath)) {
    ordinal += 1;
    if (firstAfterAt === -1 && Number.isFinite(atMs) && entryWithinWindow(entry, atMs)) firstAfterAt = ordinal;
    for (const event of recordCallEvents(entry)) {
      if (event.kind === 'call') {
        pending.add(event.id);
        continue;
      }
      if (event.kind === 'result') {
        if (!pending.has(event.id)) continue;
        pending.delete(event.id);
      }
      if (!event.failed) lastLanded = ordinal;
    }
    const message = normalizeEntry(entry);
    if (!message) continue;
    if (message.role === 'assistant') {
      const text = message.blocks
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
        .trim();
      if (text !== '') {
        lastText = text;
        lastTextAt = ordinal;
      }
      continue;
    }
    if (message.role !== 'user' || needle === '') continue;
    if (entry?.isMeta === true || entry?.isSidechain === true || entry?.isCompactSummary === true) continue;
    if (message.blocks.some((b) => b?.type === 'tool_result')) continue;
    const said = typedText(message.blocks);
    if (isHostLine(said)) continue;
    if (said.toLowerCase().includes(needle)) anchor = ordinal;
  }
  const start = anchor !== -1 ? anchor : firstAfterAt;
  if (start === -1) return { anchored: false, landed: false, agentText: lastText };
  return { anchored: true, landed: lastLanded > start, agentText: lastTextAt > start ? lastText : '' };
}

/** What may close a question after its mark: markdown, quotes, brackets, emoji. */
const QUESTION_TAIL_RE = /[\s*_`'"’”)\]\p{Extended_Pictographic}\uFE0F\u200D]+$/u;

/**
 * Does the agent's last message end by asking the person something? Read off the
 * last character that is not markdown, a quote, a bracket or an emoji: `?`, or its
 * full-width or Arabic form.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function endsOnQuestion(text) {
  if (typeof text !== 'string') return false;
  return /[?？؟]$/.test(text.replace(QUESTION_TAIL_RE, ''));
}

/** How many closing sentences `waitsOnPerson` reads: the ask plus a status line or two after it. */
const CLOSING_SENTENCES = 3;

/** A closing sentence that asks the person for a go, a decision or an answer, with or without a `?`. */
const ASKS_PERSON_RE = new RegExp(
  [
    String.raw`\bplease (?:approve|confirm|review|choose|pick|decide|tell me|let me know)\b`,
    String.raw`\b(?:waiting|wait|awaiting) (?:for |on )?your\b`,
    String.raw`\b(?:need|needs|require|requires) your (?:approval|go|ok|okay|sign-?off|decision|call|confirmation|input|answer)\b`,
    String.raw`\byour (?:approval|go-ahead|sign-?off|confirmation) (?:before|to)\b`,
    String.raw`\blet me know (?:which|whether|how|what|if you (?:want|would|'d))\b`,
    String.raw`\b(?:do you want|would you like|want me to)\b`,
    String.raw`(?:מחכה|ממתין|ממתינה) ל(?:אישור|תשובה|החלטה)`,
  ].join('|'),
  'iu'
);

/** A `?` sentence aimed at the person ("Should I…?", "Do you…?"), not a rhetorical "Why? A stale build." */
const ADDRESSED_RE = /\b(?:you|your|I|me|we)\b|את[הם]?\b|שלך/iu;

/**
 * Does the agent's last message leave it waiting on the person? `endsOnQuestion`, or one of the
 * last few sentences asks for a go, a decision or an answer.
 *
 * The last character alone misses "Please approve this plan before implementation. No code
 * was changed.": the ask has no `?` and a status line follows. A false yes only delays the pass
 * to the next Stop that is a real end (no latch is written); a false no buries the person's
 * question.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function waitsOnPerson(text) {
  if (typeof text !== 'string') return false;
  if (endsOnQuestion(text)) return true;
  const closing = text
    .split(/(?<=[.!?？؟。])\s+|\n+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== '')
    .slice(-CLOSING_SENTENCES);
  return closing.some((sentence) => {
    // A quoted question is one to put to another reader ("ask him: "What did you build?""),
    // and a `?` inside a word is a URL's query string, not a question.
    const own = sentence.replace(/"[^"]*"|“[^”]*”|`[^`]*`/gu, '');
    return ASKS_PERSON_RE.test(own) || (endsOnQuestion(own) && ADDRESSED_RE.test(own));
  });
}

/**
 * The agent's last words in this transcript, or `''`. For a host whose `Stop`
 * payload carries no `last_assistant_message` (Cursor).
 *
 * @param {string} transcriptPath
 * @returns {string}
 */
export function lastAgentText(transcriptPath) {
  return ruleFollowUpScan(transcriptPath, '').agentText;
}

/**
 * Best-effort GC of capture latches older than MARKER_TTL_MS. Keeps CAPTURE_DIR bounded without
 * a separate job. Never throws.
 *
 * Called on every eligible `Stop`, not only when a pass fires: a machine whose sessions all
 * settle would otherwise prune nothing, ever.
 */
export function pruneCaptureMarkers() {
  let names = [];
  try {
    names = readdirSync(CAPTURE_DIR);
  } catch {
    return; // dir doesn't exist yet
  }
  const now = Date.now();
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const marker = readJsonFile(join(CAPTURE_DIR, name));
    const created = Date.parse(marker?.createdAt ?? '');
    if (Number.isFinite(created) && now - created > MARKER_TTL_MS) {
      try {
        rmSync(join(CAPTURE_DIR, name), { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}
