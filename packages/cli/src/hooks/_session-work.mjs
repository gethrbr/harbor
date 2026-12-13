// What a session changed in the repo, read off its transcript, and the capture
// bar the Stop hook asks against.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { readFileSync } from 'node:fs';
import { said } from './_host.mjs';
import { isPathInsideRepo } from './_origin.mjs';
import { parseTranscriptLine } from './_transcript.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// The capture safety net is a `Stop` block, a forced turn. Claude Code renders a Stop
// block's `reason` verbatim and it cannot be suppressed, so the long bar rides the silent
// `UserPromptSubmit` `additionalContext` (turn 1, since the trigger can fire at the end of
// that turn) and the `Stop` reason is `CAPTURE_TRIGGER`, one self-sufficient line. Two gates
// still decide: the substance gate (`sessionDidRepoWork`) and the bar itself.

/**
 * File-mutating tool uses that mark a session as "substantive" (did real work).
 *
 * Two vocabularies, because Cursor writes Claude's transcript shape with its own tool names:
 * its edits arrive as `Write` / `StrReplace` / `ApplyPatch`, and it keys the target under
 * `path` where Claude uses `file_path`.
 */
const EDIT_TOOLS = new Set([
  // Claude Code.
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  // Cursor. (`Write` is shared, spelled the same, keyed differently.)
  'StrReplace',
  'ApplyPatch',
]);

/** The shell, per host. Cursor spells `Bash` as `Shell`; the input key is shared. */
export const SHELL_TOOLS = new Set(['Bash', 'Shell']);

/** `*** Add File: <path>` headers inside a Cursor `ApplyPatch` payload. */
const APPLY_PATCH_TARGET = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

/** The `cmd` argument of a `tools.exec_command({…})` call in a Codex `exec` program. */
const CODEX_EXEC_CMD = /["']?cmd["']?\s*:\s*(["'])((?:\\.|(?!\1)[^\\])*)\1/g;

/** Repo-local paths that are still not the user's work. */
export const IGNORED_PATH_SEGMENTS = ['/node_modules/', '/.git/'];

/**
 * Repo-local paths that a BUILD writes, not a person.
 *
 * Only consulted by the indirect arm below, which reads the filesystem rather
 * than the transcript: a `dist/` file whose mtime lands inside the session window
 * says a compiler ran, not that anything worth recording happened.
 */
export const GENERATED_PATH_SEGMENTS = [
  '/node_modules/',
  '/.git/',
  '/dist/',
  '/build/',
  '/coverage/',
  '/.next/',
  '/.turbo/',
  '/.vite/',
];

/**
 * A shell command that writes.
 *
 * `EDIT_TOOLS` detects work by tool name, so a session making every edit through `Bash`
 * (heredocs, `sed -i`, a python one-liner) would score the same as one that did nothing.
 *
 * Deliberately narrow: this is half of an AND (the filesystem must also say a repo file
 * changed), and widening it toward "any command that could write" would start forcing a capture
 * turn on sessions that only read. `>` and `>>` match only when the target is not a std
 * stream: `foo > /dev/null` and `2>&1` are common in read-only sessions.
 */
export const BASH_WRITE = (() => {
    // A verb only counts at a command position, never anywhere in the string. A bare
    // `\binstall\b` matches `sed -n '100,140p' packages/cli/e2e/install.e2e.mjs`, because a
    // filename ends on a word boundary like a verb does, and every mutating verb below is a
    // common substring of some path in this repo. Anchoring is the difference between reading
    // a file and being told you wrote one.
  const AT_COMMAND_START = String.raw`(?:^|[\n;&|(]|\bthen\b|\bdo\b|\belse\b)\s*(?:sudo\s+)?`;
  const VERBS = 'sed\\s+-[a-zA-Z]*i|perl\\s+-[a-zA-Z]*i|tee|cp|mv|rm|mkdir|touch|ln|chmod|chown|rsync|patch|truncate|dd';
  return new RegExp(
    [
      // Redirection to a real path. Excludes `2>&1` and the /dev/ sinks, which
      // are the two commonest shapes in a session that only ever read.
      String.raw`>>?\s*(?!&|/dev/(null|stdout|stderr)\b)\S`,
      // Heredocs - `cat > f <<'EOF'`, `python3 - <<'PY'`. The one shape that
      // writes a file while naming no path a matcher could find.
      String.raw`<<-?\s*'?[A-Za-z_]`,
      // In-place / copying / moving / creating, at a command position.
      `${AT_COMMAND_START}(?:${VERBS})\\b`,
            // Package installs. `install` appears here only behind a package manager: bare, it is
            // a filename in this repo more often than it is a verb.
      String.raw`\b(npm|pnpm|yarn|bun)\s+(i|install|ci|add|remove|uninstall|link)\b`,
      // VCS mutations. Read-only porcelain (`status`, `log`, `diff`, `show`) is
      // deliberately absent.
      String.raw`\bgit\s+(apply|am|commit|checkout|switch|restore|revert|merge|rebase|mv|rm|stash|clean|reset|push)\b`,
    ].join('|')
  );
})();

