// The receipt: what a developer sees of Harbor during a turn. The rules their agent says
// it used, under its answer, and each learning it saves, under the save.
//
// Used, never served: recall can serve junk, and a person shown it judges Harbor by it. The
// list comes at the end of the turn and names only the rules the answer's `harbor-applied:`
// line cites. The prompt and tool hooks keep each rule's title beside the session's marker
// as they send it (`rememberServed`), so the end of the turn makes no request.
//
// On unless switched off: `harbor off --receipt` writes the `false`. The agent's own
// `harbor-applied:` line is in the answer either way.
//
// Runs in the user's Node: built-ins, `./_shared.mjs` and `./_printable.mjs` only.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { printable } from './_printable.mjs';
import { citedOrdinalsIn, CLI_SESSIONS_DIR, markerPathFor, said } from './_shared.mjs';

/**
 * How many used rules the list names before it stops and counts. An answer
 * rarely cites more than three; the cap is for the one that cites a dozen.
 */
const MAX_LISTED = 5;

/**
 * Title width in the terminal. The server already flattens and caps at 80
 * (`injectedAtomTitle`); this is the narrower budget an indented terminal line
 * can hold on a normal window without wrapping into the next rule's row.
 */
const TITLE_WIDTH = 72;

/** How much of a saved learning the chip shows: two terminal rows at most. */
const SAVED_WIDTH = 140;

/** Titles kept per session. Ordinals only grow, so the newest are the ones cited. */
const MAX_REMEMBERED = 200;

/** The noun for each kind, in the chip and under each used rule. */
const KIND_NOUN = {
  CONVENTION: 'rule',
  GOTCHA: 'gotcha',
  PATTERN: 'pattern',
  PREFERENCE: 'preference',
};

/**
 * The look: a coral chip for Harbor, the `#n` in bold coral, the source dimmed on its own
 * row. Lines are short and nothing sits at the end of one, because Claude Code wraps a long
 * line after its own `Stop says:` label. No box, since the hook does not know the
 * terminal's width.
 */
const ESC = '\u001b[';
const CORAL = `${ESC}38;2;232;121;96m`;
const CHIP = `${ESC}48;2;232;121;96m${ESC}38;2;20;20;20m`;
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;
const RESET = `${ESC}0m`;

/** `NO_COLOR` keeps every line plain (no-color.org), as `_upgrade.mjs` does. */
function plain() {
  return typeof process.env.NO_COLOR === 'string' && process.env.NO_COLOR !== '';
}

/**
 * Which agents can show a user-facing message at all. Cursor's recall hook runs on
 * `sessionStart`, whose runner ignores `user_message` (it reads it on `preToolUse`,
 * `postToolUse`, `subagentStart` and `preCompact`), so Cursor gets none. Claude Code and
 * Codex show a top-level `systemMessage`, and send nothing that names them, so
 * `hookAgent()` answers `'cursor' | null`. Copilot's hooks document no person channel on
 * any event, so nothing is sent: a field nobody reads is one strict validator away from
 * costing the context beside it. OpenCode's plugin API has no line to the person from a
 * hook either: its plugin drops `systemMessage`, so nothing is sent. Antigravity CLI documents
 * a person-only step (`metadata.user_markdown`) that no run has proven yet, and its strict
 * parser would void the recall beside a key it refuses, so nothing is sent there either.
 */
export function receiptCapable(agent) {
  return agent !== 'cursor' && agent !== 'copilot' && agent !== 'opencode' && agent !== 'antigravity';
}

/**
 * Titles and sources come off the wire, and a connector rule quotes Slack or a PR, so all
 * of it goes through {@link printable} (`_printable.mjs`) and is then hard-capped with an
 * ellipsis.
 */
function fit(raw, width) {
  const flat = printable(raw);
  if (flat === '') return '';
  return flat.length > width ? `${flat.slice(0, width - 1)}…` : flat;
}

/**
 * The second row under a rule: what kind of thing it is and where it came from.
 *
 * Returns `''` rather than a placeholder when we have neither. A rule with no
 * kind and no provenance is one we know nothing extra about, and printing an
 * empty `·` under it would look like a rendering fault.
 */
function detailRow(entry) {
  const raw = typeof entry.kind === 'string' ? printable(entry.kind) : '';
  const kind = KIND_NOUN[raw] ?? raw.toLowerCase();
  const source = typeof entry.source === 'string' ? printable(entry.source) : '';
  return [kind, source].filter(Boolean).join(' · ');
}

/** `<sid>.json` → `<sid>.served`, beside the marker; GC'd with it (`_shared.mjs`). */
function servedPath(sessionId) {
  return markerPathFor(sessionId).replace(/\.json$/, '.served');
}

function readServed(sessionId) {
  try {
    const kept = JSON.parse(readFileSync(servedPath(sessionId), 'utf8'));
    return kept !== null && typeof kept === 'object' && !Array.isArray(kept) ? kept : {};
  } catch {
    return {};
  }
}

/**
 * Keep the title of every numbered rule this hook sent, for the end of the turn.
 *
 * Tolerant of every shape. `entries` is the bundle's `receipt`
 * (`[{ n, title, kind, source }]`), off the wire from a server that may be older or
 * newer than this hook. A row with no usable title or no handle is skipped: `0` is
 * `CITATION_ORDINAL_UNNUMBERED`, a rule the agent was given no `#n` for and so can
 * never cite. Best-effort: a failed write costs the list, never the prompt.
 */
