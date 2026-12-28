// Which agent host runs the hook, and its input in Claude Code's shape: Codex,
// Cursor, Copilot and Devin payloads, tool names and file paths.
// Node built-ins only, like every hook module, and nothing here may throw to the hook.

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { jsoncAsJson } from './_credentials.mjs';
import { HARBOR_DIR, HARBOR_HOME_IS_OWN, HOME, readJsonFile } from './_home.mjs';
import { gitRoot } from './_origin.mjs';
import { homeNow } from './_os-path.mjs';
import { resolve as resolveCommand } from './_resolve-command.mjs';
import { isSecretFile } from './_session-read.mjs';
import { COPILOT_TOOL_NAMES } from './_transcript.mjs';

/**
 * The workspace-scoped MCP bearer Harbor wrote into the agent's settings, as the
 * full `Authorization` header value (`Bearer <jwt>`), or null when not installed.
 *
 * Claude wins when both Claude and Codex configs exist (the `??` is load-bearing).
 * That is a fallback order, not agent detection: each agent has its own bearer and
 * connection row, and this line decides which credential a Codex session sends,
 * which provider a 401 heals, and which file the healed value is written to.
 * Cursor is the exception: its payload carries `cursor_version`, so `adoptHookInput`
 * sets a hint and `readActiveCredential` prefers Cursor's own bearer.
 */
/**
 * Which agent this process is running under, learned from the payload.
 *
 * Claude Code and Codex send nothing that names them, so for those the file order
 * in `readActiveCredential` is the answer. Cursor stamps `cursor_version` on every
 * hook payload, including ones it picks up from Claude's settings file.
 *
 * Module-level because `readAuthHeader()` is called with no arguments from many
 * sites, and a hook process handles exactly one event.
 */
let agentHint = null;

/** `'cursor' | 'copilot' | 'gemini' | 'opencode' | 'antigravity' | null`: what `adoptHookInput` last learned. */
export function hookAgent() {
  return agentHint;
}

/**
 * Whether this hook process was spawned by Harbor's own Gemini CLI entry. The entries
 * `providers/gemini.ts` writes into `~/.gemini/settings.json` carry
 * `env: {HARBOR_HOST_AGENT: "gemini"}`, which Gemini hands to the process (hookRunner
 * spreads `hookConfig.env` last). Read at call time, for the tests.
 */
export function hostIsGemini() {
  return process.env[COPILOT_HOST_ENV] === 'gemini';
}

/**
 * Gemini CLI's folder: `$GEMINI_CLI_HOME/.gemini`, else `~/.gemini`. Gemini resolves its home
 * the same way and the hook inherits its environment. Read at call time, for the tests.
 * KEEP IN SYNC with `resolveGeminiPaths` in `src/providers/gemini-paths.ts`.
 */
export function geminiDir() {
  const fromEnv = process.env.GEMINI_CLI_HOME;
  return join(typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv : HOME, '.gemini');
}

/** Gemini CLI's own numbers (core `tokenLimits.ts`, `chatCompressionService.ts`, v0.72). */
const GEMINI_DEFAULT_COMPRESSION_THRESHOLD = 0.5;
const GEMINI_TOKEN_LIMIT = 1048576;
const GEMMA_TOKEN_LIMIT = 256000;
/** How much of the chat file's end is read for the last answer's token count. */
const GEMINI_TRANSCRIPT_TAIL_BYTES = 256 * 1024;

/** A Gemini settings file's `model.compressionThreshold`, or undefined. */
function geminiThresholdIn(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))?.model?.compressionThreshold;
    return typeof value === 'number' && value > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The last model answer's prompt size and model, read off the end of Gemini's chat file. */