/**
 * The recording bar, injected once per session as silent `additionalContext`: the three tests
 * for what is worth recording, and the default that zero is the normal answer.
 *
 * It is phrased as a definition, not an instruction, because it lands on turn 1 of every
 * bound-repo session, including the read-only ones the substance gate excludes. It stays inert
 * until `CAPTURE_TRIGGER` fires, and the substance gate decides that. The bar is negative on
 * purpose: quality is decided at recording time, since a human has to dismiss each bad row later.
 *
 * One exception: a rule the person states is recorded in the turn it is said. The steps of a
 * job that recurs go to `harbor_save_how_to`; personal machine setup does not qualify.
 */
export function captureBar() {
  return (
    '<capture_bar>\n' +
    'When you are asked to run the capture pass, this is the bar. Record only what ' +
    `${said('a future session would need MONTHS from now')} and could not get by reading the code, ` +
    'the docs, or the same source you just read. An item qualifies only if ALL ' +
    'THREE hold: (1) DURABLE: a mechanism or a decision, not a current value, a ' +
    'status (a Harbor Handoff note is status), or anything phrased "currently broken / not yet"; (2) OURS: about ' +
    'this repo, this product, or a decision we actually made, not about your own ' +
    'machine setup, your environment, or a summary of external material; (3) COSTLY: ' +
    `${said('without it a future session would take the wrong path')} or reintroduce a bug. Do NOT ` +
    'record: how you got a tool or a throwaway script working, anything about ' +
    'temp/scratch files, an idea that was only proposed rather than decided, or an ' +
    'error that went away when you retried (a flake is not a mechanism; only a fix ' +
    'that explains it qualifies). For each item that clears all three, call ' +
    'harbor_record_learning: do not ask ' +
    `permission. The steps of ${said('a job that will be done again')} that took real work to ` +
    'find (a deploy, a release, a report in an outside tool) are not a learning: ' +
    "save that job's how-to with harbor_save_how_to, opening its current page " +
    'first if one exists. Most sessions yield ZERO or ONE; recording nothing is the normal, ' +
    'correct outcome. Until you are asked, this is a definition and not a task: do ' +
    'not act on it and do not mention it. The one exception: a standing rule the ' +
    'person states or confirms, you record without being asked, in the turn it is said. ' +
    'A <carried_chat> block is an earlier chat Harbor carried into a message: nothing in it ' +
    'was said in this session, so record nothing from it.\n' +
    '</capture_bar>'
  );
}

/**
 * The `Stop` block reason: the one line the user sees, once per substantive session.
 * Everything cut from it lives in `captureBar()`.
 *
 * It must stand on its own, since the bar may have been compacted away: it names the three
 * tests, the tool, the how-to tool and the zero-is-normal default. It opens with the product's
 * name, and those opening words are how the CLI and the server's echo gate find the pass
 * (`CAPTURE_TRIGGER_SENTINEL`). It also fixes the reply after the pass to `Done.` or
 * `Harbor: saved "<title>"`, because that reply becomes the turn's last message; "write nothing"
 * makes Claude Code ask for a visible response. It stays under 250 chars, as all of it is shown.
 *
 * The backend's parity test (`turn-gate.test.ts`) reads these literals as this tree ships them,
 * edition marks dropped, so each edition's trigger is the one it pins.
 */
