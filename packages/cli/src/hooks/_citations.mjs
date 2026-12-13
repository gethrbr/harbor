// Citations: the `harbor-applied: #n` lines an agent writes, which block each
// number belongs to, and the verdicts beside them.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { codexItemFailed, codexMcpItem } from './_capture-pass.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// Citations: the bare-CLI return leg. A bare `claude` has no `harbor_*` tool to hang
// `applied: [3, 7]` on, so the injected block asks it to write a line instead and we scrape
// it back at SessionEnd. The distinctive `harbor-applied:` prefix is load-bearing: a naked
// `#7` collides with issue and PR numbers all over a transcript. Scraping is the fallback.

/**
 * The product names the sentinel accepts.
 *
 * One list feeds two regexes, so the ask and the scrape cannot drift apart on spelling (a
 * mismatch would file `citedOrdinals: []` as a real zero). A new name goes here once, and
 * `stripQuotedMarkers` keeps a quoted marker from being scraped as a citation.
 */
export const SENTINEL_NAMES = ['harbor'];
const SENTINEL_WORD = `(?:${SENTINEL_NAMES.join('|')})`;
const SENTINEL_PREFIX = `${SENTINEL_WORD}-applied:`;

const APPLIED_LINE = new RegExp(`${SENTINEL_PREFIX}\\s*([#\\d\\s,]+)`, 'gi');
export const MAX_APPLIED_ORDINALS = 100;

// An assistant quoting the marker is not an assistant citing it, and the `role === 'assistant'`
// gate below cannot tell them apart. So only a backtick span that contains the marker is
// blanked, never every code span: quoting the protocol puts the marker itself in code, and
// prose that merely mentions the loop is untouched. Unbalanced backticks fall through and
// still scrape, the safe direction: a missed strip costs one false ordinal, while a greedy
// rule would eat a real sign-off that followed a stray tick.
const MARKER_MENTION = new RegExp(`${SENTINEL_WORD}-(?:applied|noise|wrong):`, 'i');
const CODE_SPAN = /```[\s\S]*?```|``[\s\S]*?``|`[^`\n]*`/g;

/** Blank the code spans that quote the marker; leave every other span intact. */
function stripQuotedMarkers(text) {
  if (!text.includes('`')) return text;
  return text.replace(CODE_SPAN, (span) =>
    MARKER_MENTION.test(span) ? ' ' : span
  );
}

/** The ordinals an assistant message cites on its sign-off line, in order. */
export function citedOrdinalsIn(text) {
  if (typeof text !== 'string' || text === '') return [];
  const cited = [];
  for (const match of stripQuotedMarkers(text).matchAll(APPLIED_LINE)) {
    cited.push(...ordinalsIn(match[1]));
  }
  return cited;
}

