// Transcript records: Copilot's translated to Claude Code's, and whether a
// session held a conversation.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { isHostCommand, isHostLine, steeredEntry, typedText } from './_capture-hints.mjs';
import { normalizeEntry } from './_citations.mjs';
import {
  GEMINI_TOOL_NAMES,
  antigravityPrompt,
  antigravityToolInputAsClaude,
  antigravityToolName,
  copilotToolInputAsClaude,
  stringField,
} from './_host.mjs';
import { GENERATED_PATH_SEGMENTS, entryWithinWindow, sessionEditedRepoFiles, sessionRanWritingCommand, transcriptEntries } from './_session-work.mjs';

// ─────────────────────────────────────────────────────────────────────────────
// Copilot's transcript (`<COPILOT_HOME>/session-state/<id>/events.jsonl`) is translated into
// Claude Code's records once, as each line is parsed, so every reader keeps one vocabulary.
// VS Code's agent mode writes the same records (tool `arguments` as a JSON string, no result
// on `tool.execution_complete`, no `hook.end`). A subagent writes into its parent's file with
// a top-level `agentId`, which becomes Claude's `isSidechain` flag.

/**
 * Copilot's runtime tool names that have a Claude name, as its PascalCase hook events name
 * them (`bash` as `Bash`, `view` as `Read`, `apply_patch` as `Edit`, `task` as `Agent`;
 * `create`, `edit`, `grep` and `glob` are its documented Claude equivalents). The transcript
 * keeps the runtime name, so without this the hook and the transcript disagree on one call.
 *
 * VS Code's agent mode is covered too, on the hook and in its transcript: `run_in_terminal`,
 * `read_file`, `create_file`, `replace_string_in_file`, and its other edit tools. Without them
 * a `rm -rf` would match no arm and run. No name here collides with the CLI's.
 */
export const COPILOT_TOOL_NAMES = {
  bash: 'Bash',
  // The CLI's shell tool on Windows, in place of `bash`.
  powershell: 'Bash',
  view: 'Read',
  create: 'Write',
  edit: 'Edit',
  apply_patch: 'Edit',
  grep: 'Grep',
  glob: 'Glob',
  task: 'Agent',
  run_in_terminal: 'Bash',
  read_file: 'Read',
  create_file: 'Write',
  replace_string_in_file: 'Edit',
  multi_replace_string_in_file: 'Edit',
  insert_edit_into_file: 'Edit',
  edit_notebook_file: 'Edit',
  // Shell input by another route (`copilotShellInputAsClaude`): the CLI's, then VS Code's.
  write_bash: 'Bash',
  write_powershell: 'Bash',
  send_to_terminal: 'Bash',
  create_and_run_task: 'Bash',
};

/** One Copilot tool call's name in Claude's spelling: `mcp__<server>__<tool>` for MCP. */
function copilotToolName(call) {
  const server = call?.mcpServerName;
  const tool = call?.mcpToolName;
  if (typeof server === 'string' && server !== '' && typeof tool === 'string' && tool !== '') {
    return `mcp__${server}__${tool}`;
  }
  const name = typeof call?.name === 'string' ? call.name : '';
  return Object.hasOwn(COPILOT_TOOL_NAMES, name) ? COPILOT_TOOL_NAMES[name] : name;
}

/**
 * A tool request's `arguments` as an object. VS Code writes them as a JSON STRING in
 * `assistant.message` (the CLI writes the object), so a reader looking for `file_path` found
 * a string. A string that is not a JSON object stays as it came: the CLI's `apply_patch`
 * sends the patch itself, which `copilotToolInputAsClaude` reads.
 */
function copilotToolArguments(args) {
  if (typeof args !== 'string') return args ?? {};
  try {
    const parsed = JSON.parse(args);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : args;
  } catch {
    return args;
  }
}

/**
 * Is this parsed line one of Copilot's records? Its `type` is dotted (`user.message`)
 * and its body is under `data`; no Claude, Codex or Cursor record has both.
 */
function isCopilotRecord(entry) {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    typeof entry.type === 'string' &&
    entry.type.includes('.') &&
    entry.data !== null &&
    typeof entry.data === 'object' &&
    !Array.isArray(entry.data) &&
    entry.message === undefined &&
    entry.payload === undefined
  );
}