function geminiLastPromptTokens(transcriptPath) {
  if (typeof transcriptPath !== 'string' || transcriptPath === '') return null;
  let fd;
  try {
    const size = statSync(transcriptPath).size;
    const length = Math.min(size, GEMINI_TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fd = openSync(transcriptPath, 'r');
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    for (let at = lines.length - 1; at >= 0; at -= 1) {
      let row;
      try {
        row = JSON.parse(lines[at]);
      } catch {
        continue;
      }
      const input = row?.tokens?.input;
      if (row?.type === 'gemini' && typeof input === 'number') {
        return { tokens: input, model: typeof row.model === 'string' ? row.model : '' };
      }
    }
    // No answer yet (a session's first check): Gemini has no count either and estimates
    // the chat's size, about four characters a token, so the file's size stands in.
    return { tokens: Math.ceil(size / 4), model: '' };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Whether Gemini CLI's `PreCompress` is a compression or only a check. Gemini fires it
 * before EVERY automatic check, on every turn, and most checks end in no compression
 * (`ChatCompressionService.compress` returns NOOP under the threshold). Latching on each
 * one re-served the whole bundle on every prompt and told the agent its context was
 * compacted when it was not. So an automatic check counts only when the last prompt was
 * over Gemini's own line: `model.compressionThreshold` (the repo's settings, then the
 * person's, then 0.5) times the model's window. A manual `/compress` always compresses.
 * Anything unreadable counts: a bundle served twice is cheaper than one lost.
 */
export function geminiWillCompress(input, cwd, dir = geminiDir()) {
  if (input?.trigger !== 'auto') return true;
  const last = geminiLastPromptTokens(input?.transcript_path);
  if (last === null) return true;
  const threshold =
    (typeof cwd === 'string' && cwd !== '' ? geminiThresholdIn(join(cwd, '.gemini', 'settings.json')) : undefined) ??
    geminiThresholdIn(join(dir, 'settings.json')) ??
    GEMINI_DEFAULT_COMPRESSION_THRESHOLD;
  const limit = /gemma/i.test(last.model) ? GEMMA_TOKEN_LIMIT : GEMINI_TOKEN_LIMIT;
  return last.tokens >= threshold * limit;
}

/**
 * Whether this hook process was spawned by Harbor's own Antigravity CLI (`agy`) hook. agy
 * hands a handler no `env`, so every command `providers/antigravity.ts` writes into
 * `~/.gemini/config/hooks.json` starts `HARBOR_HOST_AGENT=antigravity`. Read at call time,
 * for the tests.
 */
export function hostIsAntigravity() {
  return process.env[COPILOT_HOST_ENV] === 'antigravity';
}

/**
 * Whether this hook process was spawned by Harbor's OpenCode plugin, which sets
 * `HARBOR_HOST_AGENT=opencode` on every script it runs and hands it a payload already in
 * Claude Code's shape.
 */
export function hostIsOpenCode() {
  return process.env[COPILOT_HOST_ENV] === 'opencode';
}

/**
 * The variable Harbor's own Copilot hook entries set.
 *
 * Copilot sends Claude Code's payload field for field, with nothing that says
 * "Copilot", so Harbor names it: every entry `providers/copilot.ts` writes into
 * `$COPILOT_HOME/hooks/harbor.json` carries `env: {HARBOR_HOST_AGENT: "copilot"}`,
 * and Copilot hands that `env` to the hook it spawns.
 *
 * Only Harbor's own entry sets it, so it cannot leak into the agent's shell.
 * Keep in sync with `COPILOT_HOST_ENV` in `src/providers/copilot.ts`.
 */
export const COPILOT_HOST_ENV = 'HARBOR_HOST_AGENT';

/** Whether this hook process was spawned by Copilot. Read at call time, for the tests. */
export function hostIsCopilot() {
  return process.env[COPILOT_HOST_ENV] === 'copilot';
}

/**
 * Copilot's config directory: `COPILOT_HOME`, else `~/.copilot`. Read at call time,
 * because a test that moves it after import must move it here too.
 *
 * Copilot honours `COPILOT_HOME` and the hook inherits its environment, so the value
 * Copilot resolved is the value read here. Keep in sync with `resolveCopilotPaths`
 * in `src/providers/copilot.ts`.
 */
export function copilotDir() {
  const fromEnv = process.env.COPILOT_HOME;
  return typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv : join(HOME, '.copilot');
}

/**
 * Where Copilot keeps a session's transcript: `<copilotDir>/session-state/<id>/events.jsonl`.
 * Measured on 1.0.98, where the one event that sends a path at all (`Stop`) sends this
 * one. `''` for an id that could climb out of the folder.
 */
export function copilotTranscriptPath(sessionId) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(sessionId)) return '';
  return join(copilotDir(), 'session-state', sessionId, 'events.jsonl');
}

/**
 * The one place a hook payload is normalised.
 *
 * Cursor sends `workspace_roots: [path]`, not `cwd`. Every call site treats an
 * empty `cwd` as "nothing to do" and exits 0, so a per-site patch that missed one
 * would silently no-op under Cursor. Repo detection, the allowlist gate and the
 * capture net all depend on this value.
 *
 * It also canonicalises event and tool names into Claude's spelling (`postToolUse`
 * to `PostToolUse`, Cursor's `Shell` to `Bash`), so downstream comparisons need
 * only one vocabulary.
 */
/** The payload's `transcript_path`, kept for `hostAgentName`. */
let adoptedTranscriptPath = '';

/**
 * The agent this hook runs under, for the server's "it already read that
 * file" skip: `'cursor' | 'codex' | 'claude' | null`.
 *
 * A wrong answer hides a rule, so it answers only from proof: naming Claude for a Codex
 * session would hide CLAUDE.md rules Codex never read. Cursor stamps its payload; Codex and
 * Claude Code do not, but each writes its transcript in its own layout (Codex
 * `.../sessions/YYYY/MM/DD/rollout-*.jsonl`, Claude Code `.../projects/<slug>/<uuid>.jsonl`).
 * Anything else is `null` and nothing is skipped. `'copilot'` under Harbor's own Copilot
 * entries (`hostIsCopilot`); the server skips nothing for it, the safe direction.
 */
export function hostAgentName() {
  if (agentHint === 'cursor') return 'cursor';
  if (agentHint === 'copilot') return 'copilot';
  if (agentHint === 'gemini') return 'gemini';
  if (agentHint === 'opencode') return 'opencode';
  if (agentHint === 'antigravity') return 'antigravity';
  const path = adoptedTranscriptPath;
  if (/[\\/]sessions[\\/](?:.+[\\/])?rollout-[^\\/]*\.jsonl$/.test(path)) return 'codex';
  if (/[\\/]projects[\\/][^\\/]+[\\/][0-9a-f-]{36}\.jsonl$/i.test(path)) return 'claude';
  return null;
}

/** A string field, or `''`. */
export function stringField(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * Where VS Code's agent mode keeps a session's transcript:
 * `…/workspaceStorage/<hash>/GitHub.copilot-chat/transcripts/<id>.jsonl` (VS Code 1.142.0,
 * Copilot Chat 0.70.0, on every hook event). Claude Code's is `~/.claude/projects/…`, so a
 * `claude` started in VS Code's terminal never matches.
 */
const VSCODE_TRANSCRIPT = /[\\/][^\\/]*copilot-chat[\\/]transcripts[\\/][^\\/]+\.jsonl$/i;

/** Whether this transcript path is one VS Code's agent mode wrote. */
export function isVsCodeTranscript(path) {
  return typeof path === 'string' && VSCODE_TRANSCRIPT.test(path);
}

/**
 * VS Code running Harbor's Claude Code hooks beside its Copilot ones.
 *
 * VS Code's agent mode always runs `~/.copilot/hooks/*.json`, Harbor's file included, and
 * also runs Claude's settings hooks when `chat.useClaudeHooks` is on. Both copies would
 * then recall, report and ask for a capture on every turn.
 *
 * The Claude copy stands down, and only when the Copilot copy is there to run: it does not
 * know it is in VS Code, and VS Code ignores a top-level Stop block. The tell is the
 * transcript path VS Code sends on every event. Keep in sync with `HOOKS_FILE_NAME` in
 * `src/providers/copilot.ts`.
 */
function claudeCopyUnderVsCode(transcriptPath) {
  return isVsCodeTranscript(transcriptPath) && existsSync(join(copilotDir(), 'hooks', 'harbor.json'));
}

export function adoptHookInput(input) {
  const copilot = hostIsCopilot();
  agentHint =
    typeof input?.cursor_version === 'string' && input.cursor_version !== ''
      ? 'cursor'
      : copilot
        ? 'copilot'
        : hostIsGemini()
          ? 'gemini'
          : hostIsOpenCode()
            ? 'opencode'
            : hostIsAntigravity()
              ? 'antigravity'
              : null;
  if (agentHint === 'gemini') {
    adoptGeminiInput(input);
    speakGemini();
  }
  if (agentHint === 'antigravity') {
    adoptAntigravityInput(input);
    speakAntigravity();
  }
  adoptedCwd = hookCwd(input);
  let event = canonicalEvent(input?.hook_event_name);
  let sessionId = stringField(input?.session_id);
  let transcriptPath = stringField(input?.transcript_path);
  if (!copilot && claudeCopyUnderVsCode(transcriptPath)) {
    agentHint = null;
    adoptedCwd = '';
    adoptedTranscriptPath = '';
    return {
      agent: null,
      sessionId: '',
      cwd: '',
      event: '',
      toolName: '',
      transcriptPath: '',
      lastAssistantMessage: '',
      agentId: '',
      standDown: true,
    };
  }
    // Copilot's three departures from Claude's payload. Everything else it sends is Claude
    // Code's shape already, which is why this is a branch and not a provider.
  const agentId = copilot ? stringField(input?.agent_id) || stringField(input?.agentId) : '';
  if (copilot) {
    // 1. `SubagentStart` alone arrives in camelCase and with no `hook_event_name`:
    //    `{sessionId, transcriptPath, agentName, agent_id, agent_type, parent_agent_id}`.
    //    Its `sessionId` is the PARENT's, the same contract `_subagent.mjs` reads off
    //    Claude Code and Codex, so it is taken as the session.
    if (event === '' && typeof input?.agentName === 'string' && agentId !== '') {
      event = 'SubagentStart';
    }
    if (sessionId === '') sessionId = stringField(input?.sessionId);
    if (transcriptPath === '') transcriptPath = stringField(input?.transcriptPath);
        // 2. A subagent's own events carry its id as `session_id`, with the parent's in
        //    `parent_agent_id`. Every ledger here is keyed on the parent's id, so a subagent
        //    read as its own session would open a second row and be served a second turn-1
        //    bundle; the parent's id stands in. One level only. A subagent's turn end (`Stop`)
        //    is not the session stopping, so capture must not ask a subagent to record.
    if (agentId !== '' && event !== 'SubagentStart') {
      sessionId = stringField(input?.parent_agent_id) || stringField(input?.parentAgentId) || sessionId;
      if (event === 'Stop') event = 'SubagentStop';
    }
    // 3. Only `Stop` sends a transcript path. Every other event's is where Copilot keeps
    //    the session's log (`copilotTranscriptPath`), taken only when it is there: the
    //    marker, the report and the prompt-time readers all need it, and a guess at a
    //    file that does not exist would be read as a session with nothing in it.
    if (transcriptPath === '' && sessionId !== '') {
      const derived = copilotTranscriptPath(sessionId);
      if (derived !== '' && existsSync(derived)) transcriptPath = derived;
    }
    adoptCopilotToolInput(input, canonicalTool(input?.tool_name), adoptedCwd, event);
  }
  let toolName = canonicalTool(input?.tool_name);
  if (!copilot && toolName === 'apply_patch' && isCodexPayload(input) && adoptCodexPatch(input, adoptedCwd)) {
    toolName = 'Edit';
  }
  if (!copilot && toolName === 'Bash' && event === 'PostToolUse' && isCodexPayload(input) && adoptCodexShellRead(input, adoptedCwd)) {
    toolName = 'Read';
  }
  adoptedTranscriptPath = transcriptPath;
  return {
    agent: agentHint,
    sessionId,
    cwd: adoptedCwd,
    event,
    toolName,
    transcriptPath,
    // The turn's final message, as Claude Code and Codex hand it to `Stop`.
    // A host that sends none reads `''`, and the transcript alone is scraped.
    lastAssistantMessage:
      typeof input?.last_assistant_message === 'string'
        ? input.last_assistant_message
        : '',
    // The subagent this event came from, under Copilot only (`''` otherwise). Claude
    // Code fires no prompt event for a subagent; Copilot does, and the prompt hook needs
    // to tell that apart from the person's next turn.
    agentId,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Gemini CLI. Its payload carries Claude Code's field names (`session_id`, `cwd`,
// `transcript_path`, `prompt`, `tool_name`, `tool_input`, `stop_hook_active`) under its own
// event and tool names, and it reads a different answer: a top-level `decision` and
// `reason`, never `hookSpecificOutput.permissionDecision`. Both are translated here, once,
// so no hook script needs a Gemini branch. Read off Gemini CLI's hook runner (v0.40 to 0.72).

/** Gemini's events in Claude's spelling. `SessionStart` and `SessionEnd` are already the same. */
export const GEMINI_EVENTS = {
  BeforeAgent: 'UserPromptSubmit',
  AfterAgent: 'Stop',
  BeforeTool: 'PreToolUse',
  AfterTool: 'PostToolUse',
  PreCompress: 'PreCompact',
};

/** Claude's events back in Gemini's spelling, for `hookSpecificOutput.hookEventName`. */
const GEMINI_EVENT_OF = Object.fromEntries(Object.entries(GEMINI_EVENTS).map(([gemini, claude]) => [claude, gemini]));

/**
 * Gemini's built-in tools that have a Claude name (`packages/core/src/tools/tool-names.ts`).
 * `search_file_content` is the older name of `grep_search`. Anything else keeps its own
 * name and matches no arm, which is the safe direction for a tool Harbor cannot read.
 */
export const GEMINI_TOOL_NAMES = {
  run_shell_command: 'Bash',
  write_file: 'Write',
  replace: 'Edit',
  read_file: 'Read',
  grep_search: 'Grep',
  search_file_content: 'Grep',
  glob: 'Glob',
};

/**
 * An MCP tool in Claude's spelling, `mcp__<server>__<tool>`. Gemini names it
 * `mcp_<server>_<tool>` and sends the two halves apart in `mcp_context`, which is the only
 * safe split: server names carry underscores. With no `mcp_context` the split is at the first
 * underscore after the prefix, and a server with an underscore in its name splits wrong, so its
 * rule does not match (fails open, as Copilot's hyphen split does).
 */
function geminiMcpName(input) {
  const server = stringField(input?.mcp_context?.server_name);
  const tool = stringField(input?.mcp_context?.tool_name);
  if (server !== '' && tool !== '') return `mcp__${server}__${tool}`;
  const raw = stringField(input?.tool_name);
  const match = /^mcp_([^_]+)_(.+)$/.exec(raw);
  return match ? `mcp__${match[1]}__${match[2]}` : '';
}

/**
 * A Gemini file tool's input in Claude's keys. `read_file` once said `absolute_path`, and
 * newer versions take a path relative to the project, so the path is made absolute against
 * the payload's `cwd`: every guardrail and rule lookup compares absolute paths.
 */
function geminiToolInputAsClaude(tool, raw, cwd) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  if (tool !== 'Read' && tool !== 'Write' && tool !== 'Edit') return raw;
  const path = stringField(raw.file_path) || stringField(raw.absolute_path) || stringField(raw.path);
  if (path === '') return raw;
  return { ...raw, file_path: cwd !== '' && !isAbsolute(path) ? resolve(cwd, path) : path };
}

/** Rewrite a Gemini payload into Claude Code's, in place. Exported for the tests. */
export function adoptGeminiInput(input) {
  if (input === null || typeof input !== 'object') return;
  const event = stringField(input.hook_event_name);
  if (Object.hasOwn(GEMINI_EVENTS, event)) input.hook_event_name = GEMINI_EVENTS[event];
  const tool = stringField(input.tool_name);
  if (tool !== '') {
    const mcp = tool.startsWith('mcp_') ? geminiMcpName(input) : '';
    input.tool_name = mcp !== '' ? mcp : Object.hasOwn(GEMINI_TOOL_NAMES, tool) ? GEMINI_TOOL_NAMES[tool] : tool;
    input.tool_input = geminiToolInputAsClaude(input.tool_name, input.tool_input, stringField(input.cwd));
  }
  // `AfterAgent` hands over the turn's answer, which Claude's `Stop` calls this.
  if (typeof input.prompt_response === 'string' && typeof input.last_assistant_message !== 'string') {
    input.last_assistant_message = input.prompt_response;
  }
}

/**
 * One Claude-shaped hook answer in Gemini's shape. Exported for the tests.
 *
 * `permissionDecision` becomes the top-level `decision`: Gemini blocks on `deny` (or
 * `block`) and asks the person on `ask`, and reads nothing inside `hookSpecificOutput` but
 * `additionalContext`. `allow` is dropped: in Gemini it would skip the person's own
 * confirmation, which Claude's never does. A top-level `block` (Claude's `Stop`) is already
 * Gemini's: on `AfterAgent` it runs one more turn with the reason as the prompt.
 */
export function asGeminiOutput(out) {
  if (out === null || typeof out !== 'object' || Array.isArray(out)) return out;
  const specific = out.hookSpecificOutput;
  if (specific === null || typeof specific !== 'object' || Array.isArray(specific)) return out;
  const { hookEventName, permissionDecision, permissionDecisionReason, ...rest } = specific;
  const result = { ...out };
  if (permissionDecision === 'deny' || permissionDecision === 'ask') {
    result.decision = permissionDecision;
    result.reason = stringField(permissionDecisionReason) || stringField(out.reason);
  }
  if (Object.keys(rest).length === 0) {
    delete result.hookSpecificOutput;
  } else {
    const named = typeof hookEventName === 'string' ? GEMINI_EVENT_OF[hookEventName] ?? hookEventName : undefined;
    result.hookSpecificOutput = named === undefined ? rest : { hookEventName: named, ...rest };
  }
  return result;
}

let speakingGemini = false;

/**
 * Translate every answer this process writes into Gemini's shape (`asGeminiOutput`).
 *
 * At the one seam every hook writes through, stdout, rather than at each of the dozen
 * places an answer is built: one missed site would be a guardrail Gemini silently ignores,
 * since a `permissionDecision` it does not read lets the tool run. Only a write that is one
 * JSON object is touched; anything else goes out as it came.
 */
function speakGemini() {
  if (speakingGemini) return;
  speakingGemini = true;
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    if (typeof chunk === 'string' && chunk.trimStart().startsWith('{')) {
      try {
        return write(JSON.stringify(asGeminiOutput(JSON.parse(chunk))), ...rest);
      } catch {
        // Not one JSON value: it goes out unchanged.
      }
    }
    return write(chunk, ...rest);
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Antigravity CLI (`agy` 1.5.31), read off the hooks reference agy installs with itself
// (`antigravity-cli/builtin/skills/agy-customizations/docs/hooks.md`). Its payload is
// camelCase (`conversationId`, `transcriptPath`, `hookEventName`, `toolCall: {id, name,
// args}`), its events are its own, and it parses each event's answer strictly: one key it
// does not know voids the whole answer, and the hook fails open. So every answer is built
// here, per event, from Claude Code's, and nothing else reaches agy's stdout.

/**
 * agy's events, in Claude Code's names. `PreInvocation` fires before EVERY model call in a
 * turn; only the first (`invocationNum` 0) is the person's prompt.
 */
export const ANTIGRAVITY_EVENTS = {
  SessionStart: 'SessionStart',
  PreInvocation: 'UserPromptSubmit',
  PreToolUse: 'PreToolUse',
  PostToolUse: 'PostToolUse',
  Stop: 'Stop',
};

/**
 * agy's tool names that have a Claude name: the model's tool names (its transcripts, and
 * `ANTIGRAVITY_TOOL_NAME` in `desktop/src/runners/antigravity.ts`, read off real runs) and the
 * step-type names its hooks reference matches on ("lowercasing the step type and removing the
 * `CORTEX_STEP_TYPE_` prefix", read off the agy 1.5.31 binary). A name in neither is judged by
 * its arguments (`antigravityToolByShape`), so no tool skips the rules for being new.
 */
export const ANTIGRAVITY_TOOL_NAMES = {
  run_command: 'Bash',
  shell_exec: 'Bash',
  send_command_input: 'Bash',
  read_file: 'Read',
  view_file: 'Read',
  view_file_outline: 'Read',
  view_code_item: 'Read',
  view_content_chunk: 'Read',
  read_notebook: 'Read',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  sed_file: 'Edit',
  code_action: 'Edit',
  file_change: 'Edit',
  edit_notebook: 'Edit',
  write_file: 'Write',
  write_to_file: 'Write',
  write_blob: 'Write',
  list_dir: 'LS',
  list_directory: 'LS',
  find_by_name: 'Glob',
  find: 'Glob',
  grep_search: 'Grep',
  search_web: 'WebSearch',
  read_url_content: 'WebFetch',
  invoke_subagent: 'Agent',
};

/**
 * The argument names agy gives a file. A call that names two different files by two of them
 * is refused (`antigravityToolOf`): the rules would judge one and agy could write the other.
 */
const ANTIGRAVITY_PATH_KEYS = ['Path', 'AbsolutePath', 'TargetFile', 'FilePath', 'File', 'DirectoryPath'];
/** The argument names that carry a whole file's new text, refused the same way when they differ. */
const ANTIGRAVITY_CONTENT_KEYS = ['Content', 'CodeContent'];

/**
 * The one argument each of agy's shell tools runs: `run_command` its `CommandLine`,
 * `send_command_input` the `Input` it types into a running command. A tool not listed here
 * (`shell_exec`, an unnamed one) runs whichever command argument it carries, so all of them
 * must say the same.
 */
const ANTIGRAVITY_COMMAND_FIELD = { run_command: 'CommandLine', send_command_input: 'Input' };

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * What an unnamed tool does, by its arguments, deny-by-default: a command line is a shell
 * call, and any call that names a file is a write to it (`Write` when it carries the whole
 * text, else `Edit`), so a file rule judges it. `''` when it names neither.
 */
function antigravityToolByShape(args) {
  if (!isRecord(args)) return '';
  if (ANTIGRAVITY_COMMAND_KEYS.some((key) => key in args)) return 'Bash';
  const named = ANTIGRAVITY_PATH_KEYS.some((key) => stringField(antigravityArg(args[key])) !== '');
  if (!named) return '';
  return ANTIGRAVITY_CONTENT_KEYS.some((key) => key in args) ? 'Write' : 'Edit';
}

/**
 * The argument names that carry shell text: a command line, or the text `send_command_input`
 * types into a running one.
 */
const ANTIGRAVITY_COMMAND_KEYS = ['CommandLine', 'Command', 'Input', 'Text', 'InputText'];

/**
 * The names agy calls every MCP tool through: its `CORTEX_STEP_TYPE_MCP_TOOL` step (`mcp_tool`,
 * the name its hooks match on), and `call_mcp_tool`, the tool `agy acp` loads MCP tools lazily
 * with (`serverName`/`toolName`, read off the agy 1.5.31 binary). Only under these does an
 * argument say which server is called, since there it is what agy dispatches on.
 */
const ANTIGRAVITY_MCP_DISPATCHERS = new Set(['mcp_tool', 'call_mcp_tool']);

/** The server names one agy `mcp_config.json` declares (JSONC, as agy reads it), or none. */
function mcpServersIn(file) {
  try {
    const servers = JSON.parse(jsoncAsJson(readFileSync(file, 'utf8')))?.mcpServers;
    return isRecord(servers) ? Object.keys(servers) : [];
  } catch {
    return [];
  }
}

/** The plugin folders under `dir`, each `[name, folder]`, or none. */
function pluginFolders(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => [entry.name, join(dir, entry.name)]);
  } catch {
    return [];
  }
}

/**
 * agy's user-level MCP config files under the current HOME, the only ones Harbor trusts to
 * name servers: `config/mcp_config.json`, the file agy used before it moved that one
 * (`antigravity-cli/`), and each installed plugin's own (`config/plugins/<plugin>/`), each
 * `[file, plugin or '']`. A workspace's `.agents/plugins/` is never read: the repo, or the
 * agent, writes those, and a name there could change which server a call is judged as.
 */
export function antigravityMcpConfigFiles() {
  const home = homeNow() || HOME;
  if (home === '') return [];
  const gemini = join(home, '.gemini');
  const files = [
    [join(gemini, 'config', 'mcp_config.json'), ''],
    [join(gemini, 'antigravity-cli', 'mcp_config.json'), ''],
  ];
  for (const [plugin, folder] of pluginFolders(join(gemini, 'config', 'plugins'))) files.push([join(folder, 'mcp_config.json'), plugin]);
  return files;
}

/**
 * Every MCP server name agy can call, from `antigravityMcpConfigFiles`, read at call time. A
 * plugin's server is named `<plugin>_<server>`, as agy namespaces it.
 */
function antigravityMcpServers() {
  const names = antigravityMcpConfigFiles().flatMap(([file, plugin]) =>
    mcpServersIn(file).map((server) => (plugin === '' ? server : `${plugin}_${server}`))
  );
  return [...new Set(names)];
}

/**
 * The MCP call a dispatcher makes, `mcp__<server>__<tool>`, configured or not, so a rule
 * about that server's tools judges it either way; `''` when the call does not say both.
 */
function antigravityDispatchedMcp(args) {
  const record = isRecord(args) ? args : {};
  const server = agreedText(record, ['serverName', 'ServerName', 'server_name']);
  const tool = agreedText(record, ['toolName', 'ToolName', 'tool_name']);
  if (server.clash || tool.clash) return '';
  return server.value !== '' && tool.value !== '' ? `mcp__${server.value}__${tool.value}` : '';
}

/**
 * The one text `keys` carry in `record` (each decoded as `antigravityArg` does), compared
 * after `same`: `clash` when two of them say different things, since the gate would judge
 * one while the tool may act on the other. Empty values say nothing.
 */
function agreedText(record, keys, same = (value) => value) {
  const said = keys.map((key) => stringField(antigravityArg(record[key]))).filter((value) => value.trim() !== '');
  const distinct = new Set(said.map(same));
  return { value: said[0] ?? '', clash: distinct.size > 1 };
}

/**
 * The MCP call a tool's own name says, `mcp_<server>_<tool>`, for the ONE configured server
 * name it starts with; `''` when none does, and `null` when two do (`git` and `git_hub` both
 * start `mcp_git_hub_merge`): agy's split is not known, so the call is refused rather than
 * judged as either. Arguments are never read here: the model writes them, and only the name
 * is what agy dispatches on.
 */
function antigravityNamedMcp(name, servers) {
  if (!name.startsWith('mcp_')) return '';
  const rest = name.slice('mcp_'.length);
  const known = servers.filter((candidate) => candidate !== '' && rest.startsWith(`${candidate}_`) && rest.length > candidate.length + 1);
  if (known.length > 1) return null;
  return known.length === 0 ? '' : `mcp__${known[0]}__${rest.slice(known[0].length + 1)}`;
}

/**
 * One agy tool call's name in Claude's spelling, and why it cannot be trusted (`''` when it
 * can). In this order: a name agy uses (the table), an MCP dispatcher's server and tool from
 * its arguments, a name that starts with exactly one configured MCP server, then the
 * arguments' shape, so a command or a file always reaches the shell or file rules. Last, an
 * `mcp_<a>_<b>` no configured server owns is split at its first `_`, and anything else keeps
 * its name. A dispatcher whose arguments do not say one server and one tool, and a name two
 * configured servers could own, keep their own name and are unclear.
 */
function antigravityIdentity(raw, args) {
  const name = stringField(raw);
  if (Object.hasOwn(ANTIGRAVITY_TOOL_NAMES, name)) return { name: ANTIGRAVITY_TOOL_NAMES[name], unclear: '' };
  if (ANTIGRAVITY_MCP_DISPATCHERS.has(name)) {
    const dispatched = antigravityDispatchedMcp(args);
    return dispatched !== ''
      ? { name: dispatched, unclear: '' }
      : { name, unclear: 'it does not say which one MCP server and tool it calls' };
  }
  const named = antigravityNamedMcp(name, antigravityMcpServers());
  if (named === null) return { name, unclear: 'its name fits two of your MCP servers, so which one it calls is unclear' };
  if (named !== '') return { name: named, unclear: '' };
  const shaped = antigravityToolByShape(args);
  if (shaped !== '') return { name: shaped, unclear: '' };
  const split = /^mcp_([^_]+)_(.+)$/.exec(name);
  return { name: split ? `mcp__${split[1]}__${split[2]}` : name, unclear: '' };
}

/** One agy tool call's name in Claude's spelling (`antigravityIdentity`). */
export function antigravityToolName(raw, args) {
  return antigravityIdentity(raw, args).name;
}

/**
 * One argument as agy meant it. Its transcript keeps every argument JSON-encoded
 * (`"Path": "\"/a/b.ts\""`); its hook payload shows them plain. Either reads the same here.
 */
function antigravityArg(value) {
  if (typeof value !== 'string' || value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) return value;
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === 'string' ? parsed : value;
  } catch {
    return value;
  }
}

/** `AllowMultiple`, on a call or on one of its edits, as Claude's `replace_all`. */
function replaceAll(source) {
  return source.AllowMultiple === true || source.AllowMultiple === 'true' ? { replace_all: true } : {};
}

/** A 1-based line number agy sends (a number, or one JSON-encoded), or undefined. */
function lineNumber(raw) {
  const value = antigravityArg(raw);
  const number = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof number === 'number' && Number.isInteger(number) && number > 0 ? number : undefined;
}

/**
 * `StartLine`/`EndLine`, where agy places an edit, as `start_line`/`end_line`. One that is
 * given but is no line number becomes `0`, which the file guardrail reads as an unclear place.
 */
function placed(source) {
  const line = (value) => (value === undefined || value === null || value === '' ? undefined : (lineNumber(value) ?? 0));
  const start = line(source.StartLine);
  const end = line(source.EndLine);
  return { ...(start === undefined ? {} : { start_line: start }), ...(end === undefined ? {} : { end_line: end }) };
}

/**
 * One edit row: its target, its replacement, `replace_all`, and its lines when agy gave them.
 * `Target`/`TargetContent` (and the two replacement names) that say different things are
 * noted in `unclear`.
 */
function antigravityEdit(source, unclear) {
  const target = agreedText(source, ['Target', 'TargetContent']);
  const replacement = agreedText(source, ['Replacement', 'ReplacementContent']);
  if (target.clash || replacement.clash) unclear.push('an edit names two different targets or replacements');
  return { old_string: target.value, new_string: replacement.value, ...replaceAll(source), ...placed(source) };
}

/**
 * A list of edits (`Edits` of `edit_file`, `ReplacementChunks` of `multi_replace_file_content`),
 * a list or the list JSON-encoded, as Claude's `{old_string, new_string, replace_all}` rows,
 * each with its `start_line`/`end_line` when agy placed it. `null` when there is no list; a list
 * Harbor cannot read whole (not JSON, not a list, a row that is not an object) is noted in
 * `unclear`, since agy might apply what Harbor skipped.
 */
function antigravityEdits(value, unclear) {
  if (value === undefined || value === null || value === '') return null;
  let list = value;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      list = null;
    }
  }
  if (!Array.isArray(list) || !list.every(isRecord)) {
    unclear.push('its list of edits could not be read');
    return [];
  }
  return list.map((row) => antigravityEdit(row, unclear));
}

