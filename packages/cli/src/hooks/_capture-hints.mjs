// Capture hints: what a session did that is worth a second look at Stop, such as
// a correction or a command that failed.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { CAPTURE_TRIGGER_SENTINEL, TOOL_REJECTED_RE } from './_capture-pass.mjs';
import { ownWords } from './_carried.mjs';
import { normalizeEntry, toolResultText } from './_citations.mjs';
import { liveChanges } from './_live-changes.mjs';
import { repoRelativePath } from './_origin.mjs';
import { BASH_WRITE, CAPTURE_TRIGGER, CAPTURE_TRIGGER_SHORT, IGNORED_PATH_SEGMENTS, SHELL_TOOLS, entryEditedPaths, entryWithinWindow, transcriptEntries } from './_session-work.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// Capture hints: what this leg did that is worth a second look. The forced pass asks the
// model to remember a whole session at once and usually answers with nothing, so up to three
// pointers read from the leg's own transcript are appended to the trigger. The agent still
// writes the sentence and applies the bar; nothing new leaves the machine, since every line
// quoted is already in the model's context.

/**
 * A line the person typed that reads like a standing rule, not a request.
 *
 * Tuned for precision: a naive `no` / `wrong` / `instead of` / `i don't like` shape matches
 * mostly one task's design feedback on the screen in front of the person, which no person
 * needs next month. This set keeps the shape of "we don't put icons in page headers" or
 * "never push straight to master".
 *
 * `i don't like` and `i don't want` are left out on purpose: they are how a person steers the
 * task in front of them, and the hint is printed in the person's terminal, so a quote of their
 * own design note is noise with their name on it.
 */
export const CORRECTION_STRONG_ARMS = Object.freeze([
  String.raw`\bwe (?:always|never)\b`,
  String.raw`\b(?:always|never) (?:use|run|call|commit|push|merge|delete|put|add|write|send|show)\b`,
  String.raw`\bfrom now on\b`,
  String.raw`\b(?:we|i) (?:decided|agreed)\b`,
  String.raw`\b(?:the rule is|our rule|our convention|the convention is)\b`,
  String.raw`\b(?:don['’]?t|do not|never) (?:ever )?(?:use|run|call|commit|push|merge|delete|touch|add|write|import|put|create|edit|remove|deploy|rename|skip|send|show)\b`,
  String.raw`\bstop (?:\w+ )?(?:using|doing|adding|writing|calling|running|creating|sending)\b`,
  String.raw`\b(?:use|prefer) [\w./@-]+ (?:not|instead of|over|rather than)\b`,
  String.raw`\b(?:should|must) (?:never|always)\b`,
  String.raw`\bwe (?:don['’]?t|do not) (?:put|use|add|ship|show|send|merge|push)\b`,
]);

/**
 * The arms of `CORRECTION_RE` that read as a rule about as often as they read as steering: "i
 * prefer the second option", "this shouldn't be this slow", "we must not forget the cli". Kept
 * for the Stop hint, where a person reads the quote back. The prompt-time detector
 * (`_spoken-rule.mjs`) puts a line that matches only these in its loose tier, which never blocks.
 */
export const CORRECTION_WEAK_ARMS = Object.freeze([
  String.raw`\bi prefer\b`,
  String.raw`\b(?:should|must) not\b`,
  String.raw`\bshouldn['’]?t\b`,
  String.raw`^no\b[,.!]? .*\bshould\b`,
]);

export const CORRECTION_RE = new RegExp([...CORRECTION_STRONG_ARMS, ...CORRECTION_WEAK_ARMS].join('|'), 'i');

/**
 * Longer than this, a "prompt" is pasted material or another agent's brief. The
 * corpus above is full of both, and both are rich in "never use" and "instead
 * of" that nobody in the session said.
 */
export const CORRECTION_MAX_CHARS = 300;

/** What a hint may quote or name, so the line in the terminal stays one line. */
const HINT_QUOTE_CHARS = 80;
const HINT_COMMAND_CHARS = 48;
const HINT_PATH_CHARS = 60;

/** Edits to one file before it counts as a place the session struggled. */
const HOT_FILE_EDITS = 5;