/**
 * One Copilot record as the Claude Code record that says the same thing, or `null` when it says
 * nothing a reader here asks about (`hook.start`, usage, turn markers).
 *
 * `hook.end` carries every hook's injected block, ours included, which is what Claude Code
 * writes as a `hook_additional_context` attachment: the citation report attributes a cited
 * number to the latest block that rendered it. `subagentStart`'s block is excluded: it went to
 * the subagent, whose serve is counted by `_subagent.mjs`.
 *
 * Exported for the tests.
 */
export function copilotRecordAsClaude(record) {
  if (!isCopilotRecord(record)) return null;
  const data = record.data;
  const base = {
    ...(typeof record.timestamp === 'string' ? { timestamp: record.timestamp } : {}),
    ...(typeof record.agentId === 'string' && record.agentId !== '' ? { isSidechain: true } : {}),
  };
  switch (record.type) {
    case 'user.message':
      if (typeof data.content !== 'string') return null;
      return { ...base, type: 'user', message: { role: 'user', content: data.content } };
    case 'assistant.message': {
      const blocks = [];
      if (typeof data.content === 'string' && data.content !== '') {
        blocks.push({ type: 'text', text: data.content });
      }
      for (const call of Array.isArray(data.toolRequests) ? data.toolRequests : []) {
        if (typeof call?.toolCallId !== 'string' || call.toolCallId === '') continue;
        const name = copilotToolName(call);
        blocks.push({
          type: 'tool_use',
          id: call.toolCallId,
          name,
          input: copilotToolInputAsClaude(name, copilotToolArguments(call.arguments), ''),
        });
      }
      if (blocks.length === 0) return null;
      return { ...base, type: 'assistant', message: { role: 'assistant', content: blocks } };
    }
    case 'tool.execution_complete': {
      if (typeof data.toolCallId !== 'string' || data.toolCallId === '') return null;
      const failed = data.success !== true;
      const text = failed ? stringField(data.error?.message) : stringField(data.result?.content);
      const result = { type: 'tool_result', tool_use_id: data.toolCallId, content: text };
      if (failed) result.is_error = true;
      return { ...base, type: 'user', message: { role: 'user', content: [result] } };
    }
    case 'hook.end': {
      const context = data.output?.additionalContext;
      if (data.hookType === 'subagentStart') return null;
      if (typeof context !== 'string' || context === '') return null;
      return { ...base, type: 'attachment', attachment: { type: 'hook_additional_context', content: [context] } };
    }
    // The person's own `!` line (`toolName: local_shell`, Copilot CLI 1.0.98), as the
    // frame Claude Code writes for one. Every reader of typed text already skips that
    // frame as the host talking; the live-change arm reads the command inside it.
    case 'tool.user_requested': {
      const command = copilotToolArguments(data.arguments)?.command;
      if (data.toolName !== 'local_shell' || typeof command !== 'string' || command === '') return null;
      return { ...base, type: 'user', message: { role: 'user', content: `<bash-input>${command}</bash-input>` } };
    }
    default:
      return null;
  }
}

/**
 * One transcript line, parsed, in Claude Code's record shape when it was Copilot's or
 * Gemini's. `null` for a record of theirs no reader here asks about. Throws on a line that
 * is not JSON, exactly as `JSON.parse` does, so every caller keeps its own skip.
 */
export function parseTranscriptLine(line) {
  const entry = JSON.parse(line);
  if (isCopilotRecord(entry)) return copilotRecordAsClaude(entry);
  if (isGeminiRecord(entry)) return geminiRecordAsClaude(entry);
  if (isAntigravityRecord(entry)) return antigravityRecordAsClaude(entry);
  return entry;
}

// ─────────────────────────────────────────────────────────────────────────────
// Antigravity CLI's transcript (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/
// transcript.jsonl`, the payload's `transcriptPath`). One line per step, `{step_index, source,
// type, status, created_at, content?, tool_calls?: [{name, args}]}`, every argument
// JSON-encoded. A model step's calls carry no ids; each call's result is a `GENERIC` step of
// its own, in call order, right after it, so call `i` of step `n` is paired with step
// `n + 1 + i` (read off agy 1.5.31 transcripts).