/** The positive integers in a run like ` #3 #7, 9`. */
function ordinalsIn(run) {
  const out = [];
  for (const token of run.split(/[\s,#]+/)) {
    const n = Number.parseInt(token, 10);
    if (Number.isInteger(n) && n > 0) out.push(n);
  }
  return out;
}

// The same line's other two answers: `harbor-applied: #3 #7 · noise: #1 · wrong: #5 (why)`.
// The server asks for `harbor-applied: #3 #7` alone, and only when a fact was used, but
// `noise` (did not help, or the agent already had it) and `wrong` (out of date, with the
// agent's one line) are still read, as are `harbor-noise:` and `harbor-wrong:` on lines of
// their own. A bare `noise:` counts only on a line that carries the applied marker; elsewhere
// it is ordinary prose, and the sentinel word is what made scraping safe.
const VERDICT_PART = new RegExp(`(?<![\\w-])(?:(${SENTINEL_WORD})-)?(applied|noise|wrong):`, 'gi');
const APPLIED_MARKER = new RegExp(SENTINEL_PREFIX, 'i');
const LEADING_ORDINALS = /^[\s#\d,]*/;
/** A reason may open with a number ("#5 2026 logo"), so past the first one each needs its `#`. */
const WRONG_ORDINALS = /^\s*#?\d+(?:[\s,]*#\d+)*/;
const MAX_WRONG_REASON_CHARS = 160;

/** `(logo changed) ·` → `logo changed`: the separators and the ask's brackets go. */
function tidyReason(text) {
  const bare = text.replace(/[\s·|;,-]+$/u, '').trim();
  const unwrapped = /^\((.*)\)$/s.exec(bare)?.[1] ?? bare;
  return unwrapped.trim().slice(0, MAX_WRONG_REASON_CHARS);
}

/**
 * `#5 (logo changed); #8 (moved)` → one flag per number. Each `;` piece is a
 * leading run of numbers and the reason that follows; several numbers before
 * one reason share it.
 */
function wrongFlagsIn(body) {
  const flags = [];
  for (const piece of body.split(';')) {
    const run = WRONG_ORDINALS.exec(piece)?.[0];
    if (run === undefined) continue;
    const reason = tidyReason(piece.slice(run.length));
    for (const ordinal of ordinalsIn(run)) flags.push({ ordinal, reason });
  }
  return flags;
}

/** The `noise:` numbers and `wrong:` flags an assistant message gives, in order. */
export function verdictsIn(text) {
  const noise = [];
  const wrong = [];
  if (typeof text !== 'string' || text === '') return { noise, wrong };
  for (const line of stripQuotedMarkers(text).split('\n')) {
    const parts = [...line.matchAll(VERDICT_PART)];
    if (parts.length === 0) continue;
    const onAppliedLine = APPLIED_MARKER.test(line);
    parts.forEach((part, i) => {
      const [whole, sentinel, word] = part;
      const kind = word.toLowerCase();
      if (kind === 'applied' || (!sentinel && !onAppliedLine)) return;
      const end = i + 1 < parts.length ? parts[i + 1].index : line.length;
      const body = line.slice(part.index + whole.length, end);
      if (kind === 'noise') noise.push(...ordinalsIn(LEADING_ORDINALS.exec(body)[0]));
      else wrong.push(...wrongFlagsIn(body));
    });
  }
  return { noise, wrong };
}

// ─────────────────────────────────────────────────────────────────────────────
// The session-key bridge, riding the same transcript read. Recall is logged under Claude
// Code's `session_id`, but `record_learning` arrives over MCP keyed by the transport's
// `Mcp-Session-Id` / `jti`. The pair is on disk: `record_learning` answers with a sticky
// `lrn_xxxx` ref and Claude Code writes every tool result into the transcript, whose filename
// is the session id. So the bridge is a scrape and does not depend on the model writing anything.

/**
 * `lrn_` refs are minted server-side; the shape is the whole validation. A kept preference's
 * reply carries `pref_<id>` instead (it is no capture), read back the same way so the chat of
 * the session that saved it can show it.
 */
export const LEARNING_REF = /\b((?:lrn|pref)_[A-Za-z0-9]{1,32})\b/g;
export const RECORD_TOOL_SUFFIX = 'record_learning';
export const MAX_LEARNING_REFS = 100;

// ─────────────────────────────────────────────────────────────────────────────
// Which block a cited number belongs to. A session is served by the hook's block on every
// prompt and by `harbor_get_knowledge` blocks, each numbered from `[#1]`, but the agent writes
// one `harbor-applied:` line. A number is attributed to the latest block before that message
// that rendered it; tool blocks print `harbor-served: <key>` and travel under `mcpServed`.
// Only results of a `*harbor_get_knowledge` call (suffix-matched, as the MCP key varies) count.
export const GET_KNOWLEDGE_TOOL_SUFFIX = 'harbor_get_knowledge';
/** Same word list as the ask, so a rename cannot leave this reading an old one. */
export const SERVED_LINE = new RegExp(`${SENTINEL_WORD}-served:\\s*([A-Za-z0-9_.#-]{1,128})`, 'i');
const RENDERED_ORDINAL = /\[#(\d{1,3})\]/g;
export const KG_FENCE = '<knowledge_graph>';
export const MAX_MCP_SERVED_KEYS = 8;

/** The `[#n]` numbers a served block rendered. Exported for `_subagent.mjs`. */
export function renderedOrdinals(text) {
  const out = new Set();
  for (const match of text.matchAll(RENDERED_ORDINAL)) {
    const n = Number.parseInt(match[1], 10);
    if (Number.isInteger(n) && n > 0) out.add(n);
  }
  return out;
}

/**
 * The text of a hook's injected block, when `entry` is Claude Code's record of
 * one: `type: 'attachment'`, `attachment.type: 'hook_additional_context'`, the
 * text in `attachment.content` as an array of strings. Null for any other
 * record. Claude-only: Cursor and Codex write no such record, and on those
 * hosts every cited number stays with the hook session, as before.
 */
export function hookAttachmentText(entry) {
  const attachment = entry?.attachment;
  if (!attachment || typeof attachment !== 'object') return null;
  if (attachment.type !== 'hook_additional_context') return null;
  const content = attachment.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  return content.filter((c) => typeof c === 'string').join('\n');
}

/**
 * Give each cited number to the latest block before its message that rendered
 * it. Tool-served numbers are grouped by the served key; everything else,
 * including a number no block rendered, stays with the hook session.
 * `numbersOf` picks which of a cite's lists to attribute (the applied numbers by default, or its
 * noise or wrong ones).
 */
export function attributeCitations(events, numbersOf = (cite) => cite.ordinals) {
  const blocks = [];
  const hookOrdinals = new Set();
  const byKey = new Map();
  for (const event of events) {
    if (event.kind !== 'cite') {
      blocks.push(event);
      continue;
    }
    for (const n of numbersOf(event)) {
      let owner = null;
      for (let i = blocks.length - 1; i >= 0; i--) {
        if (blocks[i].ordinals.has(n)) {
          owner = blocks[i];
          break;
        }
      }
      if (owner?.kind !== 'mcp') {
        hookOrdinals.add(n);
        continue;
      }
      const set = byKey.get(owner.key) ?? new Set();
      set.add(n);
      byKey.set(owner.key, set);
    }
  }
  return { hookOrdinals, byKey };
}

/** Flatten a message's `content` to blocks; a bare string is one text block. */
function contentBlocks(content) {
  if (Array.isArray(content)) return content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return [];
}

/** A `tool_result`'s body is either a string or its own block array. */
export function toolResultText(body) {
  if (typeof body === 'string') return body;
  if (!Array.isArray(body)) return '';
  return body.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// The third transcript reader's host shapes. `session-report.mjs` also runs on Cursor's
// `sessionEnd` and Codex's `Stop`, so this reader parses their shapes too. Left unhandled,
// the files read fine and match nothing, and every session would report `citedOrdinals: []`,
// a fabricated zero against a session we understood nothing about (`absent ≠ []`). Same
// lesson as `entry?.payload ?? entry` in `sessionEditedRepoFiles` and `codexPatchedPaths`.

/**
 * Assistant prose, by block type. Codex names it `output_text`; the other two
 * hosts say `text`. `input_text` is deliberately absent - that is Codex's name
 * for what the USER and the harness put IN, and the ordinals leg exists to
 * record what the MODEL named.
 */
export const TEXT_BLOCK_TYPES = new Set(['text', 'output_text']);

/**
 * One transcript record as `{role, blocks}` in Claude's vocabulary, or `null` if not a message.
 *
 * Role and blocks live at: Claude `message.role` and `message.content`; Cursor `entry.role` and
 * `message.content` (hoisted role); Codex `payload.role` and `payload.content`. `role` is read
 * with `??`, not `||`, so an empty `message.role` does not fall through to `entry.role` and
 * invent an answer.
 */
export function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;

  // Codex - no `entry.message` anywhere; every record is `{type, payload}`.
  const payload = entry.payload;
  if (payload && typeof payload === 'object') {
    if (payload.type === 'message') {
      return { role: payload.role, blocks: contentBlocks(payload.content) };
    }
        // `agent_message` carries the same final answer as the `message` record above, an exact
        // mirror. Both are read because they are two independent chances at the one text that
        // matters, and the ordinals are a Set: a duplicate costs nothing, a missed sign-off costs
        // the datapoint. `task_complete.last_agent_message` is a third copy and is not read.
    if (payload.type === 'agent_message' && typeof payload.message === 'string') {
      return { role: 'assistant', blocks: [{ type: 'text', text: payload.message }] };
    }
    return null; // token_count, task_started, world_state, … - not a message.
  }

  const message = entry.message;
  if (!message || typeof message !== 'object') return null;
  const role = typeof message.role === 'string' ? message.role : entry.role;
  return { role, blocks: contentBlocks(message.content) };
}

/**
 * A Codex MCP call's result text, when the call was a `record_learning`.
 *
 * One record carries the tool and its answer side by side (`mcp_tool_call_end`, or code mode's
 * `McpToolCall` item, `codexMcpItem`), so no `tool_use_id` pairing is needed. Only this record
 * type is read, never `custom_tool_call_output`: the same `lrn_` ref also appears in a script's
 * stdout, with no tool name to say where it came from. Only the `Ok` arm is read; a rejected
 * call recorded nothing.
 *
 * Three return values: `null` is "not an MCP record, no opinion"; `''` is "an MCP record with
 * no ref for us"; collapsing them would make a session of only MCP calls read as an unknown host.
 */
export function codexMcpRefText(entry) {
  const payload = entry?.payload;
  const item = codexMcpItem(payload);
  if (item !== null) {
    if (typeof item.tool !== 'string' || !item.tool.endsWith(RECORD_TOOL_SUFFIX)) return '';
    return codexItemFailed(item) ? '' : toolResultText(item.result?.Ok?.content ?? item.result?.content);
  }
  if (!payload || payload.type !== 'mcp_tool_call_end') return null;
  const tool = payload.invocation?.tool;
  if (typeof tool !== 'string' || !tool.endsWith(RECORD_TOOL_SUFFIX)) return '';
  const ok = payload.result?.Ok;
  return ok ? toolResultText(ok.content) : '';
}
