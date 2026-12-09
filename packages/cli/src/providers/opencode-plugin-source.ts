// The Harbor plugin for OpenCode, as the text `harbor init` writes to
// `<opencode config>/plugins/harbor.js`.
//
// OpenCode has no hook commands: it runs JavaScript plugins in its own process. So
// this plugin is the hook entry. It builds Claude Code's hook payload, runs the
// same `~/.harbor/bin` scripts every other agent runs, and turns their answers into
// OpenCode's terms: recall into the system prompt, a refusal into a thrown error,
// tool context into the tool's result, the capture ask into a queued message.
//
// One file serves both OpenCode lines. 2.x loads `default` as `Plugin.define({id,
// setup})` (`@opencode/plugin`); 1.x reads `default.server` (`@opencode-ai/plugin`)
// and discovers only `plugins/*.{js,ts}` files, never a folder, which is why this is
// a file. Node built-ins only: a plugin folder has no `node_modules`.
//
// The text is a template, not a module in this tree, because the compiled CLI has
// no files beside it to copy. It holds no backtick and no `${`, so it can sit in a
// raw string unchanged; `pluginFileContent` refuses one that does.

import type { HookPaths } from './claude.js';
import { windowsHookName } from './claude.js';

/** The plugin's id under OpenCode 2.x. Uninstall and `doctor` know the file by its name. */
export const OPENCODE_PLUGIN_ID = 'harbor';

/**
 * The first line of every file Harbor writes. `doctor` and uninstall read it to tell
 * Harbor's file from a stranger's file of the same name, which is left alone.
 */
export const OPENCODE_PLUGIN_MARK = '// harbor-managed: OpenCode plugin for Harbor';

/** What the plugin is told at install: where the hooks are and where it writes. */
export interface OpenCodePluginConfig {
  /** The hook scripts, as this platform runs them (`.exe` twins on Windows). */
  readonly hooks: HookPaths;
  /** Where the plugin writes each session as a Claude Code transcript, for the hooks. */
  readonly transcriptDir: string;
}

/** The config the plugin is written with, for this platform. */
export function pluginConfig(
  paths: HookPaths,
  transcriptDir: string,
  platform: NodeJS.Platform = process.platform
): OpenCodePluginConfig {
  const run = (path: string): string => (platform === 'win32' ? windowsHookName(path) : path);
  return {
    hooks: {
      contextHookPath: run(paths.contextHookPath),
      reportHookPath: run(paths.reportHookPath),
      captureHookPath: run(paths.captureHookPath),
      toolContextHookPath: run(paths.toolContextHookPath),
      compactHookPath: run(paths.compactHookPath),
    },
    transcriptDir,
  };
}

/** The whole file: the mark, the config as JSON, then the plugin. */
export function pluginFileContent(config: OpenCodePluginConfig): string {
  const json = JSON.stringify(config, null, 2);
  // A path with a backtick cannot break the file (it is JSON, in a JSON position),
  // but the body must stay free of template syntax for `String.raw` to hold it.
  if (PLUGIN_BODY.includes('`') || PLUGIN_BODY.includes('${')) {
    throw new Error('the OpenCode plugin body holds template syntax');
  }
  return `${OPENCODE_PLUGIN_MARK}\n// Written by \`harbor init\`. \`harbor off\` deletes it. Do not edit: a re-install rewrites it.\nconst HARBOR = ${json};\n${PLUGIN_BODY}`;
}

/** True when a plugin file's text is Harbor's own. */
export function isOurPluginFile(text: string): boolean {
  return text.startsWith(OPENCODE_PLUGIN_MARK);
}