/** The shell text a call runs: its tool's own argument, or the one all its command arguments agree on. */
function antigravityCommand(rawName, args, unclear) {
  const own = ANTIGRAVITY_COMMAND_FIELD[rawName];
  const all = agreedText(args, ANTIGRAVITY_COMMAND_KEYS);
  if (all.clash) unclear.push('it carries two different commands');
  const command = own === undefined ? all.value : stringField(args[own]);
  // Pressing Enter (`"\n"` / `"\r\n"`) or terminating a background command via `send_command_input`
  // has no shell text to inspect; treat it as empty rather than an unreadable command.
  if (rawName === 'send_command_input' && (args.Terminate === true || /^[\r\n]+$/.test(command))) return '';
  if (command.trim() === '') unclear.push('it carries no command Harbor can read');
  return command;
}

/**
 * agy's arguments (`CommandLine`, `Path`/`TargetFile`, `Target`/`Replacement`, `Edits` or
 * `ReplacementChunks`, `Content`/`CodeContent`, `Query`/`SearchPath`, `Prompt`/`Role`/
 * `TypeName`) as Claude's, so the guardrails and the file rules read one vocabulary. Anything
 * not named here is kept as it came.
 *
 * The gate must read what agy acts on, so wherever two arguments could each be the one agy
 * uses (two file names, two texts, two commands, an edit list beside a single edit) and they
 * differ, or the one that matters cannot be read, the reason goes into `unclear` and
 * `antigravityToolOf`'s caller refuses the call.
 *
 * Every edit call keeps each of its edits whole in `edits`, with its own target, replacement
 * and lines, and says `against_original`: agy places every chunk in the file as it was before
 * the call, so the file guardrail checks them that way, not one after another
 * (`contentAfter` in `_file-guardrail.mjs`). `new_string` holds every replacement for the
 * readers that rank on the change; one edit also keeps Claude's `old_string`.
 */
