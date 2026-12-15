// The work in a chat that a compaction drops and a new chat never sees: the agent's own plan
// (its to-do list), the files it changed, and the person's asks, word for word. Read off the
// agent's transcript, never written by a model.
//
// The plan is the agent's last to-do list: Claude Code's `TodoWrite` (`todos: [{ content,
// status, activeForm }]`), Codex's `update_plan` (`plan: [{ step, status }]`, as a function
// call whose `arguments` is a JSON string), Gemini CLI's `write_todos` (`todos: [{ description,
// status }]`), OpenCode's `todowrite` and Cursor's todo tools (`todos: [{ content, status }]`).
// The last list wins: an empty one means the agent cleared it.
//
// Used by the prompt hook after a compaction (`<kept_after_compact>`), by "where you left off"
// (`_left-off.mjs`) and by `harbor thread` (`commands/thread.ts`). Node built-ins only; nothing
// here throws.

import { closeSync, openSync, readSync, statSync } from 'node:fs';

import { printable } from './_printable.mjs';
import { entryEditedPaths } from './_session-work.mjs';
import { redactSecrets, said } from './_shared.mjs';
import { parseTranscriptLine, personPrompt } from './_transcript.mjs';

/** The block's tag. Listed in `AGENT_CONTEXT_TAGS` (backend `lib/kg/agent-context-tags.ts`). */
export const KEPT_TAG = 'kept_after_compact';

/** At most this many plan items, each cut to {@link PLAN_ITEM_CHARS}. */
export const PLAN_ITEMS = 12;
export const PLAN_ITEM_CHARS = 160;
/** The person's last asks the block carries, each cut to {@link ASK_CHARS}. */
export const KEPT_ASKS = 10;
export const ASK_CHARS = 600;
/** Files the block names, at most. */
const KEPT_FILES = 15;
/** The whole block, at most: a line that does not fit is left out, never cut. */
export const KEPT_BLOCK_MAX = 6000;
/** How much of a transcript's end is read: transcripts reach hundreds of MB. */
export const KEPT_TAIL_BYTES = 4 * 1024 * 1024;