/** The config line of a Harbor plugin file, or null: `doctor` reports the hook paths it names. */
export function readPluginConfig(text: string): OpenCodePluginConfig | null {
  if (!isOurPluginFile(text)) return null;
  const start = text.indexOf('const HARBOR = ');
  const end = text.indexOf(';\n', start);
  if (start < 0 || end < 0) return null;
  try {
    const parsed = JSON.parse(text.slice(start + 'const HARBOR = '.length, end)) as unknown;
    if (parsed === null || typeof parsed !== 'object') return null;
    const hooks = (parsed as Record<string, unknown>)['hooks'];
    const transcriptDir = (parsed as Record<string, unknown>)['transcriptDir'];
    if (hooks === null || typeof hooks !== 'object' || typeof transcriptDir !== 'string') return null;
    return parsed as OpenCodePluginConfig;
  } catch {
    return null;
  }
}

// The plugin. Plain ES2022 that Bun and Node both run. Every hook callback catches
// everything: under 2.x a session hook that rejects is a defect that fails the
// model call, and Harbor must never be why a session breaks. The one thing it
// throws on purpose is a guardrail's refusal, from `execute.before`, which fails
// that tool call alone and hands the model the reason.
const PLUGIN_BODY = String.raw`
import { spawn } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

const HOST_ENV = { HARBOR_HOST_AGENT: 'opencode' };
const SECONDS = { context: 8, subagent: 3, report: 5, capture: 10, toolContext: 5, compact: 2 };
/** The most recall text one session carries in its system prompt, oldest dropped first. */
const RECALL_CAP = 60000;

function str(value) {
  return typeof value === 'string' ? value : '';
}

/** Run one hook script with a Claude Code payload. Never rejects; a timeout reads as no answer. */
export function runHook(script, payload, seconds) {
  return new Promise((done) => {
    let child;
    try {
      child = spawn(script, [], {
        env: Object.assign({}, process.env, HOST_ENV),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      done({ code: -1, stdout: '', stderr: '' });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(-1);
    }, seconds * 1000);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(typeof code === 'number' ? code : -1));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

function parsed(stdout) {
  const text = stdout.trim();
  if (!text.startsWith('{')) return null;
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** The text a context hook adds, in any of the shapes Claude Code reads. */
export function addedContext(result) {
  if (result.code !== 0) return '';
  const out = parsed(result.stdout);
  if (out === null) return result.stdout.trim();
  return str(out.hookSpecificOutput && out.hookSpecificOutput.additionalContext) || str(out.additionalContext);
}

/**
 * A guardrail's refusal, or ''. OpenCode cannot pause a call to ask the person, so a
 * hold ('ask') refuses too, as on Codex and Cursor.
 */
export function refusal(result) {
  if (result.code === 2) return result.stderr.trim() || 'Harbor stopped this call.';
  if (result.code !== 0) return '';
  const out = parsed(result.stdout);
  if (out === null) return '';
  const specific = out.hookSpecificOutput || {};
  const decision = str(specific.permissionDecision);
  if (decision === 'deny' || decision === 'ask') {
    return str(specific.permissionDecisionReason) || 'Harbor stopped this call.';
  }
  if (out.decision === 'block') return str(out.reason) || 'Harbor stopped this call.';
  return '';
}

/** The capture hook's ask, or '': Claude Code's Stop block, which OpenCode gets as a message. */
export function captureAsk(result) {
  if (result.code === 2) return result.stderr.trim();
  if (result.code !== 0) return '';
  const out = parsed(result.stdout);
  if (out === null || out.decision !== 'block') return '';
  return str(out.reason);
}

// ─── OpenCode's tools in Claude Code's names and inputs ────────────────────

const PATCH_TARGET = /^\*\*\* ((?:Add|Update|Delete) File|Move to): (.+)$/gm;

function againstCwd(path, cwd) {
  if (path === '' || isAbsolute(path) || cwd === '') return path;
  return resolve(cwd, path);
}

/** A patch as an Edit of every file it names, the way the hooks read Codex's and Copilot's. */
function patchAsEdit(patch, cwd) {
  const targets = [];
  const created = [];
  for (const match of patch.matchAll(PATCH_TARGET)) {
    const path = againstCwd(match[2].trim(), cwd);
    if (path === '') continue;
    if (!targets.includes(path)) targets.push(path);
    if ((match[1] === 'Add File' || match[1] === 'Move to') && !created.includes(path)) created.push(path);
  }
  const added = patch
    .split('\n')
    .filter((line) => line.startsWith('+'))
    .map((line) => line.slice(1))
    .join('\n');
  const input = { patch, file_paths: targets, new_string: added };
  if (targets.length > 0) input.file_path = targets[0];
  if (created.length > 0) input.new_file_paths = created;
  return input;
}

/**
 * One tool call in Claude Code's terms. MCP tools are '<server>_<tool>' in OpenCode
 * and 'mcp__<server>__<tool>' to the hooks; the server is the tool's namespace (2.x)
 * or one of the configured server names (1.x).
 */
export function asClaudeTool(name, input, cwd, namespace, servers) {
  const args = input !== null && typeof input === 'object' ? input : {};
  const path = againstCwd(str(args.path) || str(args.filePath), cwd);
  switch (name) {
    case 'shell':
    case 'bash': {
      const out = { command: str(args.command) };
      if (str(args.description) !== '') out.description = args.description;
      return { name: 'Bash', input: out };
    }
    case 'edit': {
      const out = { file_path: path, old_string: str(args.oldString), new_string: str(args.newString) };
      if (args.replaceAll === true) out.replace_all = true;
      return { name: 'Edit', input: out };
    }
    case 'write':
      return { name: 'Write', input: { file_path: path, content: str(args.content) } };
    case 'read':
      return { name: 'Read', input: { file_path: path } };
    case 'grep': {
      const out = { pattern: str(args.pattern) };
      if (path !== '') out.path = path;
      if (str(args.include) !== '') out.glob = args.include;
      return { name: 'Grep', input: out };
    }
    case 'glob': {
      const out = { pattern: str(args.pattern) };
      if (path !== '') out.path = path;
      return { name: 'Glob', input: out };
    }
    case 'patch':
    case 'apply_patch':
      return { name: 'Edit', input: patchAsEdit(str(args.patchText), cwd) };
    default:
      break;
  }
  const prefixes = [];
  if (str(namespace) !== '') prefixes.push(namespace);
  for (const server of servers || []) if (!prefixes.includes(server)) prefixes.push(server);
  // Longest first: a server named 'a_b' wins over one named 'a' for 'a_b_tool'.
  prefixes.sort((a, b) => b.length - a.length);
  for (const server of prefixes) {
    if (name.startsWith(server + '_') && name.length > server.length + 1) {
      return { name: 'mcp__' + server + '__' + name.slice(server.length + 1), input: args };
    }
  }
  return { name, input: args };
}

/** A tool result's text, whatever shape it came back in. */
function resultText(result) {
  if (result === null || typeof result !== 'object') return typeof result === 'string' ? result : '';
  const content = result.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('\n');
  }
  if (typeof result.output === 'string') return result.output;
  return '';
}

/** Add text to a 2.x tool result, in place. A result with no text content is left as it is. */
export function appendToResult(result, text) {
  if (result === null || typeof result !== 'object' || text === '') return false;
  if (typeof result.content === 'string') {
    result.content = result.content + '\n\n' + text;
    return true;
  }
  if (Array.isArray(result.content)) {
    result.content = result.content.concat([{ type: 'text', text }]);
    return true;
  }
  return false;
}

// ─── The session, as a Claude Code transcript the hooks can read ───────────

function iso(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/**
 * A 2.x session's messages as Claude Code transcript lines. The hooks read the
 * person's words, the tools the agent ran and what Harbor served from this.
 */
export function transcriptLines(messages, sessionId, cwd, served, servers) {
  const lines = [];
  const base = (ms) => {
    const line = { sessionId, cwd };
    const at = iso(ms);
    if (at !== undefined) line.timestamp = at;
    return line;
  };
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message === null || typeof message !== 'object') continue;
    const at = message.time && message.time.created;
    if (message.type === 'user' && typeof message.text === 'string') {
      lines.push(Object.assign(base(at), { type: 'user', uuid: str(message.id), message: { role: 'user', content: message.text } }));
      continue;
    }
    if (message.type !== 'assistant' || !Array.isArray(message.content)) continue;
    const blocks = [];
    const results = [];
    for (const part of message.content) {
      if (part === null || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string' && part.text !== '') {
        blocks.push({ type: 'text', text: part.text });
      } else if (part.type === 'tool' && typeof part.name === 'string') {
        const state = part.state || {};
        const tool = asClaudeTool(part.name, state.input, cwd, '', servers);
        blocks.push({ type: 'tool_use', id: str(part.id), name: tool.name, input: tool.input });
        if (state.status === 'completed' || state.status === 'error') {
          const result = { type: 'tool_result', tool_use_id: str(part.id), content: state.status === 'error' ? str(state.error && state.error.message) : resultText(state) };
          if (state.status === 'error') result.is_error = true;
          results.push(result);
        }
      }
    }
    if (blocks.length === 0) continue;
    lines.push(Object.assign(base(at), { type: 'assistant', message: { id: str(message.id), role: 'assistant', content: blocks } }));
    if (results.length > 0) lines.push(Object.assign(base(at), { type: 'user', message: { role: 'user', content: results } }));
  }
  for (const text of served || []) {
    lines.push(Object.assign(base(undefined), { type: 'attachment', attachment: { type: 'hook_additional_context', content: [text] } }));
  }
  return lines;
}

function writeTranscript(dir, sessionId, lines) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return '';
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, sessionId + '.jsonl');
    const tmp = path + '.' + process.pid + '.tmp';
    writeFileSync(tmp, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch {}
    renameSync(tmp, path);
    return path;
  } catch {
    return '';
  }
}

// ─── The plugin ────────────────────────────────────────────────────────────

/**
 * Everything both OpenCode lines share: one state per plugin instance, and one
 * method per Harbor moment. The 2.x and 1.x adapters below only translate.
 */
export function createHarbor(config, host) {
  const sessions = new Map();
  const state = (sessionId) => {
    let entry = sessions.get(sessionId);
    if (!entry) {
      entry = { recall: [], served: [], asked: false, parent: undefined, cwd: '' };
      sessions.set(sessionId, entry);
    }
    return entry;
  };

  /** The parent of a subagent's session, or '' for a session the person started. */
  async function parentOf(sessionId) {
    const entry = state(sessionId);
    if (entry.parent === undefined) {
      try {
        const info = await host.session(sessionId);
        entry.parent = str(info && (info.parentID || info.parentId));
        // 2.x keeps the folder under 'location', 1.x on the session itself.
        entry.cwd = str(info && ((info.location && info.location.directory) || info.directory));
      } catch {
        entry.parent = '';
      }
    }
    return entry.parent;
  }

  /** The ledger's session: a subagent's calls count to the session that started it. */
  async function ledgerId(sessionId) {
    return (await parentOf(sessionId)) || sessionId;
  }

  function cwdOf(sessionId) {
    return state(sessionId).cwd || host.directory;
  }

  async function transcript(sessionId, pending) {
    const entry = state(sessionId);
    let messages = [];
    try {
      messages = (await host.messages(sessionId)) || [];
    } catch {
      messages = [];
    }
    const lines = transcriptLines(messages, sessionId, cwdOf(sessionId), entry.served, host.servers());
    if (pending) lines.push({ type: 'user', sessionId, cwd: cwdOf(sessionId), timestamp: new Date().toISOString(), message: { role: 'user', content: pending } });
    return writeTranscript(config.transcriptDir, sessionId, lines);
  }

  function remember(sessionId, text) {
    if (text === '') return;
    const entry = state(sessionId);
    entry.recall.push(text);
    entry.served.push(text);
    let size = entry.recall.reduce((sum, part) => sum + part.length, 0);
    while (size > RECALL_CAP && entry.recall.length > 1) size -= entry.recall.shift().length;
  }

  return {
    /** A prompt was sent: recall for it, kept for every model call of the session. */
    async prompt(sessionId, text) {
      try {
        const parent = await parentOf(sessionId);
        const cwd = cwdOf(sessionId);
        if (parent !== '') {
          // A subagent's first prompt is Claude Code's SubagentStart; later ones are the
          // parent agent talking to it, which is not the person's turn.
          const entry = state(sessionId);
          if (entry.recall.length > 0) return;
          const result = await runHook(config.hooks.contextHookPath, {
            hook_event_name: 'SubagentStart', session_id: parent, agent_id: sessionId, agent_type: 'subagent', prompt: text, cwd,
          }, SECONDS.subagent);
          remember(sessionId, addedContext(result));
          return;
        }
        state(sessionId).asked = false;
        const transcriptPath = await transcript(sessionId, text);
        const result = await runHook(config.hooks.contextHookPath, {
          hook_event_name: 'UserPromptSubmit', session_id: sessionId, transcript_path: transcriptPath, cwd, prompt: text,
        }, SECONDS.context);
        remember(sessionId, addedContext(result));
      } catch {}
    },

    /** The recall text to put in front of this session's next model call. */
    async system(sessionId) {
      try {
        // A compaction leaves this alone: the recall rides in front of every model call, not
        // in the messages OpenCode summarises, so it is still whole. (This once dropped it and
        // asked session-context for a SessionStart bundle, which that hook never serves
        // without a prompt: after every compaction the session ran with no Harbor context.)
        // What the compaction did take, MCP answers and per-file rules in tool results, comes
        // back on the next prompt: PreCompact latched it (compacting, below).
        const entry = state(sessionId);
        return entry.recall.join('\n\n');
      } catch {
        return '';
      }
    },

    /** Before a tool runs: the reason to refuse it, or ''. */
    async before(sessionId, toolName, input, namespace) {
      try {
        const cwd = cwdOf(sessionId);
        const tool = asClaudeTool(toolName, input, cwd, namespace, host.servers());
        const result = await runHook(config.hooks.toolContextHookPath, {
          hook_event_name: 'PreToolUse', session_id: await ledgerId(sessionId), cwd, tool_name: tool.name, tool_input: tool.input,
        }, SECONDS.toolContext);
        return refusal(result);
      } catch {
        return '';
      }
    },

    /** After a tool ran: text to add to what the model sees of its result, or ''. */
    async after(sessionId, toolName, input, output, namespace) {
      try {
        const cwd = cwdOf(sessionId);
        const tool = asClaudeTool(toolName, input, cwd, namespace, host.servers());
        const result = await runHook(config.hooks.toolContextHookPath, {
          hook_event_name: 'PostToolUse', session_id: await ledgerId(sessionId), cwd, tool_name: tool.name, tool_input: tool.input,
          tool_response: typeof output === 'string' ? output : resultText(output),
        }, SECONDS.toolContext);
        return addedContext(result);
      } catch {
        return '';
      }
    },

    /**
     * The session is about to be compacted. The recall stays in front of every call (system);
     * the latch makes the next prompt's recall re-serve the whole bundle, with the line that
     * says the context was compacted, for what the summary took.
     */
    async compacting(sessionId) {
      try {
        await runHook(config.hooks.compactHookPath, {
          hook_event_name: 'PreCompact', trigger: 'auto', session_id: await ledgerId(sessionId), cwd: cwdOf(sessionId),
        }, SECONDS.compact);
      } catch {}
    },

    /** The agent finished its turn: the capture ask to queue, or ''. */
    async idle(sessionId) {
      try {
        if ((await parentOf(sessionId)) !== '') return '';
        const entry = state(sessionId);
        let last = '';
        let messages = [];
        try { messages = (await host.messages(sessionId)) || []; } catch {}
        for (const message of messages) {
          if (message && message.type === 'assistant' && Array.isArray(message.content)) {
            const text = message.content.filter((part) => part && part.type === 'text').map((part) => str(part.text)).join('\n');
            if (text !== '') last = text;
          }
        }
        const lines = transcriptLines(messages, sessionId, cwdOf(sessionId), entry.served, host.servers());
        const transcriptPath = writeTranscript(config.transcriptDir, sessionId, lines);
        const result = await runHook(config.hooks.captureHookPath, {
          hook_event_name: 'Stop', session_id: sessionId, transcript_path: transcriptPath, cwd: cwdOf(sessionId),
          last_assistant_message: last, stop_hook_active: entry.asked,
        }, SECONDS.capture);
        const ask = captureAsk(result);
        // One ask per turn: the reply to it ends in idle again, and Claude Code's
        // stop_hook_active is what tells the hook not to ask twice.
        if (ask !== '' && !entry.asked) {
          entry.asked = true;
          return ask;
        }
        return '';
      } catch {
        return '';
      }
    },

    /** OpenCode is closing: Claude Code's SessionEnd, for each session it ran. */
    async close() {
      const ids = [...sessions.keys()];
      await Promise.all(ids.map(async (sessionId) => {
        try {
          if ((await parentOf(sessionId)) !== '') return;
          await runHook(config.hooks.reportHookPath, {
            hook_event_name: 'SessionEnd', reason: 'other', session_id: sessionId,
            transcript_path: join(config.transcriptDir, sessionId + '.jsonl'), cwd: cwdOf(sessionId),
          }, SECONDS.report);
        } catch {}
      }));
    },
  };
}

// ─── OpenCode 2.x ──────────────────────────────────────────────────────────

/** An API answer's body: the client hands back '{ data }', the in-process host may not. */
function unwrap(answer) {
  if (answer !== null && typeof answer === 'object' && !Array.isArray(answer) && 'data' in answer) return answer.data;
  return answer;
}

/** 2.x: Plugin.define({ id, setup }). */
async function setup(ctx) {
  const directory = str(ctx.location && ctx.location.directory) || process.cwd();
  const harbor = createHarbor(HARBOR, {
    directory,
    session: async (sessionID) => unwrap(await ctx.session.get({ sessionID })),
    messages: async (sessionID) => unwrap(await ctx.session.context({ sessionID })),
    servers: () => [],
  });
  const quiet = (work) => (event) => work(event).catch(() => {});

  await ctx.session.hook('prompt', quiet(async (event) => {
    await harbor.prompt(event.sessionID, str(event.prompt && event.prompt.text));
  }));
  await ctx.session.hook('context', quiet(async (event) => {
    const text = await harbor.system(event.sessionID);
    if (text !== '' && Array.isArray(event.system)) event.system.push({ type: 'text', text });
  }));
  await ctx.session.hook('compaction', quiet(async (event) => {
    await harbor.compacting(event.sessionID);
  }));
  await ctx.session.hook('experimental.idle', quiet(async (event) => {
    const ask = await harbor.idle(event.sessionID);
    if (ask !== '') await ctx.session.synthetic({ sessionID: event.sessionID, text: ask, description: 'Harbor', delivery: 'queue', resume: true });
  }));
  // The one hook that may reject: the rejection refuses this call alone, and the
  // model is told why. A crash inside Harbor still lets the call through.
  await ctx.tool.hook('execute.before', async (event) => {
    const namespace = event.info && event.info.options && event.info.options.namespace;
    const reason = await harbor.before(event.sessionID, event.tool, event.input, namespace);
    if (reason !== '') throw new Error(reason);
  });
  await ctx.tool.hook('execute.after', quiet(async (event) => {
    if (event.status !== 'completed') return;
    const namespace = event.info && event.info.options && event.info.options.namespace;
    const text = await harbor.after(event.sessionID, event.tool, event.input, event.result, namespace);
    appendToResult(event.result, text);
  }));
  return () => harbor.close();
}

// ─── OpenCode 1.x ──────────────────────────────────────────────────────────

/** 1.x messages ({info, parts}) in the 2.x shape the transcript reader takes. */
export function v1Messages(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const info = (row && row.info) || {};
    const parts = Array.isArray(row && row.parts) ? row.parts : [];
    const created = info.time && info.time.created;
    if (info.role === 'user') {
      const text = parts.filter((part) => part && part.type === 'text' && !part.synthetic).map((part) => str(part.text)).join('\n');
      if (text !== '') out.push({ type: 'user', id: str(info.id), time: { created }, text });
      continue;
    }
    if (info.role !== 'assistant') continue;
    const content = [];
    for (const part of parts) {
      if (!part) continue;
      if (part.type === 'text') content.push({ type: 'text', text: str(part.text) });
      if (part.type === 'tool') {
        const state = part.state || {};
        content.push({ type: 'tool', id: str(part.callID), name: str(part.tool), state: { status: state.status, input: state.input, content: str(state.output), error: state.status === 'error' ? { message: str(state.error) } : undefined } });
      }
    }
    out.push({ type: 'assistant', id: str(info.id), time: { created }, content });
  }
  return out;
}

/** The MCP server names in a 1.x config, for telling an MCP tool from a built-in one. */
function v1Servers(config) {
  const mcp = config && config.mcp;
  return mcp && typeof mcp === 'object' ? Object.keys(mcp) : [];
}

/** How long a tool call waits for the MCP server names before it is checked without them. */
const V1_SERVERS_WAIT_MS = 2000;

/** 1.x: default.server(input) returns the hooks object. */
async function server(input) {
  const client = input.client;
  // Never ask OpenCode for its config while the plugin loads: 1.x answers the client from the
  // server that is loading this plugin, so the call never returns and OpenCode hangs at start
  // for good (seen with 1.19.6, before the first model call). Asked on the first prompt.
  let servers = [];
  let loading = null;
  const loadServers = () => {
    if (loading === null) {
      loading = Promise.resolve()
        .then(() => client.config.get())
        .then((config) => { servers = v1Servers(config && config.data); })
        .catch(() => {});
    }
    return loading;
  };
  const harbor = createHarbor(HARBOR, {
    directory: str(input.directory) || process.cwd(),
    session: async (id) => {
      const answer = await client.session.get({ path: { id } });
      return answer && answer.data;
    },
    messages: async (id) => {
      const answer = await client.session.messages({ path: { id } });
      return v1Messages(answer && answer.data);
    },
    servers: () => servers,
  });
  return {
    'chat.message': async (meta, output) => {
      loadServers();
      try {
        const parts = output && Array.isArray(output.parts) ? output.parts : [];
        const text = parts.filter((part) => part && part.type === 'text' && !part.synthetic).map((part) => str(part.text)).join('\n');
        if (meta && typeof meta.sessionID === 'string' && text !== '') await harbor.prompt(meta.sessionID, text);
      } catch {}
    },
    'experimental.chat.system.transform': async (meta, output) => {
      try {
        if (!meta || typeof meta.sessionID !== 'string') return;
        const text = await harbor.system(meta.sessionID);
        if (text !== '' && output && Array.isArray(output.system)) output.system.push(text);
      } catch {}
    },
    'tool.execute.before': async (meta, output) => {
      await Promise.race([loadServers(), new Promise((done) => { const timer = setTimeout(done, V1_SERVERS_WAIT_MS); if (timer.unref) timer.unref(); })]);
      const reason = await harbor.before(meta.sessionID, meta.tool, output && output.args, '');
      if (reason !== '') throw new Error(reason);
    },
    'tool.execute.after': async (meta, output) => {
      try {
        const text = await harbor.after(meta.sessionID, meta.tool, meta.args, output && output.output, '');
        if (text !== '' && output && typeof output.output === 'string') output.output = output.output + '\n\n' + text;
      } catch {}
    },
    'experimental.session.compacting': async (meta) => {
      try { await harbor.compacting(meta.sessionID); } catch {}
    },
    event: async ({ event }) => {
      try {
        if (!event || event.type !== 'session.idle') return;
        const sessionID = str(event.properties && event.properties.sessionID);
        if (sessionID === '') return;
        const ask = await harbor.idle(sessionID);
        if (ask !== '') client.session.prompt({ path: { id: sessionID }, body: { parts: [{ type: 'text', text: ask }] } }).catch(() => {});
      } catch {}
    },
    dispose: () => harbor.close(),
  };
}

export default { id: 'harbor', setup, server };
`;
