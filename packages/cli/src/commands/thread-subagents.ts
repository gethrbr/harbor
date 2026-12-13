// The subagents a Claude Code chat started with its `Agent` tool (`Task` in older versions),
// for the Threads page: what each was asked, whether it is still working, its last step,
// and what it answered. Read in the same pass that counts the chat's tokens
// (`usageFromLines` in `thread.ts`): that pass already parses the main transcript's
// assistant and user lines and every subagent file's assistant lines, so this only looks
// at rows already parsed and adds no read of its own.
//
// Where each fact comes from, in Claude Code 2.1:
// - the call: a `tool_use` block named `Agent` or `Task` on a main assistant line, with
//   `description`, `subagent_type`, `prompt`, and `run_in_background` or `name` (a teammate);
// - its result: the `tool_result` for that id on a main user line. `toolUseResult.status`
//   is `completed` (with `content`, `totalDurationMs`, `totalToolUseCount`), or
//   `async_launched` / `teammate_spawned` for one that runs on in the background, with its
//   `agentId`; `is_error` marks a call that failed;
// - a background agent's end: a later user line holding a `<task-notification>` that names
//   the `<tool-use-id>` with its `<status>` (completed, failed, stopped), `<result>` and
//   `<usage>` (`tool_uses`, `duration_ms`);
// - its own work: `<session>/subagents/agent-<agentId>.jsonl`, whose first line is the
//   prompt it was given and whose assistant lines hold its tool calls and words. A file
//   is matched to its call by `agentId`, or, while a call has no result yet, by its prompt.
// A subagent's own subagents write files in the same folder; their calls sit in a subagent
// file, not the main transcript, so they are never listed as the chat's own.
//
// Codex has no subagents today, and the agents read from records (Copilot, Gemini CLI,
// OpenCode) are not covered: they are left out, not guessed.

/** One tool call a subagent made: its tool and what it touched, on one line. */
export interface ThreadSubagentStep {
  readonly name: string;
  /** The command, file, pattern or address it was given, on one short line; empty when none. */
  readonly detail: string;
}

/** Where a subagent stands. */
export type ThreadSubagentStatus = 'running' | 'done' | 'failed' | 'stopped';

/** One subagent the chat's agent started, as the Threads page shows it. */
export interface ThreadSubagent {
  /** The `Agent` call's tool-use id: stable while the subagent runs and after. */
  readonly id: string;
  /** Claude Code's id for the subagent, once its result or file says; null before. */
  readonly agentId: string | null;
  /** What it was sent to do, in the agent's own few words. */
  readonly description: string;
  /** Its kind (`subagent_type`, e.g. `Explore`); `general-purpose` when the call named none. */
  readonly type: string;
  /** A teammate's name, when the call gave one; null otherwise. */
  readonly name: string | null;
  /** True when it ran on in the background (`run_in_background`, or a teammate). */
  readonly background: boolean;
  /**
   * `running`: no result yet and its transcript moved in the last {@link SUBAGENT_FRESH_MS};
   * `done`: it answered; `failed`: its call or run failed; `stopped`: it was stopped, or
   * went quiet mid-work with no result.
   */
  readonly status: ThreadSubagentStatus;
  /** When the call was made, ISO, or null when the line does not say. */
  readonly startedAt: string | null;
  /** When it ended, ISO; null while running or when nothing says. */
  readonly endedAt: string | null;
  /** How long it took, from Claude Code's own count or the two times; null while running. */
  readonly durationMs: number | null;
  /** How many tool calls it made. */
  readonly steps: number;
  /** Its newest tool call, for "Reading src/app.ts" while it runs; null before any. */
  readonly lastStep: ThreadSubagentStep | null;
  /** Its newest tool calls, oldest first, at most {@link SUBAGENT_STEPS_MAX}. */
  readonly recentSteps: readonly ThreadSubagentStep[];
  /** What it answered, trimmed to {@link SUBAGENT_ANSWER_MAX} characters; for a failed one, why. Null before any. */
  readonly answer: string | null;
  /** The index in `messages` of the person's message whose turn started it, or null. */
  readonly messageIndex: number | null;
}