/** The to-do tools, as each agent names them. */
const PLAN_TOOLS = new Set(['TodoWrite', 'todowrite', 'todo_write', 'write_todos', 'update_plan', 'updateTodos', 'update_todos']);
/** Cheap first: a line that names none of these holds no plan. */
const PLAN_PROBE = /TodoWrite|todowrite|todo_write|write_todos|update_plan|plan_update|updateTodos|update_todos/;
/** A line that may hold an edit: a tool call, or Codex saying it applied a patch. */
const EDIT_PROBE = /"tool_use"|patch_apply_end|FileChange|\*\*\* Begin Patch|"toolCalls"|"toolRequests"/;
/** A line that may be the person's words. A tool's answer never is. */
const ASK_PROBE = /"user"|queued_command|user\.message/;
/** A Codex `apply_patch` header that names a file. */
const PATCH_FILE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;
const DONE = new Set(['completed', 'complete', 'done']);
const DROPPED = new Set(['cancelled', 'canceled']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The head of a text, cut at a word, with `…` when cut. */
function head(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.–-]+$/u, '')}…`;
}

/** Text that is not Harbor's, one safe line: no control characters, no secret. */
function oneLine(text) {
  return redactSecrets(printable(text));
}

/** Text that is not Harbor's, made unable to open or close a tag inside a block. */
function untagged(text) {
  return text.replace(/<(?=[/!\p{L}])/gu, '‹');
}

/**
 * One to-do tool's input as plan items, or null when it is no list. An empty list is `[]`: the
 * agent cleared its plan. A cancelled item is left out. Past {@link PLAN_ITEMS}, the window
 * keeps the first open item and what comes after it.
 *
 * @param {unknown} input the tool's input, or its arguments as a JSON string (Codex).
 * @returns {Array<{ text: string, done: boolean }> | null}
 */
export function planFromInput(input) {
  let value = input;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const list = Array.isArray(value) ? value : isRecord(value) ? (value.todos ?? value.plan ?? value.items) : null;
  if (!Array.isArray(list)) return null;
  const items = [];
  for (const each of list) {
    if (!isRecord(each)) continue;
    const words = [each.content, each.description, each.step, each.text, each.title].find((t) => typeof t === 'string' && t.trim() !== '');
    if (words === undefined) continue;
    const status = typeof each.status === 'string' ? each.status.toLowerCase() : '';
    if (DROPPED.has(status)) continue;
    const text = head(oneLine(words), PLAN_ITEM_CHARS);
    if (text !== '') items.push({ text, done: DONE.has(status) || each.completed === true });
  }
  if (items.length <= PLAN_ITEMS) return items;
  const firstOpen = items.findIndex((item) => !item.done);
  const start = firstOpen === -1 ? items.length - PLAN_ITEMS : Math.min(Math.max(0, firstOpen - 2), items.length - PLAN_ITEMS);
  return items.slice(start, start + PLAN_ITEMS);
}

/**
 * The plan one parsed transcript record writes, or null when it writes none. `[]` when it
 * clears the plan. Reads Claude Code's shape (Gemini CLI and Copilot arrive in it, see
 * `parseTranscriptLine`) and Codex's, wrapped (`{ payload }`) or bare.
 *
 * @param {unknown} entry
 * @returns {Array<{ text: string, done: boolean }> | null}
 */
export function planFromEntry(entry) {
  if (!isRecord(entry)) return null;
  let found = null;
  const content = isRecord(entry.message) ? entry.message.content : null;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block) || block.type !== 'tool_use' || !PLAN_TOOLS.has(block.name)) continue;
      const items = planFromInput(block.input);
      if (items !== null) found = items;
    }
    return found;
  }
  const payload = isRecord(entry.payload) ? entry.payload : entry;
  if ((payload.type === 'function_call' || payload.type === 'custom_tool_call') && PLAN_TOOLS.has(payload.name)) {
    return planFromInput(payload.arguments ?? payload.input);
  }
  if (payload.type === 'plan_update' && Array.isArray(payload.plan)) return planFromInput(payload.plan);
  return null;
}

/** The plan one raw transcript line writes, or null. Never throws. */
export function planFromLine(line) {
  if (typeof line !== 'string' || !PLAN_PROBE.test(line)) return null;
  try {
    const entry = parseTranscriptLine(line);
    if (isRecord(entry) && entry.isSidechain === true) return null;
    return planFromEntry(entry);
  } catch {
    return null;
  }
}

/** Every string inside a value, however deep: a tool's arguments nest the patch in JSON. */
function stringsIn(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const each of value) stringsIn(each, out);
  else if (isRecord(value)) for (const each of Object.values(value)) stringsIn(each, out);
  return out;
}

/** The files a Codex `apply_patch` call names in its patch, sent as its own tool or through the shell. */
function codexPatchPaths(entry) {
  const payload = isRecord(entry?.payload) ? entry.payload : entry;
  if (!isRecord(payload)) return [];
  if (payload.type !== 'function_call' && payload.type !== 'custom_tool_call' && payload.type !== 'local_shell_call') return [];
  const paths = [];
  for (const raw of stringsIn(payload)) {
    let texts = [raw];
    if (raw.trimStart().startsWith('{')) {
      try {
        texts = stringsIn(JSON.parse(raw));
      } catch {
        // Not JSON after all: read it as it is.
      }
    }
    for (const text of texts) {
      if (!text.includes('*** Begin Patch')) continue;
      for (const match of text.matchAll(PATCH_FILE)) paths.push(match[1].trim());
    }
  }
  return paths;
}

/**
 * A running read of a transcript's lines, oldest first: the last plan, the files changed in
 * the order first touched, and the person's asks (the last {@link KEPT_ASKS}, and how many in
 * all). One JSON parse per line at most, and only for a line that may hold one of them.
 */
export function workTally() {
  let plan = null;
  const files = new Set();
  const asks = [];
  let askCount = 0;
  let lastAsk = null;
  return {
    line(line) {
      if (typeof line !== 'string' || line === '') return;
      const mayPlan = PLAN_PROBE.test(line);
      const mayEdit = EDIT_PROBE.test(line);
      const mayAsk = !line.includes('"tool_result"') && ASK_PROBE.test(line);
      if (!mayPlan && !mayEdit && !mayAsk) return;
      let entry;
      try {
        entry = parseTranscriptLine(line);
      } catch {
        return;
      }
      if (!isRecord(entry)) return;
      const sidechain = entry.isSidechain === true;
      if (mayPlan && !sidechain) {
        const items = planFromEntry(entry);
        if (items !== null) plan = items.length > 0 ? items : null;
      }
      if (mayEdit) {
        for (const path of [...entryEditedPaths(entry), ...codexPatchPaths(entry)]) {
          if (typeof path === 'string' && path.trim() !== '') files.add(path.trim());
        }
      }
      if (mayAsk && !sidechain) {
        const ask = personPrompt(entry);
        if (ask === null || ask === lastAsk) return;
        lastAsk = ask;
        askCount += 1;
        asks.push(ask);
        if (asks.length > KEPT_ASKS) asks.shift();
      }
    },
    /** @returns {{ plan: Array<{ text: string, done: boolean }> | null, files: string[], asks: string[], askCount: number }} */
    done() {
      return { plan, files: [...files], asks: [...asks], askCount };
    },
  };
}

/**
 * The last `maxBytes` of a file, whole lines only (a line cut at the start is dropped), or
 * null when it cannot be read.
 */
export function readTail(path, maxBytes = KEPT_TAIL_BYTES) {
  if (typeof path !== 'string' || path === '') return null;
  let fd;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    fd = openSync(path, 'r');
    const buf = Buffer.allocUnsafe(length);
    const read = readSync(fd, buf, 0, length, start);
    const text = buf.toString('utf8', 0, read);
    if (start === 0) return text;
    const firstBreak = text.indexOf('\n');
    return firstBreak === -1 ? '' : text.slice(firstBreak + 1);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Closing a file only read: nothing to do.
      }
    }
  }
}

/**
 * The work in the end of a transcript ({@link KEPT_TAIL_BYTES}), or null when it cannot be read.
 *
 * @param {string} transcriptPath
 * @param {{ maxBytes?: number }} [options]
 */
export function readKeptWork(transcriptPath, { maxBytes = KEPT_TAIL_BYTES } = {}) {
  const text = readTail(transcriptPath, maxBytes);
  if (text === null) return null;
  const tally = workTally();
  for (const line of text.split('\n')) tally.line(line);
  return tally.done();
}

/** How far the plan got: done of all, and the first item not done (null when all are). */
export function planProgress(plan) {
  if (!Array.isArray(plan) || plan.length === 0) return { done: 0, total: 0, next: null };
  const next = plan.find((item) => !item.done);
  return { done: plan.filter((item) => item.done).length, total: plan.length, next: next ? next.text : null };
}

/** A path as the agent reads it best: from the chat's folder when inside it, else as written. */
function shownPath(path, cwd) {
  if (typeof cwd === 'string' && cwd !== '') {
    const base = cwd.endsWith('/') ? cwd : `${cwd}/`;
    if (path.startsWith(base)) return path.slice(base.length);
  }
  return path;
}

/**
 * The block the agent gets with the first message after a compaction, or null when there is
 * nothing kept: the plan's open steps, the files changed, and the person's last asks word for
 * word. At most {@link KEPT_BLOCK_MAX} characters; a line that does not fit is left out whole.
 *
 * @param {{ plan: Array<{ text: string, done: boolean }> | null, files: string[], asks: string[], askCount: number } | null} work
 * @param {{ cwd?: string }} [where]
 */
export function keptAfterCompactBlock(work, { cwd = '' } = {}) {
  if (!isRecord(work)) return null;
  const plan = Array.isArray(work.plan) ? work.plan : [];
  const files = Array.isArray(work.files) ? work.files : [];
  const asks = Array.isArray(work.asks) ? work.asks : [];
  const askCount = Number.isInteger(work.askCount) ? Math.max(work.askCount, asks.length) : asks.length;
  if (plan.length === 0 && files.length === 0 && asks.length === 0) return null;

  const open = [
    `<${KEPT_TAG}>`,
    said("What this chat's compaction dropped, kept by Harbor from the chat's own record on this machine: the plan, the files changed, and the person's asks. Carry on from here, and do not ask the person again for what is below."),
  ];
  const close = `</${KEPT_TAG}>`;
  const lines = [...open];
  let size = open.join('\n').length + close.length + 1;
  const add = (line) => {
    if (size + line.length + 1 > KEPT_BLOCK_MAX) return false;
    lines.push(line);
    size += line.length + 1;
    return true;
  };

  if (plan.length > 0) {
    const progress = planProgress(plan);
    const still = plan.filter((item) => !item.done);
    const allDone = progress.total === 1 ? 'The plan: its one step is done.' : `The plan: all ${progress.total} steps done.`;
    add(still.length === 0 ? allDone : `The plan: ${progress.done} of ${progress.total} done. Still open:`);
    for (const item of still) add(`- ${untagged(item.text)}`);
  }
  if (files.length > 0) {
    const named = files.slice(0, KEPT_FILES).map((path) => untagged(oneLine(shownPath(path, cwd))));
    const more = files.length - named.length;
    add(`Files changed in this chat (${files.length}): ${named.join(', ')}${more > 0 ? `, and ${more} more` : ''}.`);
  }
  if (asks.length > 0) {
    const which = askCount > asks.length ? `the last ${asks.length} of ${askCount}` : asks.length === 1 ? 'the only one' : `all ${asks.length}`;
    if (add(`The person's asks in this chat, oldest first, word for word (${which}):`)) {
      for (const ask of asks) add(`- "${untagged(head(redactSecrets(printable(ask)), ASK_CHARS))}"`);
    }
  }
  lines.push(close);
  return lines.join('\n');
}