export function rememberServed(sessionId, entries) {
  if (typeof sessionId !== 'string' || sessionId === '' || !Array.isArray(entries)) return;
  const rows = entries.filter(
    (e) => e !== null && typeof e === 'object' && Number.isInteger(e.n) && e.n > 0 && fit(e.title, TITLE_WIDTH) !== ''
  );
  if (rows.length === 0) return;
  try {
    const kept = readServed(sessionId);
    for (const row of rows) kept[row.n] = { title: fit(row.title, TITLE_WIDTH), detail: detailRow(row) };
    // Integer keys iterate in ascending order, so the slice keeps the newest.
    const bounded = Object.fromEntries(Object.entries(kept).slice(-MAX_REMEMBERED));
    mkdirSync(CLI_SESSIONS_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(servedPath(sessionId), JSON.stringify(bounded), { encoding: 'utf8', mode: 0o600 });
  } catch {
    /* best-effort */
  }
}

/**
 * Render the used rules, or `null` when there is nothing to say.
 *
 * `null` on an empty set is the whole contract. No "0 rules": a turn that
 * used nothing says nothing, on a channel whose only asset is that it is believed.
 *
 * @param rows `[{ n, title, detail }]`, in the order the answer cited them.
 */
export function renderUsedRules(rows) {
  if (!Array.isArray(rows)) return null;
  // Cleaned again on the way out: the rows come back off a file on disk.
  const usable = rows
    .filter((r) => r !== null && typeof r === 'object' && Number.isInteger(r.n) && typeof r.title === 'string')
    .map((r) => ({ n: r.n, title: fit(r.title, TITLE_WIDTH), detail: typeof r.detail === 'string' ? printable(r.detail) : '' }))
    .filter((r) => r.title !== '');
  if (usable.length === 0) return null;
  const bare = plain();
  const noun = usable.length === 1 ? said('rule') : said('rules');
  const lines = [
    bare
      ? `⚓ Harbor: your agent used ${usable.length} ${noun}`
      : `${CHIP} ⚓ Harbor ${RESET} your agent used ${usable.length} ${noun}`,
  ];
  for (const row of usable.slice(0, MAX_LISTED)) {
    // The `#n` is the point. It is the number on the answer's own
    // `harbor-applied:` line, printed just above, and this row is what it means.
    const handle = bare ? `#${row.n}` : `${BOLD}${CORAL}#${row.n}${RESET}`;
    lines.push(`   ${handle} ${row.title}`);
    if (row.detail !== '') lines.push(bare ? `      ${row.detail}` : `      ${DIM}${row.detail}${RESET}`);
  }
  const hidden = usable.length - MAX_LISTED;
  if (hidden > 0) lines.push(`   + ${hidden} more`);
  return lines.join('\n');
}

/**
 * The end of a turn: the rules its final message cites, by the titles this
 * session was sent, or `null`.
 *
 * Only what this session was sent by its own hooks. A number the agent
 * read in a `harbor_get_knowledge` result has no title here and is left out
 * rather than guessed at: that tool counts on its own, so its `#1` can be another
 * rule than the hooks' `#1`.
 */
export function usedRulesNotice(sessionId, finalMessage) {
  const cited = [...new Set(citedOrdinalsIn(finalMessage))];
  if (cited.length === 0) return null;
  const served = readServed(sessionId);
  return renderUsedRules(
    cited
      .filter((n) => served[n] && typeof served[n].title === 'string')
      .map((n) => ({ n, title: served[n].title, detail: served[n].detail }))
  );
}

/** Every string in a tool result, whatever shape the host wraps it in. */
function textOf(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) textOf(item, out);
  else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) textOf(item, out);
  return out;
}

/**
 * What the save did, read off `harbor_record_learning`'s own reply
 * (`mcp-server/src/tools/record-learning.ts`), or `null` for nothing to show:
 * a duplicate, a dismissed learning, or an error.
 */
function saveOutcome(reply) {
  if (reply.includes("Kept as the user's private preference")) {
    return { head: 'saved your preference', tail: 'Only your own sessions get it.' };
  }
  const recorded = reply.match(/Recorded as #\S+ \(([A-Z_]+)\)/);
  if (recorded === null) return null;
  // A fact's noun is the edition's word (`said`); the other kinds read the same everywhere.
  const noun = recorded[1] === 'FACT' ? said('fact') : (KIND_NOUN[recorded[1]] ?? 'learning');
  if (reply.includes('NOT live')) {
    return { head: `held a ${noun} for review`, tail: 'It contradicts a live rule, so both wait for a decision in Review.' };
  }
  if (reply.includes('staged for review')) {
    return { head: `held a ${noun} for review`, tail: said('It reaches your agents once you approve it in Review.') };
  }
  if (reply.includes('REPLACED')) {
    return { head: `saved a ${noun}`, tail: said('It replaced an older rule. Your agents get it from their next session.') };
  }
  if (reply.includes('live now')) {
    return { head: `saved a ${noun}`, tail: said('Your agents get it from their next session.') };
  }
  return null;
}

/**
 * The chip under a `harbor_record_learning` call, or `null`.
 *
 * Read off the call itself, so it costs no request. The learning is the
 * call's `content`; what happened to it is the tool's reply, which the host hands
 * `PostToolUse` as `tool_response`.
 */
export function renderSaveChip(toolInput, toolResponse) {
  const outcome = saveOutcome(textOf(toolResponse).join('\n'));
  if (outcome === null) return null;
  const text = fit(toolInput?.content, SAVED_WIDTH);
  if (text === '') return null;
  if (plain()) return [`⚓ Harbor ${outcome.head}`, `   ${text}`, `   ${outcome.tail}`].join('\n');
  return [`${CHIP} ⚓ Harbor ${outcome.head} ${RESET}`, `   ${text}`, `   ${DIM}${outcome.tail}${RESET}`].join('\n');
}