/** An agy step line: a numeric `step_index`, a `source` and a `type`, none of the others' keys. */
function isAntigravityRecord(entry) {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    typeof entry.step_index === 'number' &&
    typeof entry.source === 'string' &&
    typeof entry.type === 'string' &&
    entry.message === undefined &&
    entry.data === undefined
  );
}

/** A Harbor block in a system step: the recall a hook injected (`asAntigravityOutput`). */
const HARBOR_BLOCK = /<(?:prior_knowledge|knowledge_graph)\b/;

/**
 * One agy step as the Claude Code record that says the same thing, or `null` for one no
 * reader here asks about. Exported for the tests.
 */
export function antigravityRecordAsClaude(record) {
  if (!isAntigravityRecord(record)) return null;
  const base = typeof record.created_at === 'string' ? { timestamp: record.created_at } : {};
  const id = (step) => `agy-step-${step}`;
  if (record.type === 'USER_INPUT') {
    const text = antigravityPrompt(record.content);
    return text === '' ? null : { ...base, type: 'user', message: { role: 'user', content: text } };
  }
  if (record.type === 'PLANNER_RESPONSE') {
    const blocks = [];
    const text = stringField(record.content);
    if (text !== '') blocks.push({ type: 'text', text });
    const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
    calls.forEach((call, i) => {
      const name = antigravityToolName(call?.name);
      if (name === '') return;
      blocks.push({
        type: 'tool_use',
        id: id(record.step_index + 1 + i),
        name,
        input: antigravityToolInputAsClaude(name, call.args, ''),
      });
    });
    return blocks.length === 0 ? null : { ...base, type: 'assistant', message: { role: 'assistant', content: blocks } };
  }
  if (record.type === 'GENERIC') {
    const failed = record.status !== 'DONE' || (typeof record.exit_code === 'number' && record.exit_code !== 0);
    const result = { type: 'tool_result', tool_use_id: id(record.step_index), content: stringField(record.content) };
    if (failed) result.is_error = true;
    return { ...base, type: 'user', message: { role: 'user', content: [result] } };
  }
  if (record.type === 'SYSTEM_MESSAGE' && HARBOR_BLOCK.test(stringField(record.content))) {
    return { ...base, type: 'attachment', attachment: { type: 'hook_additional_context', content: [record.content] } };
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Gemini CLI's transcript (`~/.gemini/tmp/<project>/chats/session-*.jsonl`, the payload's
// `transcript_path`). A metadata line first, then one line per message, `{id, timestamp,
// type: "user" | "gemini" | "info" | "error" | "warning", content, toolCalls?}`, plus
// `{$set}` and `{$rewindTo}` lines. A message is written again, whole and under the same
// `id`, each time Gemini adds to it (tool calls, token counts), so a reader here can see one
// assistant turn more than once; every reader here asks "did it happen", which a repeat
// does not change. Read off `ChatRecordingService` (v0.40 to 0.72).

const GEMINI_MESSAGE_TYPES = new Set(['user', 'gemini', 'info', 'error', 'warning']);

/** A Gemini message line: an `id`, one of its types, and none of Claude's or Copilot's keys. */
function isGeminiRecord(entry) {
  return (
    entry !== null &&
    typeof entry === 'object' &&
    typeof entry.id === 'string' &&
    typeof entry.type === 'string' &&
    GEMINI_MESSAGE_TYPES.has(entry.type) &&
    entry.message === undefined &&
    entry.uuid === undefined &&
    entry.data === undefined
  );
}

/** Gemini's `content`, a string or a list of parts, as the text in it. */
function geminiText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : stringField(part?.text)))
    .filter((text) => text !== '')
    .join('\n');
}

/**
 * One Gemini message as the Claude Code record that says the same thing, or `null` for one
 * no reader here asks about (`info`, `error`, `warning`). Exported for the tests.
 */
