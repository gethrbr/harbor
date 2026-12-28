// Approvals in the chat: when an agent run from the Threads page wants to do
// something that needs the person's OK, the chat asks, and the run carries on
// with the answer.
//
// Claude Code takes `--permission-prompt-tool <mcp tool>`: in `-p` it calls that
// tool with `{ tool_name, input, tool_use_id }` for each call that would prompt in a
// terminal, and reads back one text block holding JSON, either
// `{ "behavior": "allow", "updatedInput": {...} }` or
// `{ "behavior": "deny", "message": "..." }`. Harbor serves that tool itself: a
// small MCP server over Streamable HTTP on 127.0.0.1, inside the app's main process,
// that Claude Code reaches through a per-run config file (`--mcp-config`). Each run
// gets its own random token, sent as a bearer header; a request without a live
// run's token is turned away. Nothing is spawned for it, and nothing reaches the
// network: the server listens on the loopback address only.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ApprovalAsk, ApprovalAuto, ApprovalDecision, ApprovalRule } from './bridge.js';
import type { LiftedGrant } from './held-rule.js';
import { isReadOnlyCommand } from './read-only-command.js';

/** The MCP server's name in Claude Code's config. Not like a claude.ai connector's name, which the CLI refuses. */
export const APPROVAL_SERVER = 'harbor_approvals';
/** The one tool it serves. */
export const APPROVAL_TOOL = 'approve';
/** The tool as `--permission-prompt-tool` names it. */
export const PERMISSION_PROMPT_TOOL = `mcp__${APPROVAL_SERVER}__${APPROVAL_TOOL}`;
/** No answer in this long is a no. */
export const APPROVAL_TIMEOUT_MS = 10 * 60_000;
/** The most a request body may be, in bytes. */
const MAX_BODY = 1024 * 1024;
/** How often a waiting answer sends a keep-alive comment, so no client gives up on a quiet line. */
const KEEP_ALIVE_MS = 15_000;
/** The most of a command, file or input the card shows. */
export const MAX_APPROVAL_BODY = 4_000;
/** The most of the person's reason passed on to the agent. */
export const MAX_REASON = 500;

/**
 * Harbor's own MCP tools that read or record memory. Claude Code runs them without a
 * card (`--allowedTools`, and the gate lets them through if it is asked anyway): saving
 * what the person said to Harbor is Harbor's job, not a question for the person. Not
 * `harbor_revoke_learning`: taking a rule back still asks.
 */
export const HARBOR_OWN_TOOLS: readonly string[] = [
  'harbor_get_knowledge',
  'harbor_record_learning',
  'harbor_save_how_to',
  'harbor_handoff',
].map((tool) => `mcp__harbor__${tool}`);

/** Whether this is one of Harbor's own read or record tools, by its exact name. */
export function isHarborOwnTool(toolName: string): boolean {
  return HARBOR_OWN_TOOLS.includes(toolName);
}

/** The answer Claude Code reads back from the tool. */
export type PermissionAnswer =
  | { behavior: 'allow'; updatedInput: Record<string, unknown> }
  | { behavior: 'deny'; message: string };

/** One call the agent wants to make, as Claude Code asks about it. */
export interface PermissionRequest {
  toolName: string;
  input: Record<string, unknown>;
}

/** What the agent is told when the answer is no. */
export const DENIED_BY_PERSON = 'The person denied this in Harbor, so it was not run.';
export const DENIED_TIMEOUT = 'Nobody answered in Harbor within 10 minutes, so this was not run. Do not retry it; say what you needed approval for.';
export const DENIED_RUN_ENDED = 'The run ended before anyone answered, so this was not run.';
export const DENIED_SELF = "This tool is Harbor's own approval prompt. Agents do not call it.";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** At most `max` characters, with a plain marker when cut. */
function clip(value: string, max = MAX_APPROVAL_BODY): string {
  return value.length <= max ? value : `${value.slice(0, max)}\n... (${(value.length - max).toLocaleString('en-US')} more characters)`;
}

