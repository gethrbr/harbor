// The tokens each turn Harbor ran used, for an agent whose own chat files keep no count.
//
// Cursor's chat files record no usage, so `harbor thread` has none to read, but the
// `result` line of a run Harbor starts carries it (runners/cursor.ts). Each such turn is
// kept here, per chat, in a small JSON file in the app's own folder (`userData`), so the
// Thread panel can show it after a restart: `withRunUsage` lays it into the chat the CLI
// read when the CLI found none. Only what the stream said: the context window and how
// the person pays stay unknown (null), and there is no price for these model names, so
// no cost estimate.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { ThreadDetail, ThreadUsage, ThreadUsageTurn, UsageTokens } from './bridge.js';

/** The most chats kept: the ones a turn ran in most recently. */
export const RUN_USAGE_MAX_CHATS = 300;
/** The most turns kept per chat: the newest. */
export const RUN_USAGE_MAX_TURNS = 200;

/** One turn as kept. */
interface KeptTurn extends UsageTokens {
  at: string;
  model: string | null;
}

/** One chat as kept: its agent, its id, and its turns oldest first. */
interface KeptChat {
  vendor: string;
  threadId: string;
  turns: KeptTurn[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

function readTurn(value: unknown): KeptTurn | null {
  if (!isObject(value) || typeof value['at'] !== 'string') return null;
  const { input, output, cacheRead, cacheWrite, model } = value;
  if (!isCount(input) || !isCount(output) || !isCount(cacheRead) || !isCount(cacheWrite)) return null;
  if (model !== null && typeof model !== 'string') return null;
  return { at: value['at'], model, input, output, cacheRead, cacheWrite };
}

function readChat(value: unknown): KeptChat | null {
  if (!isObject(value) || typeof value['vendor'] !== 'string' || typeof value['threadId'] !== 'string') return null;
  const turns = Array.isArray(value['turns']) ? value['turns'].map(readTurn).filter((turn): turn is KeptTurn => turn !== null) : [];
  return turns.length === 0 ? null : { vendor: value['vendor'], threadId: value['threadId'], turns: turns.slice(-RUN_USAGE_MAX_TURNS) };
}

const keyOf = (vendor: string, threadId: string): string => `${vendor}\n${threadId}`;

/** A chat's kept turns as the usage the Thread panel reads (`ThreadUsage`). */
export function usageOfTurns(turns: readonly KeptTurn[]): ThreadUsage | null {
  if (turns.length === 0) return null;
  const models: string[] = [];
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const shown: ThreadUsageTurn[] = [];
  for (const turn of turns) {
    if (turn.model !== null && !models.includes(turn.model)) models.push(turn.model);
    total.input += turn.input;
    total.output += turn.output;
    total.cacheRead += turn.cacheRead;
    total.cacheWrite += turn.cacheWrite;
    shown.push({ ...turn, estimatedCostUsd: null });
  }
  return { ...total, models, estimatedCostUsd: null, pricesAsOf: '', turns: shown, context: null, billing: null, limits: null };
}

/** The turns Harbor ran and their tokens, per chat: in memory, and in `file` when one is given. */
export class RunUsage {
  private readonly chats = new Map<string, KeptChat>();

  constructor(private readonly file: string | null = null) {
    if (file === null) return;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      for (const each of Array.isArray(parsed) ? parsed : []) {
        const chat = readChat(each);
        if (chat !== null) this.chats.set(keyOf(chat.vendor, chat.threadId), chat);
      }
    } catch {
      // No file yet, or one Harbor cannot read: start empty.
    }
  }

  /** Keep one turn's tokens for a chat. */
  note(vendor: string, threadId: string, turn: KeptTurn): void {
    const key = keyOf(vendor, threadId);
    const before = this.chats.get(key);
    const chat: KeptChat = { vendor, threadId, turns: [...(before?.turns ?? []), turn].slice(-RUN_USAGE_MAX_TURNS) };
    // Newest last, so the stalest chat goes first when there are too many.
    this.chats.delete(key);
    this.chats.set(key, chat);
    while (this.chats.size > RUN_USAGE_MAX_CHATS) {
      const oldest = this.chats.keys().next().value;
      if (oldest === undefined) break;
      this.chats.delete(oldest);
    }
    this.save();
  }

  /** A chat's kept usage, or null when Harbor ran no turn in it that said its tokens. */
  usage(vendor: string, threadId: string): ThreadUsage | null {
    return usageOfTurns(this.chats.get(keyOf(vendor, threadId))?.turns ?? []);
  }

  private save(): void {
    if (this.file === null) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const next = `${this.file}.next`;
      writeFileSync(next, `${JSON.stringify([...this.chats.values()])}\n`, { encoding: 'utf8', mode: 0o600 });
      renameSync(next, this.file);
    } catch {
      // Best-effort: the count still stands for this session.
    }
  }
}

/**
 * The chat with the usage Harbor kept from its own runs laid in, when the CLI read none
 * (Cursor's chat files keep no count). A chat whose agent's files say their own usage
 * keeps it as the CLI read it.
 */
export function withRunUsage(thread: ThreadDetail, kept: RunUsage): ThreadDetail {
  const own = thread.usage ?? null;
  // A record that says only how full the context is (Antigravity's replay counts no
  // tokens) takes the kept turns too, keeping its context reading and how it is paid.
  if (own !== null && own.turns.length > 0) return thread;
  const usage = kept.usage(thread.vendor, thread.id);
  if (usage === null) return thread;
  if (own === null) return { ...thread, usage };
  return { ...thread, usage: { ...usage, context: own.context ?? usage.context, billing: own.billing ?? usage.billing, limits: own.limits ?? usage.limits } };
}