export function antigravityToolInputAsClaude(tool, raw, cwd, rawName = '', unclear = []) {
  if (!isRecord(raw)) {
    if (tool === 'Bash' || tool === 'Write' || tool === 'Edit') unclear.push('its arguments could not be read');
    return raw;
  }
  const args = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, antigravityArg(value)]));
  const named = agreedText(args, ANTIGRAVITY_PATH_KEYS, (value) => againstCwd(value, cwd));
  if (named.clash) unclear.push('it names two different files');
  const path = named.value;
  const file = path === '' ? {} : { file_path: againstCwd(path, cwd) };
  if (tool === 'Bash') return { ...args, command: antigravityCommand(rawName, args, unclear) };
  if (tool === 'Read') return { ...args, ...file };
  if (tool === 'LS') return path === '' ? args : { ...args, ...file, path: againstCwd(path, cwd) };
  if (tool === 'Write' || tool === 'Edit') {
    if (path === '') unclear.push('it names no file Harbor can read');
  }
  if (tool === 'Write') {
    // An empty text counts here: writing nothing is a change too.
    const texts = ANTIGRAVITY_CONTENT_KEYS.map((key) => args[key]).filter((value) => typeof value === 'string');
    if (new Set(texts).size > 1) unclear.push('it carries two different texts for the file');
    return { ...args, ...file, content: texts[0] ?? '' };
  }
  if (tool === 'Edit') {
    const fromEdits = antigravityEdits(args.Edits, unclear);
    const fromChunks = antigravityEdits(args.ReplacementChunks, unclear);
    if (fromEdits !== null && fromChunks !== null) unclear.push('it carries two lists of edits');
    const listed = fromEdits ?? fromChunks;
    const single = ['Target', 'TargetContent', 'Replacement', 'ReplacementContent'].some((key) => key in args);
    if (listed !== null && single) unclear.push('it carries a list of edits and a single edit beside it');
    const edits = listed !== null && listed.length > 0 ? listed : [antigravityEdit(args, unclear)];
    const together = { edits, against_original: true, new_string: edits.map((edit) => edit.new_string).join('\n') };
    return edits.length > 1 ? { ...args, ...file, ...together } : { ...args, ...file, ...together, old_string: edits[0].old_string };
  }
  if (tool === 'Grep') return { ...args, pattern: stringField(args.Query), path: stringField(args.SearchPath) };
  if (tool === 'Glob') return { ...args, pattern: stringField(args.Pattern), path: stringField(args.SearchDirectory) };
  if (tool === 'Agent') {
    return { ...args, prompt: stringField(args.Prompt), description: stringField(args.Role), subagent_type: stringField(args.TypeName) };
  }
  return args;
}