/** One short line: spaces folded, at most 200 characters. */
function oneLine(value: string): string {
  const line = value.replace(/\s+/g, ' ').trim();
  return line.length <= 200 ? line : `${line.slice(0, 197)}...`;
}

/** `mcp__server__tool` as the person reads it: "tool on server". */
function mcpName(toolName: string): string | null {
  const match = /^mcp__(.+?)__(.+)$/.exec(toolName);
  return match === null ? null : `${match[2]} on ${match[1]}`;
}

/** The input as readable JSON for the card, clipped. */
function inputJson(input: Record<string, unknown>): string | null {
  if (Object.keys(input).length === 0) return null;
  try {
    return clip(JSON.stringify(input, null, 2));
  } catch {
    return null;
  }
}

/**
 * The "Allow for this chat" answers one chat has given, kept while the app runs, so a
 * later run in the same chat is answered by Harbor without a card. Each has an id the
 * chat's "Harbor allowed" line names, so one click forgets it.
 */
export class ChatGrants {
  /** Grant id by what it covers ({@link alwaysKey}). */
  private readonly byKey = new Map<string, string>();

  constructor(private readonly newId: () => string = randomUUID) {}

  /** The grant that covers this key, or null. */
  find(key: string): string | null {
    return this.byKey.get(key) ?? null;
  }

  /** Grant this key; answers its id (the same one when it was granted already). */
  add(key: string): string {
    const known = this.byKey.get(key);
    if (known !== undefined) return known;
    const grantId = this.newId();
    this.byKey.set(key, grantId);
    return grantId;
  }

  /** Forget one grant: the next such call asks again. False when no such grant. */
  forget(grantId: string): boolean {
    for (const [key, id] of this.byKey) {
      if (id === grantId) {
        this.byKey.delete(key);
        return true;
      }
    }
    return false;
  }

  /** How many grants the chat holds. */
  get size(): number {
    return this.byKey.size;
  }
}

/** What "Allow for this chat" covers: the exact command for a shell, the whole tool for anything else. */
export function alwaysKey(toolName: string, input: Record<string, unknown>): string {
  return toolName === 'Bash' ? `Bash\u0000${text(input['command']).trim()}` : toolName;
}

/**
 * The card's fields for one call: what kind of thing it is, the one line it
 * names, and the detail under it (the command in full, the change as before and
 * after, the file's new text, or the input as JSON).
 */
export function describeAsk(toolName: string, input: Record<string, unknown>): Omit<ApprovalAsk, 'approvalId' | 'cwd' | 'expiresAt'> {
  const base = { tool: toolName, note: null, body: null, diff: null, file: null, rule: null };
  switch (toolName) {
    case 'Bash': {
      const command = text(input['command']);
      const note = text(input['description']).trim();
      return { ...base, action: 'run', detail: oneLine(command) || 'a command', note: note === '' ? null : oneLine(note), body: clip(command), scope: 'this exact command' };
    }
    case 'Edit':
    case 'MultiEdit': {
      const file = text(input['file_path']);
      const edits = toolName === 'Edit' ? [input] : Array.isArray(input['edits']) ? input['edits'].filter(isObject) : [];
      const before = edits.map((edit) => text(edit['old_string'])).join('\n...\n');
      const after = edits.map((edit) => text(edit['new_string'])).join('\n...\n');
      return { ...base, action: 'edit', detail: oneLine(file) || 'a file', file: file || null, diff: { before: clip(before), after: clip(after) }, scope: `every ${toolName}` };
    }
    case 'Write': {
      const file = text(input['file_path']);
      return { ...base, action: 'write', detail: oneLine(file) || 'a file', file: file || null, body: clip(text(input['content'])), scope: 'every Write' };
    }
    case 'NotebookEdit': {
      const file = text(input['notebook_path']);
      return { ...base, action: 'edit', detail: oneLine(file) || 'a notebook', file: file || null, body: clip(text(input['new_source'])), scope: 'every NotebookEdit' };
    }
    case 'WebFetch': {
      const url = text(input['url']);
      const note = text(input['prompt']).trim();
      return { ...base, action: 'fetch', detail: oneLine(url) || 'a page', note: note === '' ? null : oneLine(note), scope: 'every WebFetch' };
    }
    case 'WebSearch':
      return { ...base, action: 'fetch', detail: oneLine(text(input['query'])) || 'the web', scope: 'every WebSearch' };
    default: {
      const named = mcpName(toolName);
      const found = ['command', 'file_path', 'path', 'url', 'pattern'].map((key) => text(input[key])).find((value) => value.trim() !== '');
      return { ...base, action: 'use', detail: oneLine(found ?? named ?? toolName), note: named, body: inputJson(input), scope: `every ${named ?? toolName}` };
    }
  }
}