/** A subagent before it is placed in the chat. */
export type FoundSubagent = Omit<ThreadSubagent, 'messageIndex'>;

/**
 * How long a subagent with no result can go without writing and still be called running.
 * A tool call writes nothing until it returns, and a shell command may take Claude Code's
 * longest timeout (10 minutes), so the window is longer than that.
 */
export const SUBAGENT_FRESH_MS = 15 * 60_000;

/** The most recent steps one subagent carries. */
export const SUBAGENT_STEPS_MAX = 30;

/** The longest answer one subagent carries: a longer one is cut at its head. */
export const SUBAGENT_ANSWER_MAX = 6_000;

/** The most subagents one chat carries: the newest. */
export const SUBAGENTS_MAX = 200;

/** The longest step detail kept. */
const DETAIL_MAX = 160;

/** The longest description kept. */
const DESCRIPTION_MAX = 200;

/** How much of a prompt's head is compared to tell which file a call's subagent writes. */
const PROMPT_HEAD = 240;

const AGENT_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function countOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

/** Whitespace folded, for comparing a prompt to the head of a subagent file. */
function folded(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** One line for a tool call: its command, file, pattern or address (`toolDetail` in the desktop app reads the same fields). */
export function stepDetail(input: unknown): string {
  if (!isRecord(input)) return '';
  for (const key of ['command', 'file_path', 'notebook_path', 'pattern', 'url', 'query', 'path', 'description']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim() !== '') return oneLine(value, DETAIL_MAX);
  }
  return '';
}

/** An answer as kept: trimmed, at most {@link SUBAGENT_ANSWER_MAX} characters. */
function answerOf(text: string | null): string | null {
  if (text === null) return null;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  return trimmed.length <= SUBAGENT_ANSWER_MAX ? trimmed : `${trimmed.slice(0, SUBAGENT_ANSWER_MAX).trimEnd()}…`;
}

/** The text blocks of a content value (a string, or an array of blocks), joined. */
function textOf(content: unknown, skip?: (text: string) => boolean): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block['type'] !== 'text' || typeof block['text'] !== 'string') continue;
    if (skip?.(block['text'])) continue;
    parts.push(block['text']);
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

/** Claude Code's own trailer on a finished call's result ("agentId: ... <usage>..."), not the subagent's words. */
const RESULT_TRAILER = /^\s*agentId: /;

/** One tag's text in a task notification, or null. */
function tagText(text: string, tag: string): string | null {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text);
  return match ? match[1] : null;
}

/** A number on a `<usage>` line ("duration_ms: 43701"), or null. */
function usageNumber(usage: string | null, key: string): number | null {
  if (usage === null) return null;
  const match = new RegExp(`${key}:\\s*(\\d+)`).exec(usage);
  return match ? Number(match[1]) : null;
}

const NOTIFIED_STATUS: Readonly<Record<string, ThreadSubagentStatus>> = {
  completed: 'done',
  failed: 'failed',
  stopped: 'stopped',
  killed: 'stopped',
  cancelled: 'stopped',
};

interface Call {
  id: string;
  description: string;
  type: string | null;
  name: string | null;
  prompt: string;
  background: boolean;
  startedAt: string | null;
  agentId: string | null;
  status: ThreadSubagentStatus | null;
  endedAt: string | null;
  durationMs: number | null;
  toolUses: number | null;
  answer: string | null;
}

interface SubFile {
  agentId: string | null;
  prompt: string | null;
  stepIds: Set<string>;
  steps: ThreadSubagentStep[];
  lastText: string | null;
  lastAt: number;
  /** The last assistant line ended its turn (`stop_reason: end_turn`): it is waiting, not working. */
  ended: boolean;
  claimed: boolean;
}

/** `agent-<agentId>.jsonl` names the subagent's id. */
function agentIdOfFile(file: string): string | null {
  const name = file.split(/[\\/]/).pop() ?? '';
  const match = /^agent-(.+)\.jsonl$/.exec(name);
  return match ? match[1] : null;
}

