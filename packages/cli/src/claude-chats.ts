// Claude Code's own chats (`~/.claude/projects/<slug>/*.jsonl`), for `harbor threads`.
//
// Harbor's hooks keep snapshots of Claude Code sessions for 7 days, so a session that ran
// while Harbor was off, before Harbor was turned on, or more than 7 days ago has no
// snapshot. Reading Claude Code's own project folders fills those in, under the same rule
// as Antigravity's chats: only folders whose repo this machine follows, never temp folders.
//
// Reads only: each candidate file reads at most a bounded head and tail slice, so a
// hundreds-of-megabytes transcript never stalls `harbor threads`.

import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

// @ts-expect-error - a plain `.mjs` hook module with no types, matching `commands/threads.ts`.
// prettier-ignore
import { ownWords as untypedOwnWords } from '../hooks/_carried.mjs';

import { inTempFolder, REPLY_MAX, tempRoots } from './antigravity-chats.js';
import { splitInjected } from './commands/thread-injected.js';
import type { ThreadPrompt } from './commands/threads.js';

const ownWords = untypedOwnWords as (text: string) => string;

/** One Claude Code chat read from its own transcript. */
export interface ClaudeChat {
  readonly id: string;
  readonly originUrl: string;
  readonly cwd: string;
  readonly branch: string | null;
  /** ISO timestamp of the newest activity. */
  readonly at: string;
  readonly prompts: readonly ThreadPrompt[];
  readonly reply: string | null;
}

/** The most chats read from transcripts: as many as `harbor threads` shows. */
const LIST_MAX = 200;
/** Bytes read from the start and end of a transcript. */
const SLICE_BYTES = 256 * 1024;
/** Larger tail fallback when the final JSONL line exceeds `SLICE_BYTES`. */
const LARGE_TAIL_BYTES = 2 * 1024 * 1024;
/** Maximum prompts kept per chat for its title and preview. */
const MAX_PROMPTS = 4;
/** Maximum characters kept per prompt preview. */
const PROMPT_MAX = 500;
/** Batch size when summarizing candidate transcripts. */
const SUMMARY_BATCH = 32;

const CWD_REGEX = /"(?:cwd|relocatedCwd)"\s*:\s*"((?:[^"\\]|\\.)*)"/;