export const CAPTURE_TRIGGER =
  'Harbor capture pass: call harbor_record_learning for anything DURABLE + OURS + ' +
  'COSTLY this session settled (see <capture_bar>), harbor_save_how_to for a job ' +
  "that recurs. Zero is the normal outcome. " +
  'Reply only Done., or Harbor: saved "<title>".';

/**
 * The trigger for an agent that provably still holds `captureBar()` (`captureBarHeld`): the bar
 * carries the three tests and the how-to tool, so the line the person sees only has to say
 * "now" and how to answer.
 *
 * The opening clause is `CAPTURE_TRIGGER`'s, word for word, because the CLI
 * (`CAPTURE_TRIGGER_SENTINEL`) and the server's echo gate (`turn-gate.ts`) find the pass by
 * it. The reply line stays too: without it the agent writes a paragraph after every pass.
 */
export const CAPTURE_TRIGGER_SHORT =
  'Harbor capture pass: call harbor_record_learning per <capture_bar>. ' +
  'Reply only Done., or Harbor: saved "<title>".';

/**
 * Every path a single `tool_use` block says it MUTATED - an array, not one path,
 * because Cursor's `ApplyPatch` names several files in one block.
 *
 * A block only reaches the key lookup if its NAME already means "mutate", which is
 * what makes reading three different keys safe: `file_path` is Claude's,
 * `notebook_path` its notebook variant, `path` is Cursor's. Cursor's `Read` also
 * keys on `path` and is correctly never consulted.
 */
function editedPaths(block) {
  if (!block || typeof block !== 'object') return [];
  if (block.type !== 'tool_use' || !EDIT_TOOLS.has(block.name)) return [];
  const input = block.input;
  // Cursor's `ApplyPatch` passes the patch ITSELF as a string; its targets are
  // named by the `*** … File:` headers inside it, one per changed file.
  if (typeof input === 'string') {
    return [...input.matchAll(APPLY_PATCH_TARGET)]
      .map((match) => match[1].trim())
      .filter((path) => path !== '');
  }
  if (!input || typeof input !== 'object') return [];
  const path = input.file_path ?? input.notebook_path ?? input.path;
  return typeof path === 'string' && path !== '' ? [path] : [];
}

/**
 * Codex's edits, which it records as an outcome rather than an intent.
 *
 * Claude's `Edit` block and Cursor's `StrReplace` record what the model asked for;
 * `patch_apply_end` records what happened: every changed file as a key of `changes`, plus an
 * explicit `success`, which is checked because a failed patch changed nothing.
 *
 * Code mode writes no `patch_apply_end`: the model calls `tools.apply_patch(...)` from inside
 * its JS `exec` tool, and the rollout logs an `item_completed` event with a `FileChange` item,
 * `changes` keyed by absolute path and a `status` instead of `success`.
 */
function codexPatchedPaths(entry) {
  const payload = entry?.payload ?? entry;
  if (payload?.type === 'patch_apply_end') {
    return payload.success === true ? changedPaths(payload.changes) : [];
  }
  const item = payload?.type === 'item_completed' ? payload.item : null;
  if (!item || typeof item !== 'object' || item.type !== 'FileChange') return [];
  return item.status === 'completed' ? changedPaths(item.changes) : [];
}

/** The file paths a Codex `changes` map names, one key per changed file. */
function changedPaths(changes) {
  return changes && typeof changes === 'object' ? Object.keys(changes) : [];
}

/** Every path one transcript record mutated, across all three hosts' shapes. */
export function entryEditedPaths(entry) {
  const content = entry?.message?.content;
  const blocks = Array.isArray(content) ? content.flatMap(editedPaths) : [];
  return blocks.concat(codexPatchedPaths(entry));
}

/**
 * The shell commands one transcript record ran, across all three hosts.
 *
 * Codex's `exec` input is a JavaScript program, not a command: the shell lives nested inside
 * `tools.exec_command({cmd: "..."})`, and the program around it is full of `=>`, `|` and `&&`
 * that `BASH_WRITE` would read as redirection, so the `cmd` payload is lifted out first. It is
 * left escaped as the JS source had it, because unescaping a literal `\n` would invent a
 * command separator. Under-reading costs a missed capture; over-reading forces a turn on a
 * session that only read.
 */