/** Collects a chat's subagents from rows another pass has already parsed. */
export interface SubagentTally {
  /** A row of the main transcript. */
  main(row: Record<string, unknown>): void;
  /** A row of one subagent's file. */
  sub(file: string, row: Record<string, unknown>): void;
  /** The subagents, oldest first, at most {@link SUBAGENTS_MAX}; `now` judges which still run. */
  done(now: number): FoundSubagent[];
}

export function subagentTally(): SubagentTally {
  const calls = new Map<string, Call>();
  const files = new Map<string, SubFile>();

  const onCall = (block: Record<string, unknown>, at: string | null): void => {
    const id = stringOrNull(block['id']);
    if (id === null || !AGENT_TOOLS.has(String(block['name'])) || calls.has(id)) return;
    const input = isRecord(block['input']) ? block['input'] : {};
    const name = stringOrNull(input['name']);
    const background = input['run_in_background'] === true || input['run_in_background'] === 'true' || name !== null;
    calls.set(id, {
      id,
      description: oneLine(stringOrNull(input['description']) ?? 'Subagent', DESCRIPTION_MAX),
      type: stringOrNull(input['subagent_type']),
      name,
      prompt: typeof input['prompt'] === 'string' ? input['prompt'] : '',
      background,
      startedAt: at,
      agentId: null,
      status: null,
      endedAt: null,
      durationMs: null,
      toolUses: null,
      answer: null,
    });
  };

  const onResult = (block: Record<string, unknown>, row: Record<string, unknown>, at: string | null): void => {
    const call = calls.get(String(block['tool_use_id']));
    if (call === undefined) return;
    const result = isRecord(row['toolUseResult']) ? row['toolUseResult'] : null;
    call.agentId = stringOrNull(result?.['agentId']) ?? call.agentId;
    call.type ??= stringOrNull(result?.['agentType']);
    if (block['is_error'] === true) {
      call.status = 'failed';
      call.endedAt = at;
      call.answer = answerOf(textOf(block['content']) ?? 'The agent could not start.');
      return;
    }
    const status = stringOrNull(result?.['status']);
    if (status === 'async_launched' || status === 'teammate_spawned') {
      call.background = true;
      return;
    }
    call.status = 'done';
    call.endedAt = at;
    call.durationMs = countOrNull(result?.['totalDurationMs']);
    call.toolUses = countOrNull(result?.['totalToolUseCount']);
    call.answer = answerOf(textOf(result?.['content'], (text) => RESULT_TRAILER.test(text)) ?? textOf(block['content'], (text) => RESULT_TRAILER.test(text)));
  };

  const onNotification = (text: string, at: string | null): void => {
    const call = calls.get((tagText(text, 'tool-use-id') ?? '').trim());
    if (call === undefined) return;
    const status = NOTIFIED_STATUS[(tagText(text, 'status') ?? '').trim()];
    if (status === undefined) return;
    const usage = tagText(text, 'usage');
    call.status = status;
    call.endedAt = at;
    call.durationMs = usageNumber(usage, 'duration_ms') ?? call.durationMs;
    call.toolUses = usageNumber(usage, 'tool_uses') ?? call.toolUses;
    call.answer = answerOf(tagText(text, 'result')) ?? call.answer;
    call.agentId ??= stringOrNull((tagText(text, 'task-id') ?? '').trim());
  };

  return {
    main(row) {
      if (row['isSidechain'] === true) return;
      const message = row['message'];
      const content = isRecord(message) ? message['content'] : null;
      const at = isoOrNull(row['timestamp']);
      if (row['type'] === 'assistant' && Array.isArray(content)) {
        for (const block of content) if (isRecord(block) && block['type'] === 'tool_use') onCall(block, at);
        return;
      }
      if (row['type'] !== 'user' || calls.size === 0) return;
      if (Array.isArray(content)) {
        for (const block of content) if (isRecord(block) && block['type'] === 'tool_result') onResult(block, row, at);
      }
      const text = textOf(content);
      if (text !== null && text.includes('<task-notification>')) onNotification(text, at);
    },
    sub(file, row) {
      let found = files.get(file);
      if (found === undefined) {
        found = { agentId: agentIdOfFile(file), prompt: null, stepIds: new Set(), steps: [], lastText: null, lastAt: 0, ended: false, claimed: false };
        files.set(file, found);
      }
      const time = Date.parse(typeof row['timestamp'] === 'string' ? row['timestamp'] : '');
      if (Number.isFinite(time)) found.lastAt = Math.max(found.lastAt, time);
      const message = row['message'];
      if (!isRecord(message)) return;
      if (row['type'] === 'user') {
        if (found.prompt === null) found.prompt = textOf(message['content']);
        return;
      }
      if (row['type'] !== 'assistant' || !Array.isArray(message['content'])) return;
      for (const block of message['content']) {
        if (!isRecord(block)) continue;
        if (block['type'] === 'tool_use') {
          const id = stringOrNull(block['id']) ?? `step ${found.stepIds.size}`;
          if (found.stepIds.has(id)) continue;
          found.stepIds.add(id);
          found.steps.push({ name: String(block['name'] ?? 'Tool'), detail: stepDetail(block['input']) });
          if (found.steps.length > SUBAGENT_STEPS_MAX * 2) found.steps = found.steps.slice(-SUBAGENT_STEPS_MAX);
        } else if (block['type'] === 'text' && typeof block['text'] === 'string' && block['text'].trim() !== '') {
          found.lastText = block['text'];
        }
      }
      found.ended = message['stop_reason'] === 'end_turn';
    },
    done(now) {
      const byAgent = new Map<string, SubFile>();
      for (const file of files.values()) if (file.agentId !== null) byAgent.set(file.agentId, file);
      const fileOf = (call: Call): SubFile | null => {
        if (call.agentId !== null) {
          const file = byAgent.get(call.agentId);
          if (file !== undefined) return file;
        }
        // No id yet (a call still in flight): the unclaimed file that was sent its prompt.
        const head = folded(call.prompt).slice(0, PROMPT_HEAD);
        if (head === '') return null;
        for (const file of files.values()) {
          if (file.claimed || file.prompt === null) continue;
          if (folded(file.prompt).includes(head)) return file;
        }
        return null;
      };
      const found: FoundSubagent[] = [];
      for (const call of calls.values()) {
        const file = fileOf(call);
        if (file !== null) file.claimed = true;
        const steps = file?.steps ?? [];
        const startedTime = Date.parse(call.startedAt ?? '');
        const lastActive = Math.max(file?.lastAt ?? 0, Number.isFinite(startedTime) ? startedTime : 0);
        let status = call.status;
        let answer = call.answer;
        let endedAt = call.endedAt;
        if (status === null) {
          if (file?.ended) {
            // It finished its turn and is waiting (a teammate that went idle, or a background
            // agent whose result the chat has not taken in yet): its last words are its answer.
            status = 'done';
            answer = answerOf(file.lastText);
            endedAt = file.lastAt > 0 ? new Date(file.lastAt).toISOString() : null;
          } else {
            status = lastActive > 0 && now - lastActive <= SUBAGENT_FRESH_MS ? 'running' : 'stopped';
          }
        }
        const endedTime = Date.parse(endedAt ?? '');
        const durationMs =
          status === 'running'
            ? null
            : (call.durationMs ?? (Number.isFinite(startedTime) && Number.isFinite(endedTime) ? Math.max(0, endedTime - startedTime) : null));
        found.push({
          id: call.id,
          agentId: call.agentId ?? file?.agentId ?? null,
          description: call.description,
          type: call.type ?? 'general-purpose',
          name: call.name,
          background: call.background,
          status,
          startedAt: call.startedAt,
          endedAt: status === 'running' ? null : endedAt,
          durationMs,
          steps: Math.max(call.toolUses ?? 0, file?.stepIds.size ?? 0),
          lastStep: steps[steps.length - 1] ?? null,
          recentSteps: steps.slice(-SUBAGENT_STEPS_MAX),
          answer: answer ?? (status === 'done' ? answerOf(file?.lastText ?? null) : null),
        });
      }
      return found.slice(-SUBAGENTS_MAX);
    },
  };
}