/**
 * One agy call as Claude's tool name and input: `MultiEdit` when one edit call carries
 * several edits, so every edit is judged. `unclear` says why Harbor cannot be sure what the
 * call does (`''` when it can): an MCP dispatcher that does not say one server and one tool,
 * or arguments that disagree with each other (`antigravityToolInputAsClaude`). A hook refuses
 * such a call (`antigravityAnswer`).
 */
export function antigravityToolOf(rawName, givenArgs, cwd) {
  const name = stringField(rawName);
  const rawArgs = argumentsOf(givenArgs);
  const identity = antigravityIdentity(name, rawArgs);
  const named = identity.name;
  const reasons = identity.unclear === '' ? [] : [identity.unclear];
  const input = antigravityToolInputAsClaude(named, rawArgs, cwd, name, reasons);
  const tool = named === 'Edit' && Array.isArray(input?.edits) && input.edits.length > 1 ? 'MultiEdit' : named;
  return { tool, input, unclear: reasons[0] ?? '' };
}

/** A path through its symlinks, or `null` when it does not exist. */
function realPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/**
 * Whether `target` is in the same repo as `workspace` (its git root, by real path), or, for a
 * workspace in no repo, inside the workspace and in no repo of its own.
 */
function sameWorkspaceRepo(workspace, target) {
  if (workspace === '' || target === '') return false;
  const realWorkspace = realPath(workspace);
  const realTarget = realPath(target);
  if (realWorkspace === null || realTarget === null) return false;
  const workspaceRoot = gitRoot(realWorkspace);
  const targetRoot = gitRoot(realTarget);
  if (workspaceRoot !== null) return targetRoot !== null && realPath(targetRoot) === realPath(workspaceRoot);
  return targetRoot === null && (realTarget === realWorkspace || realTarget.startsWith(`${realWorkspace}/`) || realTarget.startsWith(`${realWorkspace}\\`));
}

