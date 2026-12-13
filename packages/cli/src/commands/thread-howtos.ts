// The how-tos an agent saved during a session with Harbor's own tool (`harbor_save_how_to`),
// read from the agent's transcript: the call's title and, from Harbor's answer to it,
// whether the page went live or waits for a person. A call Harbor refused, or one that
// changed nothing, is left out: nothing was saved. Reads only.

/** One how-to the agent saved in this session. */
export interface ThreadHowTo {
  /** When the agent made the call, ISO. */
  readonly at: string;
  /** The page's title, as the agent gave it. */
  readonly title: string;
  /** `live`: agents get it now; `waiting`: it waits for a person in Review. */
  readonly state: 'live' | 'waiting';
  /** The index in `messages` of the person's message whose turn it happened in, or null. */
  readonly messageIndex: number | null;
}

/** A saved how-to before it is placed in the chat. */
export type FoundHowTo = Omit<ThreadHowTo, 'messageIndex'>;

/** The tool's name, bare or as an agent names an MCP server's tool (`mcp__harbor__harbor_save_how_to`). */
const SAVE_TOOL = /(?:^|[_.:/])harbor_save_how_to$/;

/** The title's longest length, as the tool takes it. */
const TITLE_MAX = 120;

export function isSaveHowToTool(name: unknown): boolean {
  return typeof name === 'string' && SAVE_TOOL.test(name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every string inside a value, however deep. */
function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const each of value) stringsIn(each, out);
  else if (isRecord(value)) for (const each of Object.values(value)) stringsIn(each, out);
  return out;
}

/** A string that may be JSON, read as JSON when it is; else the string itself. */
function maybeJson(text: string): unknown {
  const head = text.trimStart();
  if (!head.startsWith('{') && !head.startsWith('[')) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Where the save stands, from the words of Harbor's answer, or null when nothing was
 * saved (refused, failed, or the same text again). The answers are the tool's own
 * sentences (`mcp-server/src/tools/save-how-to.ts`): `Saved "..."` or `Updated "..."`,
 * and "waits for a person" when it is held.
 */
export function savedState(answer: unknown): FoundHowTo['state'] | null {
  for (const text of stringsIn(answer).flatMap((each) => stringsIn(maybeJson(each)))) {
    const words = text.trim();
    if (!/^(?:Saved|Updated) "/.test(words)) continue;
    return words.includes('waits for a person') ? 'waiting' : 'live';
  }
  return null;
}

/** The call's title, or null when it has none. */
function titleOf(input: unknown): string | null {
  const args = typeof input === 'string' ? maybeJson(input) : input;
  if (!isRecord(args)) return null;
  const title = args['title'];
  if (typeof title !== 'string') return null;
  const trimmed = title.replace(/\s+/g, ' ').trim();
  return trimmed === '' ? null : trimmed.slice(0, TITLE_MAX);
}

function timeOf(row: Record<string, unknown>): string | null {
  const at = row['timestamp'];
  return typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : null;
}

/** The calls waiting for their answer, then the saves, in the order the calls were made. */
function collector(): {
  call: (id: string, at: string | null, title: string | null) => void;
  answer: (id: string, answer: unknown, failed: boolean) => void;
  /** A call still waits for its answer. */
  waiting: () => boolean;
  done: () => FoundHowTo[];
} {
  const calls = new Map<string, { at: string | null; title: string | null; order: number }>();
  const found: (FoundHowTo & { order: number })[] = [];
  return {
    call: (id, at, title) => {
      if (!calls.has(id)) calls.set(id, { at, title, order: calls.size });
    },
    answer: (id, answer, failed) => {
      const call = calls.get(id);
      if (call === undefined || call.title === null || call.at === null || failed) return;
      calls.delete(id);
      const state = savedState(answer);
      if (state !== null) found.push({ at: call.at, title: call.title, state, order: call.order });
    },
    waiting: () => calls.size > 0,
    done: () => found.sort((a, b) => a.order - b.order).map(({ at, title, state }) => ({ at, title, state })),
  };
}

/**
 * The how-tos a Claude Code session saved: each `harbor_save_how_to` call (a `tool_use`
 * on an assistant line) matched to its `tool_result` on a later line. A line that is not
 * JSON is skipped.
 */
export async function howTosFromLines(source: AsyncIterable<string> | Iterable<string>): Promise<FoundHowTo[]> {
  const saves = collector();
  for await (const line of source) {
    // Only a line naming the tool, or an answer while a call waits for one, is read.
    if (!line.includes('harbor_save_how_to') && !(saves.waiting() && line.includes('"tool_result"'))) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row)) continue;
    const message = row['message'];
    const content = isRecord(message) ? message['content'] : null;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block['type'] === 'tool_use' && isSaveHowToTool(block['name']) && typeof block['id'] === 'string') {
        saves.call(block['id'], timeOf(row), titleOf(block['input']));
      } else if (block['type'] === 'tool_result' && typeof block['tool_use_id'] === 'string') {
        saves.answer(block['tool_use_id'], block['content'], block['is_error'] === true);
      }
    }
  }
  return saves.done();
}

/**
 * The how-tos a Codex session saved. Codex writes an MCP call as `mcp_tool_call_end`
 * (the call and its answer on one line), and its newer rollouts as a `function_call`
 * with a later `function_call_output`; both are read, each call once. A line that is
 * not JSON is skipped.
 */
export async function howTosFromCodexLines(source: AsyncIterable<string> | Iterable<string>): Promise<FoundHowTo[]> {
  const saves = collector();
  const ended = new Set<string>();
  for await (const line of source) {
    if (!line.includes('harbor_save_how_to') && !(saves.waiting() && line.includes('function_call_output'))) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row)) continue;
    const payload = isRecord(row['payload']) ? row['payload'] : row;
    const kind = payload['type'];
    const callId = typeof payload['call_id'] === 'string' ? payload['call_id'] : null;
    if (kind === 'mcp_tool_call_end') {
      const invocation = payload['invocation'];
      if (!isRecord(invocation) || !isSaveHowToTool(invocation['tool'])) continue;
      const id = callId ?? `end-${ended.size}`;
      if (ended.has(id)) continue;
      ended.add(id);
      saves.call(id, timeOf(row), titleOf(invocation['arguments']));
      const result = payload['result'];
      const failed = isRecord(result) && 'Err' in result;
      saves.answer(id, isRecord(result) && 'Ok' in result ? result['Ok'] : result, failed);
    } else if (kind === 'function_call' && callId !== null && isSaveHowToTool(payload['name'])) {
      if (ended.has(callId)) continue;
      saves.call(callId, timeOf(row), titleOf(payload['arguments']));
    } else if (kind === 'function_call_output' && callId !== null && !ended.has(callId)) {
      ended.add(callId);
      saves.answer(callId, payload['output'], false);
    }
  }
  return saves.done();
}