/** What one run's approvals send the page, and how they hear the run is over. */
export interface RunGateOptions {
  cwd: string;
  /** A call needs the person: show the card. */
  onAsk: (ask: ApprovalAsk) => void;
  /** A card is answered, by the person or by the clock. */
  onSettled: (approvalId: string, decision: 'allow' | 'deny') => void;
  /**
   * The Harbor rule that made the agent ask, when one did (`held-rule.ts`); null
   * or absent when nothing but the agent's own prompt is behind it.
   */
  ruleFor?: (request: PermissionRequest) => ApprovalRule | null;
  /**
   * The chat's "Allow for this chat" answers. Shared by every run in the chat, so a
   * yes given in one run answers the same call in the next; a gate of its own when absent.
   */
  grants?: ChatGrants;
  /**
   * A person's `harbor allow-once` that let this exact call through the guard moments ago
   * (`held-rule.ts`), or null. Absent: none is looked for.
   */
  liftedFor?: (request: PermissionRequest) => LiftedGrant | null;
  /** Harbor answered an ask itself, from a yes the person gave before or a command that only reads: the chat says so. */
  onAuto?: (auto: Omit<ApprovalAuto, 'count'>) => void;
  timeoutMs?: number;
  newId?: () => string;
  now?: () => number;
}

interface Pending {
  key: string;
  input: Record<string, unknown>;
  resolve: (answer: PermissionAnswer) => void;
  timer: NodeJS.Timeout;
}

/** One run's approvals: the cards waiting, and what "Allow for this chat" has allowed. */
export class RunGate {
  readonly token = randomBytes(32).toString('base64url');
  private readonly pending = new Map<string, Pending>();
  private readonly grants: ChatGrants;
  private readonly timeoutMs: number;
  private readonly newId: () => string;
  private readonly now: () => number;
  private closed = false;

  constructor(private readonly options: RunGateOptions) {
    this.timeoutMs = options.timeoutMs ?? APPROVAL_TIMEOUT_MS;
    this.newId = options.newId ?? randomUUID;
    this.now = options.now ?? Date.now;
    this.grants = options.grants ?? new ChatGrants(this.newId);
  }