/** Sidechain agent files (`agent-<id>.jsonl`) are subagents, not top-level chats. */
const SUBAGENT_FILE = /^agent-/i;
/** Text a person did not type, though Claude Code files it as a user line. */
const INJECTED = /^<(command-|local-command|system-reminder|bash-|user-prompt-submit-hook|task-notification)/;
/** Claude Code's own note when the person stopped a turn. */
const INTERRUPTED = /^\[Request interrupted by user/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function clip(text: string, max: number): string {
  const clean = text.trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function tailClip(text: string, max: number): string {
  const clean = text.trim();
  if (clean.length <= max) return clean;
  const tail = clean.slice(-max);
  const nl = tail.indexOf('\n');
  return (nl >= 0 && nl < tail.length - 1 ? tail.slice(nl + 1) : tail).trim();
}

function typedText(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const { typed } = splitInjected(trimmed);
  const clean = typed.trim();
  if (clean === '' || INJECTED.test(clean) || INTERRUPTED.test(clean)) return null;
  // Unwrap carried chats before clipping to PROMPT_MAX so `</carried_chat>` is never cut off.
  const own = ownWords(clean).trim();
  return own !== '' ? own : clean;
}

function userPromptText(row: Record<string, unknown>): string | null {
  if (row['isMeta'] === true || row['isCompactSummary'] === true || row['isVisibleInTranscriptOnly'] === true) return null;
  const message = row['message'];
  if (!isRecord(message)) return null;
  const content = message['content'];
  if (typeof content === 'string') return typedText(content);
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block['type'] === 'tool_result') return null;
    if (block['type'] !== 'text' || typeof block['text'] !== 'string') continue;
    const text = typedText(block['text']);
    if (text !== null) parts.push(text);
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

function assistantReplyText(row: Record<string, unknown>): string | null {
  const message = row['message'];
  if (!isRecord(message)) return null;
  if (message['model'] === '<synthetic>') return null;
  const content = message['content'];
  if (typeof content === 'string') return content.trim() === '' ? null : content.trim();
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block['type'] !== 'text' || typeof block['text'] !== 'string') continue;
    const text = block['text'].trim();
    if (text !== '') parts.push(text);
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

/** Read a byte slice from `path`, returning its UTF-8 text or null. */
async function readSlice(path: string, offset: number, length: number): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(path, 'r');
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buf, 0, length, offset);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Complete JSONL lines from a head slice (drops a trailing partial line when truncated). */
function headLines(slice: string, truncated: boolean): string[] {
  const parts = slice.split('\n');
  if (truncated && parts.length > 1) parts.pop();
  return parts;
}

/** Complete JSONL lines from a tail slice (drops a leading partial line when offset > 0). */
function tailLines(slice: string, hasPrefix: boolean): string[] {
  const parts = slice.split('\n');
  if (hasPrefix) {
    if (parts.length <= 1) return [];
    parts.shift();
  }
  return parts;
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  if (line.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Extract the first `cwd` (or `relocatedCwd`) recorded in the head of a transcript file. */
async function probeCwd(filePath: string, size: number): Promise<string | null> {
  const len = Math.min(size, SLICE_BYTES);
  const slice = await readSlice(filePath, 0, len);
  if (slice === null) return null;
  for (const line of headLines(slice, size > len)) {
    if (!line.includes('"cwd"') && !line.includes('"relocatedCwd"')) continue;
    const row = parseJsonLine(line);
    const cwd = row === null ? null : (stringOrNull(row['cwd']) ?? stringOrNull(row['relocatedCwd']));
    if (cwd !== null) return cwd;
  }
  // Fallback when a huge line (e.g. inline base64 image >256 KB) was cut mid-line.
  const match = CWD_REGEX.exec(slice);
  if (match?.[1]) {
    try {
      const decoded = JSON.parse(`"${match[1]}"`) as unknown;
      return stringOrNull(decoded);
    } catch {
      return null;
    }
  }
  return null;
}

interface FileCandidate {
  readonly id: string;
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly fallbackCwd: string;
  readonly originUrl: string;
}

/** Summarize one Claude Code transcript from its head and tail slices. */
async function readClaudeChatSummary(
  candidate: FileCandidate,
  originOf: (cwd: string | null) => string | null,
  scratch: readonly string[]
): Promise<ClaudeChat | null> {
  const headLen = Math.min(candidate.size, SLICE_BYTES);
  const head = await readSlice(candidate.path, 0, headLen);
  if (head === null) return null;

  let cwd: string | null = null;
  let branch: string | null = null;
  const prompts: ThreadPrompt[] = [];
  const fallbackPrompts: ThreadPrompt[] = [];
  let newestAt = candidate.mtimeMs;
  let headReply: string | null = null;

  for (const line of headLines(head, candidate.size > headLen)) {
    const row = parseJsonLine(line);
    if (row === null) continue;
    if (cwd === null) cwd = stringOrNull(row['cwd']) ?? stringOrNull(row['relocatedCwd']);
    const rowBranch = stringOrNull(row['gitBranch']);
    if (rowBranch !== null) branch = rowBranch;
    const ts = isoOrNull(row['timestamp']);
    if (ts !== null) {
      const parsed = Date.parse(ts);
      if (Number.isFinite(parsed) && parsed > newestAt) newestAt = parsed;
    }
    if (row['isSidechain'] === true) continue;
    if (row['type'] === 'user' && prompts.length < MAX_PROMPTS) {
      const text = userPromptText(row);
      if (text !== null) {
        prompts.push({ at: ts ?? new Date(candidate.mtimeMs).toISOString(), text: clip(text, PROMPT_MAX) });
      }
    } else if (row['type'] === 'assistant') {
      const reply = assistantReplyText(row);
      if (reply !== null) headReply = tailClip(reply, REPLY_MAX);
    } else if (fallbackPrompts.length < MAX_PROMPTS) {
      // Claude Code writes a compact `queue-operation` (enqueue) or `last-prompt` row even
      // when the `user` line carries a >256 KB inline base64 image that gets cut by head slicing.
      const queued =
        row['type'] === 'queue-operation' && row['operation'] === 'enqueue'
          ? stringOrNull(row['content'])
          : row['type'] === 'last-prompt'
            ? stringOrNull(row['lastPrompt'])
            : null;
      const text = queued === null ? null : typedText(queued);
      if (text !== null) {
        fallbackPrompts.push({ at: ts ?? new Date(candidate.mtimeMs).toISOString(), text: clip(text, PROMPT_MAX) });
      }
    }
  }

  let reply = headReply;
  if (candidate.size > headLen) {
    const scanTail = async (bytes: number): Promise<boolean> => {
      const tailOffset = Math.max(0, candidate.size - bytes);
      const tail = await readSlice(candidate.path, tailOffset, candidate.size - tailOffset);
      if (tail === null) return false;
      const lines = tailLines(tail, tailOffset > 0);
      if (lines.length === 0) return false;
      let foundReply = false;
      let foundBranch = false;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i]!;
        const row = parseJsonLine(line);
        if (row === null) continue;
        if (cwd === null) cwd = stringOrNull(row['cwd']) ?? stringOrNull(row['relocatedCwd']);
        const ts = isoOrNull(row['timestamp']);
        if (ts !== null) {
          const parsed = Date.parse(ts);
          if (Number.isFinite(parsed) && parsed > newestAt) newestAt = parsed;
        }
        if (!foundBranch) {
          const rowBranch = stringOrNull(row['gitBranch']);
          if (rowBranch !== null) {
            branch = rowBranch;
            foundBranch = true;
          }
        }
        if (!foundReply && row['type'] === 'assistant' && row['isSidechain'] !== true) {
          const text = assistantReplyText(row);
          if (text !== null) {
            reply = tailClip(text, REPLY_MAX);
            foundReply = true;
          }
        }
        if (prompts.length === 0 && fallbackPrompts.length === 0 && row['type'] === 'last-prompt') {
          const last = stringOrNull(row['lastPrompt']);
          const text = last === null ? null : typedText(last);
          if (text !== null) {
            fallbackPrompts.push({ at: ts ?? new Date(candidate.mtimeMs).toISOString(), text: clip(text, PROMPT_MAX) });
          }
        }
        if (foundReply && foundBranch && (prompts.length > 0 || fallbackPrompts.length > 0)) break;
      }
      return foundReply;
    };
    const found = await scanTail(SLICE_BYTES);
    if (!found && candidate.size > SLICE_BYTES) {
      await scanTail(LARGE_TAIL_BYTES);
    }
  }

  // Guard against Claude project-slug collisions (e.g. my_app vs my-app): re-verify origin
  // whenever this transcript recorded a different cwd than the folder probe.
  const actualCwd = cwd ?? candidate.fallbackCwd;
  let actualOrigin = candidate.originUrl;
  if (actualCwd !== candidate.fallbackCwd) {
    if (inTempFolder(actualCwd, scratch)) return null;
    const resolved = originOf(actualCwd);
    if (resolved === null) return null;
    actualOrigin = resolved;
  }

  const keptPrompts = prompts.length > 0 ? prompts : fallbackPrompts;
  if (keptPrompts.length === 0 && reply === null) return null;
  return {
    id: candidate.id,
    originUrl: actualOrigin,
    cwd: actualCwd,
    branch,
    at: new Date(newestAt).toISOString(),
    prompts: keptPrompts,
    reply,
  };
}

/**
 * Claude Code's own chats under `projectsDir`, newest first, limited to folders whose repo
 * `originOf` maps to a followed origin. Skips ids already present in `skipIds` (sessions
 * with a Harbor snapshot) and skips temp folders (`scratch`). Never throws.
 */
export async function claudeChats(
  projectsDir: string,
  originOf: (cwd: string | null) => string | null,
  options: {
    readonly skipIds?: ReadonlySet<string>;
    readonly scratch?: readonly string[];
    readonly limit?: number;
  } = {}
): Promise<ClaudeChat[]> {
  const scratch = options.scratch ?? tempRoots();
  const skipIds = options.skipIds ?? new Set<string>();
  const limit = options.limit ?? LIST_MAX;

  let projectDirs: string[];
  try {
    projectDirs = (await readdir(projectsDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }

  const candidates: FileCandidate[] = [];
  for (const dirName of projectDirs) {
    const dirPath = join(projectsDir, dirName);
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    const jsonlEntries = entries.filter(
      (entry) => entry.isFile() && entry.name.endsWith('.jsonl') && !SUBAGENT_FILE.test(entry.name) && entry.name.length > '.jsonl'.length
    );
    if (jsonlEntries.length === 0) continue;
    const statted = await Promise.all(
      jsonlEntries.map(async (entry) => {
        const id = entry.name.slice(0, -'.jsonl'.length);
        const filePath = join(dirPath, entry.name);
        try {
          const st = await stat(filePath);
          return st.size > 0 ? { id, path: filePath, size: st.size, mtimeMs: st.mtimeMs } : null;
        } catch {
          return null;
        }
      })
    );
    const rawFiles = statted.filter((file): file is NonNullable<typeof file> => file !== null);
    if (rawFiles.length === 0) continue;
    rawFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);

    // Probe the project folder's cwd from its newest transcripts until one yields a cwd.
    let folderCwd: string | null = null;
    for (const file of rawFiles) {
      folderCwd = await probeCwd(file.path, file.size);
      if (folderCwd !== null) break;
    }
    if (folderCwd === null || inTempFolder(folderCwd, scratch)) continue;
    const originUrl = originOf(folderCwd);
    if (originUrl === null) continue;

    for (const file of rawFiles) {
      if (skipIds.has(file.id)) continue;
      candidates.push({ ...file, fallbackCwd: folderCwd, originUrl });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));
  // Read in bounded batches until we fill `limit` real chats so metadata-only files do not eat slots.
  const collected: ClaudeChat[] = [];
  for (let start = 0; start < candidates.length && collected.length < limit; start += SUMMARY_BATCH) {
    const batch = candidates.slice(start, start + SUMMARY_BATCH);
    const results = await Promise.all(
      batch.map((candidate) => readClaudeChatSummary(candidate, originOf, scratch).catch(() => null))
    );
    for (const chat of results) {
      if (chat !== null) {
        collected.push(chat);
        if (collected.length >= limit) break;
      }
    }
  }
  return collected;
}