export function geminiRecordAsClaude(record) {
  if (!isGeminiRecord(record)) return null;
  const base = typeof record.timestamp === 'string' ? { timestamp: record.timestamp } : {};
  if (record.type === 'user') {
    const text = geminiText(record.content);
    return text === '' ? null : { ...base, type: 'user', message: { role: 'user', content: text } };
  }
  if (record.type !== 'gemini') return null;
  const blocks = [];
  const text = geminiText(record.content);
  if (text !== '') blocks.push({ type: 'text', text });
  for (const call of Array.isArray(record.toolCalls) ? record.toolCalls : []) {
    const raw = stringField(call?.name);
    if (raw === '' || typeof call?.id !== 'string') continue;
    const name = Object.hasOwn(GEMINI_TOOL_NAMES, raw) ? GEMINI_TOOL_NAMES[raw] : raw;
    const args = call.args !== null && typeof call.args === 'object' ? call.args : {};
    const path = stringField(args.file_path) || stringField(args.absolute_path);
    blocks.push({ type: 'tool_use', id: call.id, name, input: path === '' ? args : { ...args, file_path: path } });
    const result = geminiToolResult(call);
    if (result !== null) blocks.push(result);
  }
  return blocks.length === 0 ? null : { ...base, type: 'assistant', message: { role: 'assistant', content: blocks } };
}

/** The states Gemini leaves a tool call in once it is over (`CoreToolCallStatus`). */
const GEMINI_CALL_DONE = new Set(['success', 'error', 'cancelled']);

/**
 * A finished Gemini tool call's result, as Claude's `tool_result` for it, or null while it
 * is still running. Gemini keeps the result on the call itself, in the same message
 * (`result: [{ functionResponse: { response: { output } | { error } } }]`), so the block
 * rides in that message too: every reader here pairs a result with its call by id, not by
 * which message holds it. Without it a `harbor_record_learning` call never came back, and
 * every Gemini capture pass read as rejected and was asked again.
 *
 * @param {{ id: string, status?: unknown, result?: unknown }} call
 * @returns {{ type: 'tool_result', tool_use_id: string, content: string, is_error?: true } | null}
 */
function geminiToolResult(call) {
  if (typeof call.status !== 'string' || !GEMINI_CALL_DONE.has(call.status)) return null;
  const parts = Array.isArray(call.result) ? call.result : [];
  const texts = [];
  let errored = call.status !== 'success';
  for (const part of parts) {
    const response = part?.functionResponse?.response;
    if (response === null || typeof response !== 'object') continue;
    const output = stringField(response.output);
    if (output !== '') texts.push(output);
    const error = typeof response.error === 'string' ? response.error : stringField(response.error?.message);
    if (error !== '') {
      texts.push(error);
      errored = true;
    }
  }
  const block = { type: 'tool_result', tool_use_id: call.id, content: texts.join('\n') };
  return errored ? { ...block, is_error: true } : block;
}

/**
 * Did a file inside the repo actually change while this session was alive?
 *
 * Ground truth for the indirect arm. Candidates come from `git status`, never a directory
 * walk: git respects `.gitignore`, answers in one bounded call, and cannot wander into a
 * `node_modules`. Anything dirty or untracked is kept only if its mtime lands inside the window,
 * because a file already dirty before this session is a property of the checkout, not of it.
 *
 * @param {string} root repo root, from `gitRoot`.
 * @param {number} sinceMs epoch ms; changes at or after this count.
 * @returns {boolean}
 */
export function repoFileChangedSince(root, sinceMs) {
  if (typeof root !== 'string' || root === '') return false;
  if (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs)) return false;
  let out;
  try {
    out = execFileSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=all'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch {
    return false; // no git, or a tree too large to answer in time → stay silent
  }
  for (const line of out.split('\n')) {
    if (line.length < 4) continue;
    // `XY <path>`, and for renames `XY <old> -> <new>`. The new name is ours.
    let rel = line.slice(3);
    const arrow = rel.indexOf(' -> ');
    if (arrow !== -1) rel = rel.slice(arrow + 4);
    if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
    if (rel === '') continue;
    const full = join(root, rel);
    if (GENERATED_PATH_SEGMENTS.some((seg) => `/${rel}`.includes(seg))) continue;
    try {
      if (statSync(full).mtimeMs >= sinceMs) return true;
    } catch {
      continue; // vanished between `status` and `stat` - not evidence either way
    }
  }
  return false;
}