  /**
   * The agent asks. Answered at once, with no card, when the person already said yes:
   * "Allow for this chat" on the same command or tool earlier in this chat, or their
   * `harbor allow-once` for this exact call. A shell command Harbor can prove only
   * reads (`read-only-command.ts`) is answered too, in every mode. A Harbor rule that
   * holds the call (a guardrail in Hold) always asks: it means "ask me every time".
   * Harbor's own read and record tools go through silently. Anything else waits for
   * the person. The order: own tools, the rule, read-only, then the person's yeses.
   */
  ask(request: PermissionRequest): Promise<PermissionAnswer> {
    const { toolName, input } = request;
    if (this.closed) return Promise.resolve({ behavior: 'deny', message: DENIED_RUN_ENDED });
    if (toolName === PERMISSION_PROMPT_TOOL) return Promise.resolve({ behavior: 'deny', message: DENIED_SELF });
    if (isHarborOwnTool(toolName)) return Promise.resolve({ behavior: 'allow', updatedInput: input });
    const key = alwaysKey(toolName, input);
    const rule = this.ruleOf(request);
    if (rule === null && toolName === 'Bash' && isReadOnlyCommand(text(input['command']))) {
      this.autoAnswered(request, { why: 'read-only', grantId: null, rule: null, reason: null });
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    const grantId = rule === null ? this.grants.find(key) : null;
    if (grantId !== null) {
      this.autoAnswered(request, { why: 'chat', grantId, rule: null, reason: null });
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    const lifted = rule === null ? this.liftedOf(request) : null;
    if (lifted !== null) {
      this.autoAnswered(request, { why: 'allow-once', grantId: null, rule: lifted.rule, reason: lifted.reason });
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    const approvalId = this.newId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.settle(approvalId, { behavior: 'deny', message: DENIED_TIMEOUT })) this.options.onSettled(approvalId, 'deny');
      }, this.timeoutMs);
      timer.unref();
      this.pending.set(approvalId, { key, input, resolve, timer });
      this.options.onAsk({
        approvalId,
        cwd: this.options.cwd,
        expiresAt: new Date(this.now() + this.timeoutMs).toISOString(),
        ...describeAsk(toolName, input),
        rule,
      });
    });
  }

  /** The person's answer to one card. False when no such card waits. */
  answer(approvalId: string, decision: ApprovalDecision, reason?: string): boolean {
    const waiting = this.pending.get(approvalId);
    if (waiting === undefined) return false;
    if (decision === 'deny') {
      const why = (reason ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_REASON);
      this.settle(approvalId, { behavior: 'deny', message: why === '' ? DENIED_BY_PERSON : `${DENIED_BY_PERSON} Their reason: ${why}` });
      this.options.onSettled(approvalId, 'deny');
      return true;
    }
    if (decision === 'allow-always') {
      this.grants.add(waiting.key);
      // Other cards this answer covers go through too.
      for (const [id, other] of [...this.pending]) {
        if (id !== approvalId && other.key === waiting.key) {
          this.settle(id, { behavior: 'allow', updatedInput: other.input });
          this.options.onSettled(id, 'allow');
        }
      }
    }
    this.settle(approvalId, { behavior: 'allow', updatedInput: waiting.input });
    this.options.onSettled(approvalId, 'allow');
    return true;
  }

  /**
   * The answer ended but its agent still runs: every card still waiting is a no, and
   * the gate stays open. Claude Code may take a turn of its own later (a background
   * command it started finished), and that turn's asks must still reach you: closed
   * here, they were refused unseen.
   */
  endAnswer(): void {
    for (const id of [...this.pending.keys()]) this.settle(id, { behavior: 'deny', message: DENIED_RUN_ENDED });
  }

  /** The run is over: every card still waiting is a no, and no more are asked. */
  close(): void {
    this.closed = true;
    for (const id of [...this.pending.keys()]) this.settle(id, { behavior: 'deny', message: DENIED_RUN_ENDED });
  }

  /** The rule behind an ask, or null; a reader that fails names none. */
  private ruleOf(request: PermissionRequest): ApprovalRule | null {
    try {
      return this.options.ruleFor?.(request) ?? null;
    } catch {
      return null;
    }
  }

  /** A person's allow-once for this exact call, or null; a reader that fails finds none. */
  private liftedOf(request: PermissionRequest): LiftedGrant | null {
    try {
      return this.options.liftedFor?.(request) ?? null;
    } catch {
      return null;
    }
  }

  /** Tell the chat Harbor answered this ask itself, and why. */
  private autoAnswered(request: PermissionRequest, source: Pick<ApprovalAuto, 'why' | 'grantId' | 'rule' | 'reason'>): void {
    const { action, detail } = describeAsk(request.toolName, request.input);
    try {
      this.options.onAuto?.({ autoId: this.newId(), tool: request.toolName, action, detail, ...source, at: new Date(this.now()).toISOString() });
    } catch {
      // The answer stands; only the chat's line is lost.
    }
  }

  /** How many cards wait now. */
  get waiting(): number {
    return this.pending.size;
  }

  private settle(approvalId: string, answer: PermissionAnswer): boolean {
    const waiting = this.pending.get(approvalId);
    if (waiting === undefined) return false;
    this.pending.delete(approvalId);
    clearTimeout(waiting.timer);
    waiting.resolve(answer);
    return true;
  }
}

