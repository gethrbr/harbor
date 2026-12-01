// Recall for subagents: the parent session's own delivered context, handed to a
// subagent when it starts.
//
// Subagents start in a fresh context and never see the `<prior_knowledge>` block
// the parent was given. `SubagentStart` carries the parent's `session_id` plus an
// `agent_id`, and its `additionalContext` reaches the subagent (Cursor takes none).
// A subagent gets what its parent was given, read off disk: `session-context.mjs`
// keeps the last full block and a few deltas beside the session's marker, and this
// module composes them within a budget. No request is made; the subagent waits.
// Each serve rides the next session report (`_citation-report.mjs`).
// Runs in the user's Node: built-ins and `./_shared.mjs` only.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { CLI_SESSIONS_DIR, hostIsCopilot, markerPathFor, priorKnowledge, renderedOrdinals, said } from './_shared.mjs';

/**
 * How much context a subagent is handed, in characters.
 *
 * Well under both hosts' limits: Codex spills `additionalContext` past 2,500
 * tokens to a file, and Claude Code previews hook output past 10,000 characters.
 * A block cut by the host is one the subagent may never open.
 */
export const SUBAGENT_CHAR_BUDGET = 6000;

/** Deltas kept beside the last full block. Each is at most `DELTA_CHAR_BUDGET`. */
const KEPT_DELTAS = 3;

const LEAD = 'Context the session that started you was given:';
const KG_CLOSE = '</knowledge_graph>';

/** `<sid>.json` → `<sid>.bundle` and `<sid>.subagents.jsonl`, beside the marker. */
function sidecarPath(sessionId, suffix) {
  return markerPathFor(sessionId).replace(/\.json$/, suffix);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Keep a block the parent was just given, for its subagents.
 *
 * `kind` is `'full'` for turn 1 and a post-compaction re-delivery, which carry
 * the always-on rules and replace what was kept, or `'delta'` for a topic
 * shift, which is appended and the oldest dropped past `KEPT_DELTAS`.
 * Best-effort: a failed write costs a subagent its context, never the prompt.
 */
export function rememberDelivery(sessionId, block, kind) {
  if (typeof sessionId !== 'string' || sessionId === '') return;
  if (typeof block !== 'string' || block === '') return;
  try {
    const path = sidecarPath(sessionId, '.bundle');
    const kept = readJson(path);
    const deltas = Array.isArray(kept?.deltas)
      ? kept.deltas.filter((d) => typeof d === 'string')
      : [];
    const next =
      kind === 'full'
        ? { full: block, deltas: [] }
        : {
            full: typeof kept?.full === 'string' ? kept.full : null,
            deltas: [...deltas, block].slice(-KEPT_DELTAS),
          };
    mkdirSync(CLI_SESSIONS_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 });
  } catch {
    /* best-effort */
  }
}

/**
 * Cut a block to `budget` at a line boundary, re-closing the fence it opened.
 * `null` when not even one line fits.
 */
function fitBlock(block, budget) {
  if (block.length <= budget) return block;
  const room = budget - KG_CLOSE.length - 1;
  if (room <= 0) return null;
  const cut = block.lastIndexOf('\n', room);
  if (cut <= 0) return null;
  return `${block.slice(0, cut)}\n${KG_CLOSE}`;
}

/**
 * The block a subagent of `sessionId` is handed, or `null` when its parent was
 * given nothing.
 *
 * Order: the full block first, because it carries the always-on rules, then the
 * deltas newest first, each only if it fits whole. Returns the rendered
 * `[#n]` numbers too, so the serve can be reported against the ordinals the
 * server issued.
 */
export function subagentContext(sessionId, budget = SUBAGENT_CHAR_BUDGET) {
  const kept = readJson(sidecarPath(sessionId, '.bundle'));
  if (kept === null) return null;
  const lead = said(LEAD);
  const room = budget - lead.length - '<prior_knowledge>\n\n\n</prior_knowledge>'.length;
  const parts = [];
  let used = 0;
  if (typeof kept.full === 'string' && kept.full !== '') {
    const fitted = fitBlock(kept.full, room);
    if (fitted !== null) {
      parts.push(fitted);
      used += fitted.length + 1;
    }
  }
  const deltas = Array.isArray(kept.deltas) ? kept.deltas : [];
  for (const delta of [...deltas].reverse()) {
    if (typeof delta !== 'string' || delta === '') continue;
    if (used + delta.length + 1 > room) continue;
    parts.push(delta);
    used += delta.length + 1;
  }
  if (parts.length === 0) return null;
  const text = priorKnowledge(lead, parts.join('\n'));
  return {
    text,
    ordinals: [...renderedOrdinals(text)].sort((a, b) => a - b),
    chars: text.length,
  };
}

/** Queue one subagent serve for the next session report. Append-only, so two
 *  subagents started at once cannot overwrite each other. */
export function queueSubagentServe(sessionId, entry) {
  try {
    mkdirSync(CLI_SESSIONS_DIR, { recursive: true, mode: 0o700 });
    appendFileSync(sidecarPath(sessionId, '.subagents.jsonl'), `${JSON.stringify(entry)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    /* best-effort: an unqueued serve is uncounted, never undelivered */
  }
}

/** The serves still waiting to be reported, as the report body carries them. */
export function pendingSubagentServes(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return [];
  let raw;
  try {
    raw = readFileSync(sidecarPath(sessionId, '.subagents.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry?.agentId !== 'string' || entry.agentId === '') continue;
    if (!Array.isArray(entry.ordinals)) continue;
    const ordinals = entry.ordinals.filter((n) => Number.isInteger(n) && n > 0);
    out.push({
      agentId: entry.agentId,
      ordinals,
      ...(Number.isInteger(entry.chars) && entry.chars >= 0 ? { chars: entry.chars } : {}),
    });
  }
  return out;
}

/**
 * Drop the serves a landed report carried, keeping any queued since it was read.
 *
 * Called only on a 200. A report that failed keeps its serves for the next
 * one, which is the same rule the citation report key follows.
 */
export function settleSubagentServes(sessionId, sent) {
  if (!Array.isArray(sent) || sent.length === 0) return;
  const done = new Set(sent.map((e) => e.agentId));
  const path = sidecarPath(sessionId, '.subagents.jsonl');
  try {
    const left = readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => {
        if (line.trim() === '') return false;
        try {
          return !done.has(JSON.parse(line)?.agentId);
        } catch {
          return false;
        }
      });
    writeFileSync(path, left.length > 0 ? `${left.join('\n')}\n` : '', {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    /* nothing queued, or nothing we can rewrite: the next report resends */
  }
}

/**
 * The `SubagentStart` payload: Claude Code's and Codex's nested form, and Copilot's
 * top-level one.
 *
 * Copilot reads `additionalContext` at the top level only (
 * measured on Copilot CLI 1.0.98): one answer carried both, and the subagent quoted the
 * top-level line and never the nested one. So a Copilot subagent handed Claude's shape
 * would start with nothing, the hole this module exists to close. VS Code's agent mode
 * runs the same hook file and documents the nested one, so Copilot gets both: each host
 * reads its own key (measured on the prompt event on both).
 */
export function subagentStartPayload(additionalContext) {
  const nested = { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext } };
  return JSON.stringify(hostIsCopilot() ? { additionalContext, ...nested } : nested);
}