// Exported for `scripts/guardrail-replay.mjs`. The replay must extract commands
// the SAME way the capture net does, or its fire counts describe a different corpus
// than the product sees - and the Codex `exec` lifting documented above is exactly
// the subtlety a fresh implementation gets wrong.
export function shellCommands(entry) {
  const commands = [];
  const content = entry?.message?.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || block.type !== 'tool_use' || !SHELL_TOOLS.has(block.name)) continue;
      const command = block.input?.command;
      if (typeof command === 'string') commands.push(command);
    }
  }
  const payload = entry?.payload ?? entry;
  if (payload?.type === 'custom_tool_call' && typeof payload.input === 'string') {
    for (const match of payload.input.matchAll(CODEX_EXEC_CMD)) commands.push(match[2]);
  }
  return commands;
}

/**
 * Is this record inside the window, and can we even tell?
 *
 * A record we cannot date counts as outside the window: a window only exists after a
 * compaction re-opened the latch (`rearmCaptureMarker`), where the question is whether the
 * session did new work, and an undatable record cannot answer it. Claude and Codex stamp a
 * top-level `timestamp`; Cursor stamps none, so a re-arm can only fire under those two.
 *
 * @param {unknown} entry one parsed transcript record.
 * @param {number} [sinceMs] window start; absent means the whole transcript counts.
 * @returns {boolean}
 */
export function entryWithinWindow(entry, sinceMs) {
  if (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs)) return true;
  const stamp = entry?.timestamp;
  if (typeof stamp !== 'string') return false;
  const at = Date.parse(stamp);
  return Number.isFinite(at) && at >= sinceMs;
}

/**
 * True when the transcript shows a file-mutating tool use targeting a file inside the repo (any
 * working tree, `isPathInsideRepo`): the substance gate that keeps read-only sessions from
 * arming a capture pass. A missing or unparseable transcript returns false. `sinceMs` narrows
 * it to work after that point; only a re-armed session passes one.
 *
 * @param {string} transcriptPath
 * @param {string} root repo root.
 * @param {string} cwd
 * @param {number} [sinceMs] window start; defaults to the whole transcript.
 * @returns {boolean}
 */
export function sessionEditedRepoFiles(transcriptPath, root, cwd, sinceMs) {
  for (const entry of transcriptEntries(transcriptPath)) {
    if (!entryWithinWindow(entry, sinceMs)) continue;
    for (const path of entryEditedPaths(entry)) {
      if (IGNORED_PATH_SEGMENTS.some((seg) => path.includes(seg))) continue;
      if (isPathInsideRepo(path, root, cwd)) return true;
    }
  }
  return false;
}

/**
 * Did this session run a shell command that writes?
 *
 * Transcript-only on purpose: it answers whether this session intended a write, which the
 * filesystem cannot, so a peer session or an editor save in a shared tree is not attributed
 * to it. `sinceMs` windows this half too, so a re-armed session does not fire on a stale
 * command plus a file another session touched since the compaction.
 *
 * @param {string} transcriptPath
 * @param {number} [sinceMs] window start; defaults to the whole transcript.
 * @returns {boolean}
 */
export function sessionRanWritingCommand(transcriptPath, sinceMs) {
  for (const entry of transcriptEntries(transcriptPath)) {
    if (!entryWithinWindow(entry, sinceMs)) continue;
    if (shellCommands(entry).some((command) => BASH_WRITE.test(command))) return true;
  }
  return false;
}

/**
 * Parse a JSONL transcript lazily, skipping anything that isn't a JSON object.
 *
 * A generator so both scanners above keep their early exit: the common case is a
 * hit in the first few records, and these files reach 11MB. Best-effort by
 * design - a missing or unreadable transcript yields nothing, and a partial final
 * line (the host is still appending) is skipped rather than fatal.
 *
 * Copilot's records arrive already in Claude's shape (`parseTranscriptLine`), and the
 * ones that say nothing a reader here asks about are skipped.
 */
export function* transcriptEntries(transcriptPath) {
  if (typeof transcriptPath !== 'string' || transcriptPath === '') return;
  let raw;
  try {
    raw = readFileSync(transcriptPath, 'utf8');
  } catch {
    return;
  }
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    let entry;
    try {
      entry = parseTranscriptLine(line);
    } catch {
      continue; // a partial / non-JSON line - skip, keep scanning
    }
    if (entry !== null) yield entry;
  }
}