/**
 * The substance gate: did this session do real work inside this repo?
 *
 * Either an edit block naming a path inside the repo, or both a writing shell command
 * (attribution) and a repo file that changed while the session was alive (truth).
 *
 * @param {string} transcriptPath
 * @param {string} root repo root.
 * @param {string} cwd
 * @param {number} [sinceMs] window start, passed by a re-armed latch; defaults to the whole transcript.
 * @returns {boolean}
 */
export function sessionDidRepoWork(transcriptPath, root, cwd, sinceMs) {
  if (sessionEditedRepoFiles(transcriptPath, root, cwd, sinceMs)) return true;
  if (!sessionRanWritingCommand(transcriptPath, sinceMs)) return false;
  const since = typeof sinceMs === 'number' ? sinceMs : transcriptStartedAt(transcriptPath);
  if (since === null) return false;
  return repoFileChangedSince(root, since);
}

/**
 * When did this conversation begin?
 *
 * The transcript file is created with the session, so its birthtime IS the window
 * start - no extra state, and it survives the marker being absent. On a
 * `--continue`d session the transcript is APPENDED to, so the window covers the
 * whole conversation rather than the latest leg. That is the safe direction: a
 * wider window can only admit work the same conversation did.
 *
 * @param {string} transcriptPath
 * @returns {number|null} epoch ms, or null when unreadable.
 */
function transcriptStartedAt(transcriptPath) {
  if (typeof transcriptPath !== 'string' || transcriptPath === '') return null;
  try {
    const s = statSync(transcriptPath);
    // `birthtimeMs` is 0 on filesystems that do not record it - fall back to
    // mtime, which on a never-appended transcript is the same instant.
    return s.birthtimeMs > 0 ? s.birthtimeMs : s.mtimeMs;
  } catch {
    return null;
  }
}

/**
 * How many messages from the person make a leg substantive with no repo work at all. Five or
 * more usually holds a decision or preference worth keeping; three or four is mostly short
 * confirmations.
 */
export const CONVERSATION_PROMPTS = 5;

/**
 * What the person typed in this record, or `null` when it is not their message.
 *
 * The same skips the correction hint makes (meta, sidechain, compaction summary,
 * tool results, host lines), plus Claude Code's own provenance where it writes
 * it: `promptSource: "system"` and an `origin.kind` other than `human` are a
 * background task finishing or a peer reporting back, which a session can hold
 * dozens of while the person says nothing.
 *
 * A message the person sent while the agent worked, which Claude Code records as a
 * `queued_command` attachment, is theirs too (`steeredEntry`).
 *
 * @param {unknown} record one parsed transcript record.
 * @returns {string|null}
 */
export function personPrompt(record) {
  const entry = steeredEntry(record) ?? record;
  if (entry?.isMeta === true || entry?.isSidechain === true || entry?.isCompactSummary === true) return null;
  if (entry?.promptSource === 'system') return null;
  const kind = entry?.origin?.kind;
  if (typeof kind === 'string' && kind !== 'human') return null;
  const message = normalizeEntry(entry);
  if (!message || message.role !== 'user') return null;
  if (message.blocks.some((b) => b?.type === 'tool_result')) return null;
  const said = typedText(message.blocks);
  // A slash command (`/compact`, `/compact keep the API notes`) is typed, but an order to the host.
  if (said === '' || isHostLine(said) || isHostCommand(said)) return null;
  return said;
}

/**
 * Did the person hold a conversation in this leg, repo work or not?
 *
 * The repo arms are blind to a session whose work is not code (outreach copy, a film), so a leg
 * where the person said this much is the substance. Counts `CONVERSATION_PROMPTS` messages and
 * stops reading there; a message repeated back to back counts once (Claude Code can write one
 * queued prompt twice). Windowed by `sinceMs` as the repo arms are.
 *
 * @param {string} transcriptPath
 * @param {number} [sinceMs] window start; defaults to the whole transcript.
 * @returns {boolean}
 */
export function sessionHeldConversation(transcriptPath, sinceMs) {
  let count = 0;
  let last = null;
  for (const entry of transcriptEntries(transcriptPath)) {
    if (!entryWithinWindow(entry, sinceMs)) continue;
    const said = personPrompt(entry);
    if (said === null || said === last) continue;
    last = said;
    count += 1;
    if (count >= CONVERSATION_PROMPTS) return true;
  }
  return false;
}