/**
 * Prose is written in many passes by design, so its edit count says nothing
 * about a struggle, and docs cross `HOT_FILE_EDITS` routinely.
 */
const PROSE_PATH = /\.(?:md|mdx|txt|rst)$/i;

/** One hint per kind, and the first three kinds that apply. */
export const MAX_CAPTURE_HINTS = 3;

/** Kinds of live change one hint names, so it stays one line. */
const HINT_LIVE_KEYS = 3;

/**
 * Commands whose failure-then-success is worth a look: builds, tests, runners,
 * migrations, deploys. Everything else is left out, and the list is closed on
 * purpose: `grep` exits 1 on no match and `ls` on a missing path, and those two
 * alone are most of the failed shell calls in any transcript.
 */
const TASK_COMMANDS = new Set([
  'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno', 'node', 'tsx', 'tsc', 'jest', 'vitest',
  'python', 'python3', 'pytest', 'uv', 'go', 'cargo', 'make', 'docker', 'terraform',
  'prisma', 'gh', 'psql', 'mvn', 'gradle', 'dotnet', 'swift', 'bash', 'sh', 'ruff', 'eslint',
]);

/** Runners whose second word is a script path, not a subcommand. */
const INTERPRETERS = new Set(['node', 'tsx', 'python', 'python3', 'bash', 'sh', 'deno']);

/** The `git` subcommands that can fail for a reason worth recording. */
const GIT_TASKS = new Set(['push', 'commit', 'merge', 'rebase', 'cherry-pick', 'pull', 'apply', 'am']);

/**
 * Keys that fail as a matter of routine, so "failed, then passed" is the loop
 * and not a finding: a formatter's check before it formats, a SQL shell inside
 * a container (the query was wrong, not the setup), and `gh` reads of remote
 * state (`gh api`, `gh pr view`) that fail until the thing exists. The `gh`
 * verbs that change something stay.
 */
const ROUTINE_FAILURE_KEY = /^(?:npx |npm exec |pnpm |yarn )?prettier\b|^docker exec\b|^gh (?!pr (?:merge|create|checks)\b|release create\b|workflow run\b)/;

/**
 * What makes two shell calls "the same command": the runner and its first one
 * or two words, from the first link of the chain, after any `cd` and env
 * assignments. `npx vitest run a.test.ts` and `npx vitest run b.test.ts` are
 * one command for this purpose; `node -e "…"` is none, because an inline script
 * is the agent probing, not the repo's tooling. `null` when the command is not
 * one of `TASK_COMMANDS`.
 *
 * @param {unknown} command
 * @returns {string|null}
 */
