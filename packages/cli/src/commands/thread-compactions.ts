// When a Claude Code chat was compacted, from its own transcript, for `harbor thread`. The chat
// reader leaves these lines out (they are not anyone's words), so without this pass a `/compact`
// sent from the Threads page shows its quiet line only while it runs.
//
// Claude Code files one compaction as a few lines, in this order in the versions seen so far
// (fixtures: `context-truncation.test.ts`, `capture-conversation.test.ts`, `recall-redelivery.test.ts`):
//   1. `{ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' | 'auto' } }`
//   2. `{ type: 'user', isCompactSummary: true }`: the summary the model reads from then on
//   3. `{ type: 'user' }` with `<command-name>/compact</command-name>` and `<command-args>`: the command as typed
//   4. `{ type: 'user' }` with `<local-command-stdout>`: what Claude Code said back ("Compacted ...")
// The command lines may also come before the boundary, so either order is read; a `/compact`
// that never reached a boundary (nothing to compact) is no compaction and is left out.

// @ts-expect-error - a plain `.mjs` hook module with no types, typed by `KeptWorkModule` below.
// prettier-ignore
import * as untypedKeptWork from '../../hooks/_kept-work.mjs';

/** One step of the agent's own plan (its to-do list), as `hooks/_kept-work.mjs` reads it. */
export interface ThreadPlanItem {
  readonly text: string;
  readonly done: boolean;
}

/**
 * What the chat held when it was compacted, the things a compaction drops and the prompt hook
 * sends back (`<kept_after_compact>`): the agent's plan then, how many files it had changed,
 * and how many asks the person had made.
 */
export interface CompactionKept {
  readonly plan: readonly ThreadPlanItem[] | null;
  readonly files: number;
  readonly asks: number;
}

/** One compaction, as `harbor thread` places it among the chat's events. */
export interface ThreadCompaction {
  readonly kind: 'compacted';
  readonly at: string;
  /** The command as typed (`/compact keep the API notes`), or null when the agent compacted on its own. */
  readonly command: string | null;
  /** What the agent said back, in one plain line or more; empty when it said nothing. */
  readonly said: string;
  /** What the chat held then. */
  readonly kept: CompactionKept;
}

interface KeptWorkModule {
  workTally(): {
    line(line: string): void;
    done(): { plan: ThreadPlanItem[] | null; files: string[]; asks: string[]; askCount: number };
  };
}

const keptWork = untypedKeptWork as KeptWorkModule;

const COMMAND_NAME = /<command-name>\/?([^<\s]+)<\/command-name>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;
const STDOUT = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/;
// Terminal colour codes Claude Code puts in a command's output (ESC, then `[2m` and the like).
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
// The terminal's own key hint ("(ctrl+o to see full summary)"): no such key on the Threads page.
const KEY_HINT = /\s*\((?:ctrl|cmd|esc)\+?[^)]*\)/gi;

/** The most characters of the agent's reply kept on one compaction. */
const SAID_MAX = 2000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** A user or system line's text: a string, or its text blocks joined. */
function rowText(row: Record<string, unknown>): string {
  const message = row['message'];
  const content = isRecord(message) ? message['content'] : row['content'];
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block) => (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string' ? [block['text']] : []))
    .join('\n');
}

function isBoundary(row: Record<string, unknown>): boolean {
  return row['type'] === 'system' && (row['subtype'] === 'compact_boundary' || isRecord(row['compactMetadata']));
}

function trigger(row: Record<string, unknown>): unknown {
  const meta = row['compactMetadata'] ?? row['compact_metadata'];
  return isRecord(meta) ? meta['trigger'] : undefined;
}

interface Draft {
  at: string;
  command: string | null;
  said: string;
  kept: CompactionKept;
  /** The command line was read for it (not only the boundary's `manual`). */
  typed: boolean;
}

/**
 * The compactions in a Claude Code transcript's lines, oldest first. Subagents' lines and lines
 * that are not JSON are skipped; a boundary with no readable time is left out.
 */
export async function compactionsFromLines(source: AsyncIterable<string> | Iterable<string>): Promise<ThreadCompaction[]> {
  const found: Draft[] = [];
  // The last boundary, while the lines that belong to it may still come.
  let open: Draft | null = null;
  // A `/compact` read before its boundary.
  let early: { command: string; said: string } | null = null;
  // Where a command's output goes: the compaction or early command it belongs to.
  let saidGoesTo: { said: string } | null = null;
  // The plan, files and asks so far, so each compaction says what it dropped.
  const work = keptWork.workTally();
  for await (const line of source) {
    work.line(line);
    if (!line.includes('compact') && !line.includes('"user"') && !line.includes('"assistant"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row) || row['isSidechain'] === true) continue;
    if (isBoundary(row)) {
      const at = isoOrNull(row['timestamp']);
      if (at === null) continue;
      const manual = trigger(row) === 'manual';
      const sofar = work.done();
      const draft: Draft = {
        kept: { plan: sofar.plan, files: sofar.files.length, asks: sofar.askCount },
        at,
        command: early?.command ?? (manual ? '/compact' : null),
        said: early?.said ?? '',
        typed: early !== null,
      };
      found.push(draft);
      open = draft;
      saidGoesTo = early === null ? null : draft;
      early = null;
      continue;
    }
    if (row['type'] === 'assistant') {
      const message = row['message'];
      // Claude Code's own stand-in reply is not the model answering.
      if (isRecord(message) && message['model'] === '<synthetic>') continue;
      open = null;
      early = null;
      saidGoesTo = null;
      continue;
    }
    if (row['type'] !== 'user' || row['isMeta'] === true || row['isCompactSummary'] === true) continue;
    const text = rowText(row).trim();
    const name = COMMAND_NAME.exec(text);
    if (name !== null) {
      if (name[1] !== 'compact') {
        saidGoesTo = null;
        continue;
      }
      const words = (COMMAND_ARGS.exec(text)?.[1] ?? '').trim();
      const command = words === '' ? '/compact' : `/compact ${words}`;
      if (open !== null && !open.typed) {
        open.command = command;
        open.typed = true;
        saidGoesTo = open;
      } else {
        early = { command, said: '' };
        saidGoesTo = early;
      }
      continue;
    }
    const stdout = STDOUT.exec(text);
    if (stdout !== null) {
      const said = (stdout[1] ?? '').replace(ANSI, '').replace(KEY_HINT, '').trim().slice(0, SAID_MAX);
      if (saidGoesTo !== null && saidGoesTo.said === '') saidGoesTo.said = said;
      continue;
    }
    // Anything else on a user line (typed words, a tool's answer) is the chat going on.
    open = null;
    early = null;
    saidGoesTo = null;
  }
  return found.map(({ at, command, said, kept }) => ({ kind: 'compacted', at, command, said, kept }));
}