/** A run's way in: its gate, and the config file Claude Code reads it from. */
export interface OpenGate {
  gate: RunGate;
  /** The `--mcp-config` file: readable by this user only, removed when the run ends. */
  configPath: string;
  /** The flags that turn approvals on for this run. */
  args: string[];
  close: () => void;
}

const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex');

/** JSON-RPC's reply to one message. */
type RpcReply = { jsonrpc: '2.0'; id: unknown; result: unknown } | { jsonrpc: '2.0'; id: unknown; error: { code: number; message: string } };

/** The MCP server every run's approvals go through. One per app; listens on 127.0.0.1 only. */
export class ApprovalServer {
  private server: Server | null = null;
  private port: number | null = null;
  /** Live gates by the SHA-256 of their token, so a lookup leaks nothing about a near miss. */
  private readonly gates = new Map<string, RunGate>();

  /** `timeoutMs`: how long a card waits before it is a no (10 minutes; shorter in tests). */
  constructor(private readonly defaults: { timeoutMs?: number } = {}) {}

  /** Start listening; resolves once the port is known. */
  async listen(): Promise<void> {
    if (this.server !== null) return;
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    // An answer may wait for the person for up to 10 minutes.
    server.requestTimeout = 0;
    server.headersTimeout = 30_000;
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.unref();
    const address = server.address();
    this.port = typeof address === 'object' && address !== null ? address.port : null;
  }

  /** Whether runs can ask through it yet. */
  get ready(): boolean {
    return this.port !== null;
  }

  /** The address Claude Code posts to. */
  get url(): string | null {
    return this.port === null ? null : `http://127.0.0.1:${this.port}/mcp`;
  }