function commandKey(command) {
  if (typeof command !== 'string') return null;
  const links = command
    .split('\n')[0]
    .split(/&&|\|\||;|\|/)
    .map((link) => link.trim())
    .filter((link) => link !== '');
  while (links.length > 0 && /^cd(?:\s|$)/.test(links[0])) links.shift();
  if (links.length === 0) return null;
  const tokens = links[0].split(/\s+/);
  while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
  const first = tokens[0];
  if (!first) return null;
  if (first.startsWith('./')) return first;
  if (first === 'git') return GIT_TASKS.has(tokens[1]) ? `git ${tokens[1]}` : null;
  if (!TASK_COMMANDS.has(first)) return null;
  const argLike = (token) => /^[-'"$<>&]|[/.'"<>]/.test(token);
  if (INTERPRETERS.has(first)) {
    // A script by absolute path is the agent's own scratch tool (`python3
    // /tmp/…/probe.py`), which the bar already says is not worth recording.
    const script = tokens[1];
    if (!script || /^[-'"$<>&/~]/.test(script)) return null;
    return `${first} ${script}`;
  }
  const key = [first];
  for (const token of tokens.slice(1, 3)) {
    if (argLike(token)) break;
    key.push(token);
  }
  const joined = key.join(' ');
  return ROUTINE_FAILURE_KEY.test(joined) ? null : joined;
}

/** Claude Code's "the auto-mode classifier said no", which is not a failure either. */
const TOOL_DENIED_RE = /^\s*Permission to use \w+ (?:has been|was) denied/i;

/**
 * What the person typed in one user record, or `''` when it is not theirs.
 *
 * Cursor wraps the prompt as `<timestamp>…</timestamp><user_query>…</user_query>`,
 * so the query is unwrapped first; anything else that opens with a tag is the
 * host or a hook talking (`<command-name>`, `<environment_context>`).
 *
 * An earlier chat Harbor carried in ahead of the words (a fork or an agent switch, `_carried.mjs`)
 * is taken off each block and the query, so a rule said back then is not read as said now.
 */
export function typedText(blocks) {
  const raw = blocks
    .filter((b) => (b?.type === 'text' || b?.type === 'input_text') && typeof b.text === 'string')
    .map((b) => ownWords(b.text))
    .join(' ');
  const query = raw.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/);
  return ownWords(query ? query[1] : raw).replace(/\s+/g, ' ').trim();
}

/**
 * A message the person sent while Claude Code was working, as a user record, or `null`.
 *
 * Claude Code folds a message typed mid-turn (or written to a `--input-format stream-json`
 * run's stdin, the desktop app's "Send now") into the running turn, and records it as an
 * attachment, not a user record: `{type: "attachment", attachment: {type: "queued_command",
 * prompt, source_uuid, origin?, isMeta?, commandMode?}, timestamp}` (2.1.337), `prompt` a
 * string or content blocks. It is the person's words, and a real place for a correction, so
 * the readers here take it as a user record. Only the person's: an `origin` absent or of kind
 * `human` (Claude Code's own test), not `isMeta` (an intent carried forward), and a
 * `commandMode` absent or `prompt` (`task-notification` is a background task finishing).
 * Claude Code writes the folded message only here, so it is counted once.
 *
 * @param {unknown} entry one parsed transcript record.
 * @returns {object|null}
 */
export function steeredEntry(entry) {
  if (entry?.type !== 'attachment') return null;
  const attachment = entry.attachment;
  if (attachment?.type !== 'queued_command' || attachment.isMeta === true) return null;
  if (attachment.commandMode !== undefined && attachment.commandMode !== 'prompt') return null;
  const origin = attachment.origin;
  if (origin !== undefined && origin !== null && origin?.kind !== 'human') return null;
  const prompt = attachment.prompt;
  if (typeof prompt !== 'string' && !Array.isArray(prompt)) return null;
  return {
    type: 'user',
    timestamp: entry.timestamp ?? attachment.timestamp,
    ...(entry.isSidechain === true ? { isSidechain: true } : {}),
    message: { role: 'user', content: prompt },
  };
}

/**
 * Claude Code's frame for a message from another session, a subagent's report included:
 * `Another Claude session sent a message:` and then `<agent-message ...>`. It is model output,
 * never the person. Newer hosts mark the record `isMeta`, but many hand-backs carry no flag
 * at all, so the words are the test.
 */
const PEER_MESSAGE_RE = /^Another Claude session sent a message\b/;

/**
 * Is this "typed" text really the host or a hook talking? Shared by the Stop hint below and
 * the prompt-time detector (`_spoken-rule.mjs`), so the two agree on what a person said.
 *
 * A tag is the host; `#` is Codex handing the model AGENTS.md as a user turn; a bracket is a
 * host's mode banner (`[Plan mode] ...`) or `[Request interrupted...`, except the `[Image #1]`
 * a person pastes before text. A peer hand-back opens with plain words, not a tag
 * (`PEER_MESSAGE_RE`).
 */
export function isHostLine(said) {
  if (said.startsWith('<') || said.startsWith('#')) return true;
  if (said.startsWith('[') && !/^\[Image #\d+\]/.test(said)) return true;
  if (said.startsWith('Stop hook feedback')) return true;
  if (PEER_MESSAGE_RE.test(said)) return true;
  return CAPTURE_TRIGGER_SENTINEL.test(said);
}

/**
 * Did the host hand this "prompt" in, rather than the person typing it?
 *
 * `UserPromptSubmit` fires on them: a finished background task (`<task-notification>`) or a
 * peer's report reaches the prompt hook like a typed message and would become a recall query.
 *
 * Narrower than `isHostLine` on purpose: a person may open a prompt with a tag (a pasted `<div>`)
 * and recall must still run for them, so only the host's own frames match here.
 *
 * @param {unknown} text the prompt as the hook received it.
 * @returns {boolean}
 */
export function isHostNotice(text) {
  if (typeof text !== 'string') return false;
  const head = text.trimStart();
  return head.startsWith('<task-notification>') || head.startsWith('<agent-message') || PEER_MESSAGE_RE.test(head);
}

/** A slash command as the first word: `/compact`, `/compact keep the API notes`, `/team:deploy`. */
const SLASH_COMMAND_PROMPT_RE = /^\/[A-Za-z][\w:.-]*(?:\s|$)/;

/**
 * Is this prompt an order to the host (`/compact keep the API notes`, `/init`, a custom
 * `/deploy staging`) rather than words to the agent? The Threads page sends the agents'
 * built-in commands as a turn, and the prompt hook can see them as typed. The words after
 * the name are arguments for the command, never a rule or a correction the person stated,
 * so capture takes nothing from them. A path (`/Users/me/a.ts is broken`) is not a command:
 * its first word holds a second `/`.
 *
 * @param {unknown} text the prompt as the hook received it.
 * @returns {boolean}
 */
export function isHostCommand(text) {
  return typeof text === 'string' && SLASH_COMMAND_PROMPT_RE.test(text.trimStart());
}

/** Does a typed line read like a standing rule? See `CORRECTION_RE`. */
function isCorrectionLine(said) {
  if (said === '' || said.length > CORRECTION_MAX_CHARS) return false;
  if (isHostLine(said)) return false;
  // A question asks; it does not settle anything.
  if (said.includes('?')) return false;
  return CORRECTION_RE.test(said);
}

/** One line, no backticks, no double quotes, capped with an ellipsis. */
function hintText(text, max) {
  const flat = String(text)
    .replace(/[`\u0000-\u001f]+/g, ' ')
    .replace(/"/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** A repo-relative path, cut from the left so the file name survives. */
function hintPath(rel) {
  const flat = hintText(rel, Number.MAX_SAFE_INTEGER);
  return flat.length > HINT_PATH_CHARS ? `…${flat.slice(flat.length - HINT_PATH_CHARS + 1)}` : flat;
}

/**
 * Up to three pointers into this leg for the forced capture pass: the last standing-rule line
 * the person typed, the live systems it changed (`liveChanges`), the last task command that
 * failed and then passed after a change (Claude-only: it reads `tool_result.is_error`), and the
 * repo file edited most (`HOT_FILE_EDITS` or more). Windowed to `sinceMs`; unreadable gives `[]`.
 *
 * @param {string} transcriptPath
 * @param {string} root repo root.
 * @param {string} cwd
 * @param {number} [sinceMs] window start; defaults to the whole transcript.
 * @returns {string[]} rendered hints, at most `MAX_CAPTURE_HINTS`.
 */
export function captureHints(transcriptPath, root, cwd, sinceMs) {
  try {
    return scanCaptureHints(transcriptPath, root, cwd, sinceMs);
  } catch {
    return [];
  }
}

function scanCaptureHints(transcriptPath, root, cwd, sinceMs) {
  let correction = '';
  let fixed = '';
  /** `tool_use_id` → the command key it ran, until its result arrives. */
  const pendingShell = new Map();
  /** command key → record ordinal of its latest failure. */
  const failedAt = new Map();
  let lastChange = -1;
  /** repo-relative path → edits, one count for a file in any working tree. */
  const edits = new Map();
  /** path as the transcript wrote it → repo-relative path; `null` outside the repo. */
  const resolved = new Map();
  /** Live change keys, oldest first: a repeat moves to the end. */
  const live = new Set();
  let ordinal = 0;

  for (const entry of transcriptEntries(transcriptPath)) {
    ordinal += 1;
    if (!entryWithinWindow(entry, sinceMs)) continue;

    for (const key of liveChanges(entry)) {
      live.delete(key);
      live.add(key);
    }

    for (const path of entryEditedPaths(entry)) {
      lastChange = ordinal;
      if (IGNORED_PATH_SEGMENTS.some((seg) => path.includes(seg))) continue;
      if (PROSE_PATH.test(path)) continue;
      if (!resolved.has(path)) resolved.set(path, repoRelativePath(path, root, cwd));
      const rel = resolved.get(path);
      if (rel) edits.set(rel, (edits.get(rel) ?? 0) + 1);
    }

    // A message sent while the agent worked is the person's too (`steeredEntry`).
    const message = normalizeEntry(steeredEntry(entry) ?? entry);
    if (!message) continue;
    for (const block of message.blocks) {
      if (block?.type === 'tool_use' && SHELL_TOOLS.has(block.name)) {
        const command = block.input?.command;
        const key = commandKey(command);
        // A task command's own writes are not "a change in between": `npm install`
        // retried must not read as a fix of itself.
        if (key !== null && typeof block.id === 'string') pendingShell.set(block.id, key);
        else if (typeof command === 'string' && BASH_WRITE.test(command)) lastChange = ordinal;
        continue;
      }
      if (block?.type !== 'tool_result' || !pendingShell.has(block.tool_use_id)) continue;
      const key = pendingShell.get(block.tool_use_id);
      pendingShell.delete(block.tool_use_id);
      const text = toolResultText(block.content);
      if (TOOL_REJECTED_RE.test(text) || TOOL_DENIED_RE.test(text)) continue;
      if (block.is_error === true) {
        failedAt.set(key, ordinal);
        continue;
      }
      const failed = failedAt.get(key);
      if (failed !== undefined && lastChange > failed) {
        fixed = key;
        failedAt.delete(key);
      }
    }

    if (message.role !== 'user') continue;
    if (entry?.isMeta === true || entry?.isSidechain === true) continue;
    if (entry?.isCompactSummary === true) continue;
    if (message.blocks.some((b) => b?.type === 'tool_result')) continue;
    const said = typedText(message.blocks);
    if (isCorrectionLine(said)) correction = said;
  }

  const hints = [];
  if (correction !== '') hints.push(`you said "${hintText(correction, HINT_QUOTE_CHARS)}"`);
  if (live.size > 0) {
    const latest = [...live].reverse().slice(0, HINT_LIVE_KEYS);
    hints.push(`changed outside the repo: ${latest.map((key) => `\`${hintText(key, HINT_COMMAND_CHARS)}\``).join(', ')}`);
  }
  if (fixed !== '') hints.push(`\`${hintText(fixed, HINT_COMMAND_CHARS)}\` failed, then passed`);
  let hot = null;
  for (const [rel, count] of edits) {
    if (count >= HOT_FILE_EDITS && (hot === null || count > hot.count)) hot = { rel, count };
  }
  if (hot !== null) hints.push(`\`${hintPath(hot.rel)}\` edited ${hot.count} times`);
  return hints.slice(0, MAX_CAPTURE_HINTS);
}

/**
 * The Stop block reason for a pass with these hints: `CAPTURE_TRIGGER` byte-for-byte when there
 * are none. The hints go after the trigger's opening words, because `carriesCaptureTrigger` and
 * the server's echo gate find the pass by those words, and before its reply line, so
 * `Reply only Done., or Harbor: saved "<title>".` stays the last thing the agent reads.
 *
 * `short` picks `CAPTURE_TRIGGER_SHORT`, for an agent that still holds the bar.
 *
 * @param {readonly string[]} hints from `captureHints`.
 * @param {{ short?: boolean }} [options]
 * @returns {string}
 */
export function renderCaptureTrigger(hints, { short = false } = {}) {
  const trigger = short ? CAPTURE_TRIGGER_SHORT : CAPTURE_TRIGGER;
  if (!Array.isArray(hints) || hints.length === 0) return trigger;
  const replyAt = trigger.lastIndexOf(' Reply only ');
  const at = replyAt === -1 ? trigger.length : replyAt;
  const look = ` Worth a look: ${hints.slice(0, MAX_CAPTURE_HINTS).join('; ')}.`;
  return `${trigger.slice(0, at)}${look}${trigger.slice(at)}`;
}