/** A call's arguments: an object, or one JSON-encoded as a whole. */
function argumentsOf(args) {
  if (typeof args !== 'string') return args;
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

/** The person's words in agy's `<USER_REQUEST>` frame (its transcript), or the text as it came. */
export function antigravityPrompt(text) {
  const raw = stringField(text);
  const inner = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
  return inner ? inner[1] : raw;
}

/** The agy event and conversation this process answers, set by `adoptAntigravityInput`. */
let antigravityEvent = '';
let antigravitySession = '';

/**
 * Why Harbor cannot be sure what this process's tool call does (`antigravityToolOf`), or
 * `''`. The rules would judge one thing while agy did another, so the call is refused.
 */
let antigravityUnclear = '';

/** The refusal for an unclear call, naming why. */
function antigravityUnclearReason(why) {
  return `Harbor refused this call because ${why}, so its guardrails cannot tell what it would do. Call the tool again with one plain value for each argument.`;
}

/**
 * agy's payload in Claude Code's shape, in place. A `PreInvocation` past the turn's first
 * model call keeps its own name and gets no `prompt`, so the recall hook does nothing for it
 * (no second bundle, no second session-row prompt); its answer is only the notes the tool
 * events left (`antigravityAnswer`). `continuationActive` is Claude's `stop_hook_active`: the
 * Stop after a turn Harbor continued lets the agent stop.
 */
export function adoptAntigravityInput(input) {
  if (input === null || typeof input !== 'object') return;
  const event = stringField(input.hookEventName) || stringField(input.hook_event_name);
  antigravityEvent = event;
  const laterCall = event === 'PreInvocation' && typeof input.invocationNum === 'number' && input.invocationNum > 0;
  input.hook_event_name = laterCall ? event : Object.hasOwn(ANTIGRAVITY_EVENTS, event) ? ANTIGRAVITY_EVENTS[event] : event;
  if (typeof input.session_id !== 'string') input.session_id = stringField(input.conversationId);
  antigravitySession = input.session_id;
  if (typeof input.transcript_path !== 'string') input.transcript_path = stringField(input.transcriptPath);
  if (stringField(input.cwd).trim() === '' && Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === 'string') {
    input.cwd = input.workspacePaths[0];
  }
  if (input.hook_event_name === 'UserPromptSubmit' && typeof input.prompt !== 'string') {
    input.prompt = antigravityPrompt(input.lastUserInput);
  }
  const call = input.toolCall;
  if (call !== null && typeof call === 'object' && !Array.isArray(call)) {
    const { tool, input: toolInput, unclear } = antigravityToolOf(call.name, call.args, stringField(input.cwd));
    input.tool_name = tool;
    input.tool_input = toolInput;
    if (typeof call.id === 'string') input.tool_use_id = call.id;
    antigravityUnclear = unclear;
    // A command runs where its `Cwd` says. The agent writes that argument, so it may only move
    // the command within the workspace's own repo, whose rules are the same; anywhere else,
    // whose rules could be looser, the call is refused.
    const runsIn = tool === 'Bash' && isRecord(toolInput) ? stringField(antigravityArg(toolInput.Cwd)).trim() : '';
    if (runsIn !== '') {
      const workspace = stringField(input.cwd);
      const workspaces = Array.isArray(input.workspacePaths)
        ? input.workspacePaths.filter((p) => typeof p === 'string' && p.trim() !== '')
        : [workspace].filter((p) => p !== '');
      const target = againstCwd(runsIn, workspace);
      if (workspaces.some((ws) => sameWorkspaceRepo(ws, target))) input.cwd = target;
      else if (antigravityUnclear === '') antigravityUnclear = "it runs in a folder outside this workspace's repo, whose rules may differ";
    }
  }
  if (event === 'Stop') input.stop_hook_active = input.continuationActive === true;
}

/** Claude's `additionalContext` in any of the spellings Harbor's hooks write, or `''`. */
function contextOf(out) {
  return (
    stringField(out?.hookSpecificOutput?.additionalContext) ||
    stringField(out?.additionalContext) ||
    stringField(out?.additional_context)
  );
}

/**
 * Claude Code's answer as agy's, for one agy event. Only the keys agy documents for that
 * event, since any other voids the answer:
 * - `PreInvocation`/`SessionStart`: `{injectSteps, terminationBehavior}`. Context, and the
 *   `notes` earlier tool events left, go in as system messages; a blocked prompt is an
 *   `errorMessage` step and `terminate`. The person's line (`systemMessage`) is not sent:
 *   `receiptCapable` says no for agy.
 * - `PreToolUse`: `{decision, reason}` for a `deny` or an `ask`, else `{}`. An `allow` is
 *   never sent, since it would skip agy's own permission prompt.
 * - `PostToolUse`: `{}`. It has no context channel (`overwriteResult` replaces the result).
 * - `Stop`: `{decision: "continue", reason}` where Claude would be blocked or handed Stop
 *   context, else `{}`.
 */
export function asAntigravityOutput(out, event, notes = []) {
  const answer = out !== null && typeof out === 'object' && !Array.isArray(out) ? out : {};
  const context = contextOf(answer);
  const blocked = answer.decision === 'block' || answer.decision === 'deny';
  const reason = stringField(answer.reason);
  if (event === 'PreInvocation' || event === 'SessionStart') {
    const steps = [...notes, context]
      .filter((text) => text !== '')
      .map((text) => ({ systemMessage: { systemMessage: text } }));
    if (blocked && reason !== '') steps.push({ errorMessage: { userMessage: reason } });
    return { injectSteps: steps, terminationBehavior: blocked ? 'terminate' : '' };
  }
  if (event === 'PreToolUse') {
    const specific = answer.hookSpecificOutput;
    const decision = stringField(specific?.permissionDecision) || (blocked ? 'deny' : '');
    if (decision !== 'deny' && decision !== 'ask') return {};
    return { decision, reason: stringField(specific?.permissionDecisionReason) || reason };
  }
  if (event === 'Stop') {
    const said = blocked ? reason : context;
    return said === '' ? {} : { decision: 'continue', reason: said };
  }
  return {};
}

/**
 * Where a tool event's context waits for the next model call: agy's tool events cannot hand
 * the model text, and its `PreInvocation` can, before the call that reads the tool's result.
 * One JSON string per line, per conversation.
 */
function antigravityNotesPath(sessionId) {
  if (!/^[A-Za-z0-9-]{1,128}$/.test(sessionId)) return '';
  return join(HARBOR_DIR, 'antigravity-notes', `${sessionId}.jsonl`);
}

function keepAntigravityNote(sessionId, text) {
  const path = antigravityNotesPath(sessionId);
  if (path === '') return;
  try {
    mkdirSync(join(HARBOR_DIR, 'antigravity-notes'), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify(text)}\n`, { mode: 0o600 });
  } catch {
    // A note that cannot be kept is one the agent goes without; the call itself goes on.
  }
}

/** The notes waiting for this conversation, taken (each once), oldest first. */
export function takeAntigravityNotes(sessionId) {
  const path = antigravityNotesPath(sessionId);
  if (path === '') return [];
  // Renamed first, so a tool event writing now starts a new file rather than losing a line.
  const taken = `${path}.${process.pid}`;
  try {
    renameSync(path, taken);
  } catch {
    return [];
  }
  try {
    const notes = [];
    for (const line of readFileSync(taken, 'utf8').split('\n')) {
      try {
        const text = JSON.parse(line);
        if (typeof text === 'string' && text !== '' && !notes.includes(text)) notes.push(text);
      } catch {
        // A torn line is skipped.
      }
    }
    return notes;
  } catch {
    return [];
  } finally {
    try {
      unlinkSync(taken);
    } catch {
      // Already gone.
    }
  }
}

/** This process's answer to agy: tool context kept for later, waiting notes taken now. */
function antigravityAnswer(out) {
  const event = antigravityEvent;
  if (event === 'PreToolUse' && antigravityUnclear !== '') {
    return { decision: 'deny', reason: antigravityUnclearReason(antigravityUnclear) };
  }
  if (event === 'PreToolUse' || event === 'PostToolUse') {
    const context = contextOf(out);
    if (context !== '') keepAntigravityNote(antigravitySession, context);
  }
  const notes = event === 'PreInvocation' || event === 'SessionStart' ? takeAntigravityNotes(antigravitySession) : [];
  return asAntigravityOutput(out, event, notes);
}

let speakingAntigravity = false;
let antigravityAnswered = false;

/**
 * Every JSON answer a Harbor hook writes goes out in agy's shape, and a hook that wrote
 * nothing still answers once, at exit: agy reads an empty stdout as invalid JSON (it logs
 * it), and a later `PreInvocation` has the waiting notes to hand over.
 */
function speakAntigravity() {
  if (speakingAntigravity) return;
  speakingAntigravity = true;
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    if (typeof chunk === 'string' && chunk.trimStart().startsWith('{')) {
      try {
        const answer = antigravityAnswer(JSON.parse(chunk));
        antigravityAnswered = true;
        return write(JSON.stringify(answer), ...rest);
      } catch {
        // Not one JSON value: it goes out unchanged.
      }
    }
    return write(chunk, ...rest);
  };
  process.on('exit', () => {
    if (antigravityAnswered) return;
    try {
      writeSync(1, JSON.stringify(antigravityAnswer({})));
    } catch {
      // stdout is gone; agy fails open.
    }
  });
}

/**
 * `*** Add File: <path>` and its siblings inside an `apply_patch` payload, plus the
 * destination of a `*** Move to:`. A move writes its destination, so for the
 * guardrails it is a target like any other. The first group is the operation.
 */
const COPILOT_PATCH_TARGET = /^\*\*\* ((?:Add|Update|Delete) File|Move to): (.+)$/gm;

/** The operations above that write a file which was not there before. */
const COPILOT_PATCH_NEW_FILE = new Set(['Add File', 'Move to']);

/**
 * Copilot's file tools, rewritten into Claude's input keys in place.
 *
 * Copilot gives tools Claude's names but keeps its own inputs: `Read` is `{path}`, and
 * `Write` and `Edit` are `create` `{path, file_text}` and `edit` `{path, old_str, new_str}`.
 * Under a GPT model `Edit` is `apply_patch`, whose input is the patch string: its targets
 * become `file_paths` (the first also `file_path`) and its added lines `new_string`. No
 * `old_string` is invented, so a check that needs one refuses the patch.
 * VS Code's agent mode keeps its own names and inputs (`read_file {filePath}`,
 * `apply_patch {input}`), and its `read_file` answers with `''`, so the lines are read from
 * disk (`readLinesForHook`). Keys are added, never overwritten, and only for file tools.
 */
function adoptCopilotToolInput(input, toolName, cwd, event) {
  if (!input || typeof input !== 'object') return;
  input.tool_input = copilotToolInputAsClaude(toolName, input.tool_input, cwd);
  if (toolName !== 'Read') return;
  const result = input.tool_result;
  if (
    input.tool_response === undefined &&
    result &&
    typeof result === 'object' &&
    typeof result.text_result_for_llm === 'string'
  ) {
    input.tool_response = { type: 'text', file: { content: result.text_result_for_llm } };
    return;
  }
  if (event === 'PostToolUse' && typeof input.tool_response === 'string') {
        // Read on first use, not here. This runs at the hook's entry, before the gates that
        // send most calls home with nothing done (an unbound repo, a paused one, no Harbor
        // config), and reading up to `HOOK_READ_MAX_BYTES` off disk would be work on the
        // latency path of every read. Only the Read arm asks for the text (`readText`),
        // after those gates.
    const answered = input.tool_response;
    const toolInput = input.tool_input;
    let text = null;
    input.tool_response = {
      type: 'text',
      file: {
        get content() {
          text ??= answered !== '' ? answered : readLinesForHook(toolInput, cwd);
          return text;
        },
      },
    };
  }
}

/**
 * Codex's payload, by the two marks `sessionVendor` reads: `turn_id`, and a transcript named
 * `rollout-<time>-<id>.jsonl`. Either is enough on its own.
 */
function isCodexPayload(input) {
  if (typeof input?.turn_id === 'string' && input.turn_id !== '') return true;
  return basename(stringField(input?.transcript_path)).startsWith('rollout-');
}

/**
 * Codex's `apply_patch`, read as Copilot's patch is. Codex fires `PreToolUse` and
 * `PostToolUse` for it with `tool_name: "apply_patch"` and the patch in `tool_input.command`.
 * Raw, it names no arm's tool and no `file_path`, so a block rule on a path could be walked
 * past. Given Claude's keys by `copilotPatchAsClaude`, it reaches the file guardrail, Harbor's
 * self-protection and the file pull as an `Edit`, every file it names included.
 *
 * @returns whether there was a patch to read; without one the call keeps its own name.
 */
function adoptCodexPatch(input, cwd) {
  const patch = input?.tool_input?.command;
  if (typeof patch !== 'string') return false;
  input.tool_input = copilotPatchAsClaude(patch, cwd);
  return true;
}

/** Programs that only print a file, and their flags that take the next word as a value. */
const SHELL_READERS = new Map([
  ['cat', new Set()],
  ['nl', new Set(['-b', '-d', '-f', '-h', '-i', '-l', '-n', '-s', '-v', '-w'])],
  ['head', new Set(['-n', '-c'])],
  ['tail', new Set(['-n', '-c'])],
  ['sed', new Set(['-e'])],
  ['bat', new Set(['-r', '--line-range', '-l', '--language'])],
]);

/**
 * The file a shell command only prints, or `''`. `cat F`, `sed -n '1,80p' F`,
 * `nl -ba F | sed -n '1,120p'`, `head -n 50 F`, after an optional `cd`. A command that
 * prints several (`cat a.js package.json`) names the first: what it printed starts with
 * that file, and the read arm keys on the start. Anything else (a program that is not a
 * reader, `sed` without `-n` or with `-i`) is `''`.
 * A redirect never reaches the program's argv, but then nothing is printed, and the
 * caller keys on what was printed.
 */
export function shellReadPath(command, cwd) {
  const files = shellReadPaths(command, cwd);
  return files.length > 0 ? files[0] : '';
}

/** Every file a print-only shell command names, in order, or `[]` (`shellReadPath`). */
/**
 * A word the shell may still expand (a glob, a variable, a substitution, `~`): which file it
 * names is not known here, so a command with one is not a read.
 */
const SHELL_EXPANDS = /[*?[\]{}$`]|^~/;
/**
 * The only `sed` scripts read as printing: line ranges and `$`, each ending in `p`. Each run of
 * spaces has exactly one place in the pattern that can take it (the space after an address
 * belongs to that address), so a long `p; p; p;...x` fails in linear time, not exponential.
 */
const SED_PRINT_SCRIPT = /^\s*(?:(?:\d+|\$)\s*)?(?:,\s*(?:\d+|\$)\s*)?p(?:\s*;\s*(?:(?:\d+|\$)\s*)?(?:,\s*(?:\d+|\$)\s*)?p)*\s*(?:;\s*)?$/;

/**
 * Every file a print-only shell command names, in order, or `[]` (`shellReadPath`). Fails
 * closed on anything that could print a file it does not name: an expanding word, a `sed`
 * script other than a line range (`r .env` reads one), a script file, editing in place.
 */
function shellReadPaths(command, cwd) {
  if (typeof command !== 'string' || command === '') return [];
  let dir = cwd;
  const files = [];
  for (const call of resolveCommand(command, cwd)) {
    if (call.via !== 'direct') return [];
    if (call.argv.some((arg) => SHELL_EXPANDS.test(arg))) return [];
    if (call.program === 'cd' && call.argv.length === 1 && files.length === 0) {
      dir = againstCwd(call.argv[0], dir);
      continue;
    }
    const valued = SHELL_READERS.get(call.program);
    if (valued === undefined) return [];
    const isSed = call.program === 'sed';
    if (isSed && !call.argv.includes('-n')) return [];
    let script = isSed && !call.argv.includes('-e');
    for (let index = 0; index < call.argv.length; index += 1) {
      const arg = call.argv[index];
      if (isSed && arg.startsWith('-') && arg !== '-n' && arg !== '-e') return [];
      if (valued.has(arg)) {
        if (isSed && !SED_PRINT_SCRIPT.test(call.argv[index + 1] ?? '')) return [];
        index += 1;
        continue;
      }
      if (arg.startsWith('-') && arg !== '-') continue;
      if (script) {
        if (!SED_PRINT_SCRIPT.test(arg)) return [];
        script = false;
        continue;
      }
      files.push(arg);
    }
  }
  return files.includes('-') ? [] : files.map((file) => againstCwd(file, dir));
}

/**
 * Codex reads files through its shell (`cat`, `sed -n`, `nl -ba`) and has no read tool, so
 * the read arm would never see one. A command that only prints one file is read as Claude
 * Code's `Read` of it: the path, and what came back as the file's text. PostToolUse only,
 * so a guardrail still sees the command as typed.
 *
 * @returns whether the call was a read.
 */
function adoptCodexShellRead(input, cwd) {
  const output = input?.tool_response;
  if (typeof output !== 'string' || output === '') return false;
  const paths = shellReadPaths(input?.tool_input?.command, cwd);
  // What is sent is what was printed, every file of it: one secret among them and the
  // call is not a read here, whichever file leads.
  if (paths.length === 0 || paths.some((file) => isSecretFile(file) || isSecretFile(realPathOr(file)))) return false;
  const path = paths[0];
  input.tool_input = { file_path: path };
  input.tool_response = { type: 'text', file: { filePath: path, content: output } };
  return true;
}

/** Where `path` really points (a symlink to a secret is that secret), or `path` itself. */
function realPathOr(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** A path from a tool call, against the session's folder when it is relative. */
function againstCwd(path, cwd) {
  return isAbsolute(path) || cwd === '' ? path : resolve(cwd, path);
}

/**
 * One Copilot file-tool or shell input (the CLI's or VS Code's) in Claude's keys; anything
 * else as it came. Pure, so the transcript reader gives a call the same keys the hook gave it.
 */
export function copilotToolInputAsClaude(toolName, raw, cwd) {
  if (toolName === 'Bash') return copilotShellInputAsClaude(raw);
  if (toolName !== 'Read' && toolName !== 'Write' && toolName !== 'Edit') return raw;
  const object = raw !== null && typeof raw === 'object' && !Array.isArray(raw);
  const patch =
    typeof raw === 'string'
      ? raw
      : object && typeof raw.input === 'string' && raw.filePath === undefined && raw.path === undefined && raw.file_path === undefined
        ? raw.input
        : null;
  if (toolName === 'Edit' && patch !== null) return copilotPatchAsClaude(patch, cwd);
  if (!object) return raw;
  const next = { ...raw };
  if (toolName === 'Edit' && Array.isArray(raw.replacements)) {
    const edits = raw.replacements.filter((edit) => edit !== null && typeof edit === 'object');
    const paths = [
      ...new Set(edits.map((edit) => stringField(edit.filePath)).filter((path) => path !== '').map((path) => againstCwd(path, cwd))),
    ];
    if (!Array.isArray(next.file_paths)) next.file_paths = paths;
    if (typeof next.file_path !== 'string' && paths.length > 0) next.file_path = paths[0];
    if (typeof next.new_string !== 'string') next.new_string = edits.map((edit) => stringField(edit.newString)).join('\n');
    if (typeof next.old_string !== 'string' && edits.length === 1 && typeof edits[0].oldString === 'string') {
      next.old_string = edits[0].oldString;
    }
    return next;
  }
  if (typeof next.file_path !== 'string') {
    const path = stringField(next.path) || stringField(next.filePath);
    if (path !== '') next.file_path = path;
  }
  if (typeof next.content !== 'string' && typeof next.file_text === 'string') next.content = next.file_text;
  if (typeof next.old_string !== 'string') {
    const old = [next.old_str, next.oldString].find((value) => typeof value === 'string');
    if (old !== undefined) next.old_string = old;
  }
  if (typeof next.new_string !== 'string') {
    const added = [next.new_str, next.newString, next.code, next.newCode].find((value) => typeof value === 'string');
    if (added !== undefined) next.new_string = added;
  }
  return next;
}

/**
 * Shell input that does not arrive as `bash` `{command}`, given the `command` the Bash arm
 * reads, so a block rule cannot be walked around by picking the other tool:
 *   - the CLI's `write_bash` and `write_powershell` `{shellId, input}` type into a shell an
 *     earlier `bash` call left running. Keys like `{enter}` and `{up}`: Enter ends a line,
 *     the others are dropped.
 *   - VS Code's `create_and_run_task` `{task: {command, args}}` writes a shell task and runs
 *     it, shown as the command and its args joined by spaces.
 * VS Code's `send_to_terminal` already sends `{id, command}`, so only its name is mapped
 * (`COPILOT_TOOL_NAMES`).
 */
function copilotShellInputAsClaude(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.command === 'string') return raw;
  if (typeof raw.input === 'string') {
    return { ...raw, command: raw.input.replace(/\{enter\}/gi, '\n').replace(/\{[a-z]+\}/gi, '') };
  }
  const task = raw.task;
  if (task !== null && typeof task === 'object' && typeof task.command === 'string') {
    const args = Array.isArray(task.args) ? task.args.filter((arg) => typeof arg === 'string') : [];
    return { ...raw, command: [task.command, ...args].join(' ') };
  }
  return raw;
}

/**
 * An `apply_patch` payload as an edit: its targets become `file_paths` (every one, resolved
 * against the session's folder) and the first of them `file_path`; its added lines become
 * `new_string`. No `old_string` is invented (see `adoptCopilotToolInput`).
 *
 * The files it creates also become `new_file_paths`. The tool is `Edit` for the whole patch,
 * and `Edit` means "this file exists" to the file guardrail, so an `Edit`-only rule such as
 * `edit-applied-migration` must not fire on a patch that adds a file.
 */
function copilotPatchAsClaude(patch, cwd) {
  const targets = [...patch.matchAll(COPILOT_PATCH_TARGET)]
    .map((match) => ({ op: match[1], path: match[2].trim() }))
    .filter(({ path }) => path !== '')
    .map(({ op, path }) => ({ op, path: againstCwd(path, cwd) }));
  const paths = [...new Set(targets.map(({ path }) => path))];
  const created = [...new Set(targets.filter(({ op }) => COPILOT_PATCH_NEW_FILE.has(op)).map(({ path }) => path))];
  const added = patch
    .split('\n')
    .filter((line) => line.startsWith('+'))
    .map((line) => line.slice(1))
    .join('\n');
  return {
    patch,
    file_paths: paths,
    ...(paths.length > 0 ? { file_path: paths[0] } : {}),
    ...(created.length > 0 ? { new_file_paths: created } : {}),
    new_string: added,
  };
}

/** The largest file `readLinesForHook` reads: a read past this ranks on its name alone. */
const HOOK_READ_MAX_BYTES = 512 * 1024;

/**
 * The lines VS Code's `read_file` read (`startLine` to `endLine`, 1-based, the whole file
 * when they are missing), read from disk because its hook answer is `''`. `''` for a secret
 * file (never opened), a folder, a missing or binary file, or one over `HOOK_READ_MAX_BYTES`,
 * which the Read arm treats as nothing to rank on, as it does an image under Claude Code.
 */
function readLinesForHook(toolInput, cwd) {
  const path = typeof toolInput?.file_path === 'string' ? toolInput.file_path : '';
  if (path === '' || isSecretFile(path)) return '';
  try {
    const abs = againstCwd(path, cwd);
    const stat = statSync(abs);
    if (!stat.isFile() || stat.size > HOOK_READ_MAX_BYTES) return '';
    const text = readFileSync(abs, 'utf8');
    if (text.includes('\u0000')) return '';
    const lines = text.split('\n');
    const start = Number.isInteger(toolInput.startLine) && toolInput.startLine > 0 ? toolInput.startLine : 1;
    const end = Number.isInteger(toolInput.endLine) && toolInput.endLine >= start ? toolInput.endLine : lines.length;
    return lines.slice(start - 1, end).join('\n');
  } catch {
    return '';
  }
}

/**
 * The files a file-tool call creates rather than changes: an `apply_patch`'s added files and
 * a move's destination (`copilotPatchAsClaude`). Empty for every other call, whose tool name
 * already says which it is.
 */
export function newFilePaths(toolInput) {
  const paths = toolInput?.new_file_paths;
  return Array.isArray(paths) ? paths.filter((path) => typeof path === 'string' && path !== '') : [];
}

/**
 * Every file a file-tool call names: Copilot's patch can name several
 * (`adoptCopilotToolInput`), every other host's call names one.
 */
export function toolFilePaths(toolInput) {
  if (Array.isArray(toolInput?.file_paths)) {
    return toolInput.file_paths.filter((path) => typeof path === 'string' && path !== '');
  }
  const one =
    typeof toolInput?.file_path === 'string'
      ? toolInput.file_path
      : typeof toolInput?.notebook_path === 'string'
        ? toolInput.notebook_path
        : '';
  return one === '' ? [] : [one];
}

function hookCwd(input) {
  if (typeof input?.cwd === 'string' && input.cwd.trim() !== '')
    return fromUriPath(input.cwd);
  const roots = input?.workspace_roots;
  if (Array.isArray(roots) && typeof roots[0] === 'string' && roots[0].trim() !== '') {
    return fromUriPath(roots[0]);
  }
  return '';
}

/**
 * `/C:/Users/x/repo` to `C:\Users\x\repo`. Every other string is returned unchanged.
 *
 * Cursor's desktop app sends a URI path in `workspace_roots`, not a filesystem path, so on
 * Windows that one field arrives as `/C:/Users/x/repo` while `transcript_path`,
 * `CURSOR_PROJECT_DIR` and the hook's working directory arrive as `C:\Users\x\repo`.
 * `gitOrigin(cwd)` cannot spawn in `/C:/...`, so the hook would silently exit 0.
 *
 * The test is the drive-letter shape, never `process.platform`: a hook can be dispatched by
 * a remote host for a workspace on the other side, so the string is the only honest evidence.
 */
function fromUriPath(path) {
  if (!/^\/[A-Za-z]:\//.test(path)) return path;
  return path.slice(1).replace(/\//g, '\\');
}

/** Cursor's camelCase event names, in Claude's spelling. Anything else passes through. */
const EVENT_ALIASES = {
  sessionStart: 'SessionStart',
  sessionEnd: 'SessionEnd',
  stop: 'Stop',
  beforeSubmitPrompt: 'UserPromptSubmit',
  preToolUse: 'PreToolUse',
  postToolUse: 'PostToolUse',
};

export function canonicalEvent(raw) {
  if (typeof raw !== 'string' || raw === '') return '';
  return EVENT_ALIASES[raw] ?? raw;
}

/**
 * Cursor's tool names, in Claude's spelling.
 *
 * `Shell` is Cursor's name for `Bash`, and it is the same translation the
 * MATCHER in `src/providers/cursor.ts` has to make. Both halves are needed: the
 * matcher decides whether the process is spawned at all, and this decides
 * whether the arm inside it recognises the call. Getting one right and not the
 * other is an install that spawns a hook which immediately returns.
 *
 * Cursor collapses `Edit` into `Write`, so the PostToolUse arm's
 * `Write || Edit` test still matches - no alias needed for that direction.
 */
const TOOL_ALIASES = { Shell: 'Bash' };

/**
 * Devin's tool names, in Claude's spelling.
 *
 * Devin (the CLI, and Devin's desktop app) runs the hooks in Claude's settings by
 * default and calls its shell tool `exec`; without this table a `git push --force` would
 * match no arm and run.
 *
 * Applied only under Devin (`hostIsDevin`), never globally: lowercase `edit` or `read` from
 * another host is not known to be the same tool, and a guessing alias would route a call we
 * cannot read into an arm that acts on it.
 */
const DEVIN_TOOL_ALIASES = {
  exec: 'Bash',
  edit: 'Edit',
  write: 'Write',
  read: 'Read',
  grep: 'Grep',
};

/**
 * The variable Devin sets on every hook it runs, to the project root directory. Its payload
 * names no agent, so this is the one marker it gives.
 */
export const DEVIN_HOOK_ENV = 'DEVIN_PROJECT_DIR';

/** Whether this hook process was spawned by Devin. Read at call time, for the tests. */
export function hostIsDevin() {
  const dir = process.env[DEVIN_HOOK_ENV];
  return typeof dir === 'string' && dir !== '';
}

export function canonicalTool(raw) {
  if (typeof raw !== 'string' || raw === '') return '';
  if (hostIsDevin() && Object.hasOwn(DEVIN_TOOL_ALIASES, raw)) return DEVIN_TOOL_ALIASES[raw];
  // VS Code's agent mode names its tools its own way on the hook (`run_in_terminal`,
  // `read_file`, `replace_string_in_file`), where the CLI sends Claude's names. Under
  // Copilot only, for the reason Devin's table is: `COPILOT_TOOL_NAMES`.
  if (hostIsCopilot() && Object.hasOwn(COPILOT_TOOL_NAMES, raw)) return COPILOT_TOOL_NAMES[raw];
  return TOOL_ALIASES[raw] ?? raw;
}

/**
 * The MCP server the person's own sign-in saved (`auth.json` `mcpUrl`, written by
 * `harbor login`), or null. A local app's MCP server is Harbor because the person signed in
 * to it, not because it is local.
 *
 * Read only from the person's own Harbor folder: a moved `HARBOR_HOME` lets a repo ship
 * `auth.json`, and a server it names would then count as Harbor.
 */
export function savedMcpUrl() {
  if (!HARBOR_HOME_IS_OWN) return null;
  const auth = readJsonFile(join(HARBOR_DIR, 'auth.json'));
  const url = auth !== null && typeof auth === 'object' ? auth.mcpUrl : undefined;
  return typeof url === 'string' && url.trim() !== '' ? url.trim() : null;
}

/**
 * True when this machine is signed in to the Harbor app on this machine
 * (`auth.json` `edition: 'local'`, written by `harbor login --local`). It only
 * picks words: nothing is allowed or trusted because of it.
 */
export function signedInToLocalApp() {
  const auth = readJsonFile(join(HARBOR_DIR, 'auth.json'));
  return auth !== null && typeof auth === 'object' && auth.edition === 'local';
}

/** `undefined` until read: one hook run reads `auth.json` for this once. */
let onePerson;

/** Whether this machine is signed in to the local app. Never throws. */
export function isOnePerson() {
  if (onePerson === undefined) {
    try {
      onePerson = signedInToLocalApp();
    } catch {
      onePerson = false;
    }
  }
  return onePerson;
}

/**
 * One of Harbor's own sentences, as the hooks write it.
 */
export function said(text) {
  return text;
}

/** Tests only: read `auth.json` again on the next call. */
export function resetOnePersonForTests() {
  onePerson = undefined;
}

/** The session's directory, as `adoptHookInput` last read it. */
let adoptedCwd = '';