  /**
   * A gate for one run, and the config file that points Claude Code at it. Null
   * until the server listens: the run then goes on as before, with nobody asked.
   */
  open(options: RunGateOptions): OpenGate | null {
    const url = this.url;
    if (url === null) return null;
    const gate = new RunGate({ timeoutMs: this.defaults.timeoutMs, ...options });
    const dir = mkdtempSync(join(tmpdir(), 'harbor-approvals-'));
    const configPath = join(dir, 'mcp.json');
    const config = {
      mcpServers: {
        [APPROVAL_SERVER]: { type: 'http', url, headers: { Authorization: `Bearer ${gate.token}` } },
      },
    };
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    const hash = hashOf(gate.token);
    this.gates.set(hash, gate);
    let closed = false;
    return {
      gate,
      configPath,
      // Harbor's own read and record tools never wait on a card.
      args: ['--mcp-config', configPath, '--permission-prompt-tool', PERMISSION_PROMPT_TOOL, '--allowedTools', HARBOR_OWN_TOOLS.join(',')],
      close: () => {
        if (closed) return;
        closed = true;
        gate.close();
        this.gates.delete(hash);
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  /** Stop listening: the app is quitting. */
  close(): void {
    for (const gate of this.gates.values()) gate.close();
    this.gates.clear();
    this.server?.close();
    this.server = null;
    this.port = null;
  }

  private gateOf(req: IncomingMessage): RunGate | null {
    const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '');
    return match === null ? null : (this.gates.get(hashOf(match[1])) ?? null);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A client that hangs up while a card waits: its writes go nowhere, quietly.
    res.on('error', () => undefined);
    const plain = (status: number, body = ''): void => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(body);
    };
    // A page in a browser sends an Origin; Claude Code does not. Nothing from a page is served.
    if (req.headers.origin !== undefined) return plain(403, 'Forbidden');
    if (req.headers.host !== `127.0.0.1:${this.port}`) return plain(403, 'Forbidden');
    if ((req.url ?? '').split('?')[0] !== '/mcp') return plain(404, 'Not found');
    const gate = this.gateOf(req);
    if (gate === null) return plain(401, 'Unauthorized');
    if (req.method === 'DELETE') return plain(200);
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST, DELETE');
      return plain(405, 'Method not allowed');
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      if (err instanceof BodyTooLarge) res.setHeader('Connection', 'close');
      return plain(err instanceof BodyTooLarge ? 413 : 400, 'Bad request');
    }
    const messages = Array.isArray(body) ? body : [body];
    const replies: Promise<RpcReply | null>[] = messages.map((message) => this.answerRpc(gate, message));
    const streams = /text\/event-stream/.test(req.headers.accept ?? '');
    const waits = messages.some((message) => isObject(message) && message['method'] === 'tools/call');
    if (waits && streams) {
      // A call waits on the person: answer as an event stream, with a quiet comment
      // now and then so the line never looks dead.
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': waiting\n\n');
      const keepAlive = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(keepAlive);
          return;
        }
        res.write(': waiting\n\n');
      }, KEEP_ALIVE_MS);
      keepAlive.unref();
      res.once('close', () => clearInterval(keepAlive));
      const done = (await Promise.all(replies)).filter((reply): reply is RpcReply => reply !== null);
      clearInterval(keepAlive);
      if (res.writableEnded || res.destroyed) return;
      for (const reply of done) res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
      res.end();
      return;
    }
    const done = (await Promise.all(replies)).filter((reply): reply is RpcReply => reply !== null);
    if (done.length === 0) return plain(202);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(Array.isArray(body) ? done : done[0]));
  }

  /** One JSON-RPC message answered; null for a notification. */
  private async answerRpc(gate: RunGate, message: unknown): Promise<RpcReply | null> {
    if (!isObject(message) || typeof message['method'] !== 'string') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
    }
    const { id, method } = message;
    if (id === undefined) return null;
    const params = isObject(message['params']) ? message['params'] : {};
    const result = (value: unknown): RpcReply => ({ jsonrpc: '2.0', id, result: value });
    switch (method) {
      case 'initialize':
        return result({
          protocolVersion: typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'harbor-approvals', version: '1.0.0' },
        });
      case 'ping':
        return result({});
      case 'tools/list':
        return result({ tools: [APPROVE_TOOL] });
      case 'tools/call': {
        const args = isObject(params['arguments']) ? params['arguments'] : {};
        if (params['name'] !== APPROVAL_TOOL || typeof args['tool_name'] !== 'string') {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown tool or missing tool_name' } };
        }
        const answer = await gate.ask({ toolName: args['tool_name'], input: isObject(args['input']) ? args['input'] : {} });
        return result({ content: [{ type: 'text', text: JSON.stringify(answer) }] });
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  }
}

/** The tool as `tools/list` offers it. */
const APPROVE_TOOL = {
  name: APPROVAL_TOOL,
  description: "Harbor's approval prompt. Claude Code calls it by itself when a tool needs the person's OK; never call it directly.",
  inputSchema: {
    type: 'object',
    properties: {
      tool_name: { type: 'string', description: 'The tool that wants to run.' },
      input: { type: 'object', description: 'Its input.' },
      tool_use_id: { type: 'string' },
    },
    required: ['tool_name', 'input'],
  },
};

class BodyTooLarge extends Error {}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      // Too much: say so, and let the rest drain unread.
      if (size > MAX_BODY) reject(new BodyTooLarge());
      else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
