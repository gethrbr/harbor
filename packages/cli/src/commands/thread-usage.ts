// How many tokens one chat used, per turn and in all, with a cost estimate where the
// model's price is known (`model-prices.ts`). `harbor thread` reads the agent's own
// transcript and feeds this tally: the person's prompts open turns, the agent's usage
// rows fill them. Every cost here is an estimate at list prices.

import type { PlanLimit, ThreadBilling } from '../agent-billing.js';
import { modelPrice, PRICES_AS_OF } from '../model-prices.js';

/** Token counts. `input` is the input not read from the cache. */
export interface UsageTokens {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/** What one turn (a prompt of the person's and the agent's work on it) used. */
export interface ThreadUsageTurn extends UsageTokens {
  /** When the person's prompt was sent, or null for work before the first prompt. */
  readonly at: string | null;
  /** The model that did most of the turn's work, or null when the transcript does not say. */
  readonly model: string | null;
  /** US dollars at list prices: an estimate. Null when a model in the turn has no price here. */
  readonly estimatedCostUsd: number | null;
}

/** What a whole chat used. The shape `harbor thread <id> --json` prints under `usage`. */
export interface ThreadUsage extends UsageTokens {
  /** Every model that answered, in order of first use. */
  readonly models: readonly string[];
  /** US dollars at list prices: an estimate. Null when any of the chat's models has no price here. */
  readonly estimatedCostUsd: number | null;
  /** The date of the price table the estimate used. */
  readonly pricesAsOf: string;
  /** Oldest first, the newest at most `maxTurns`. Turns that used nothing are left out. */
  readonly turns: readonly ThreadUsageTurn[];
  /** How full the chat's context was at its last model call, or null when no call says. */
  readonly context: ThreadContext | null;
  /**
   * How the chat's tokens were paid for (`agent-billing.ts`): `subscription` on the person's
   * plan, where `estimatedCostUsd` is only what the tokens would cost at API list prices,
   * never money spent; `api` per token on a key. Null when it cannot be told.
   */
  readonly billing: ThreadBilling | null;
  /** The plan's usage-limit windows as the chat's newest count left them, or null when the agent does not record them. */
  readonly limits: readonly PlanLimit[] | null;
}

/**
 * How much of the model's context window the chat's LAST model call filled: what the
 * agent will carry into its next call, give or take the reply and the next prompt. Not a
 * sum over the chat. Each vendor counts it its own way, and this follows the vendor:
 * - Claude Code: the call's whole prompt, `input_tokens + cache_read_input_tokens +
 *   cache_creation_input_tokens`, without its output (as Claude Code's own context
 *   figure does).
 * - Codex: the call's `last_token_usage.total_tokens`, its input (cached included) plus
 *   its output, as Codex's own "context left" figure counts it.
 */
export interface ThreadContext {
  /** Tokens in the context at the last call. */
  readonly used: number;
  /** The model's context window in tokens, or null when it is not known. */
  readonly window: number | null;
  /** The model of that last call, or null when the transcript does not say. */
  readonly model: string | null;
}

/** One usage row: an API reply (Claude Code) or what changed since the last count (Codex). */
export interface UsageEntry extends UsageTokens {
  readonly model: string | null;
  /** Of `cacheWrite`, how much went to Anthropic's 1-hour cache, priced higher. */
  readonly cacheWrite1h: number;
}

interface Slot {
  model: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
}

interface Turn {
  readonly at: string | null;
  readonly slots: Slot[];
}

export interface UsageTally {
  /** The person sent a prompt: what follows belongs to a new turn. */
  prompt(at: string | null): void;
  /**
   * One usage row. A row with a `key` seen before replaces that row's numbers (Claude Code
   * writes one reply's usage on each of its lines), keeping its turn. With `at`, the row
   * goes to the turn of the last prompt at or before it (a subagent's file); else to the
   * current turn.
   */
  add(key: string | null, entry: UsageEntry, at?: string | null): void;
  /** The context at the chat's latest model call; the last one set wins. */
  context(context: ThreadContext): void;
  /** The chat's usage, or null when no row was seen. */
  done(): ThreadUsage | null;
}

/** A non-negative whole number from a transcript, 0 for anything else. */
export function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function slotCost(slot: Slot): number | null {
  const price = modelPrice(slot.model);
  if (price === null) return null;
  const write5m = Math.max(0, slot.cacheWrite - slot.cacheWrite1h);
  const dollars =
    slot.input * price.input +
    slot.output * price.output +
    slot.cacheRead * price.cacheRead +
    write5m * price.cacheWrite +
    slot.cacheWrite1h * price.cacheWrite1h;
  return dollars / 1_000_000;
}

function tokensOf(slot: Slot): number {
  return slot.input + slot.output + slot.cacheRead + slot.cacheWrite;
}

/** Sums of `slots`, and the cost when every slot that used tokens has a price. */
function sum(slots: readonly Slot[]): UsageTokens & { estimatedCostUsd: number | null } {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost: number | null = 0;
  for (const slot of slots) {
    input += slot.input;
    output += slot.output;
    cacheRead += slot.cacheRead;
    cacheWrite += slot.cacheWrite;
    if (tokensOf(slot) === 0) continue;
    const each = slotCost(slot);
    cost = cost === null || each === null ? null : cost + each;
  }
  return { input, output, cacheRead, cacheWrite, estimatedCostUsd: cost === null ? null : Math.round(cost * 1_000_000) / 1_000_000 };
}

/** The model with the most tokens among `slots`, or null when none names one. */
function mainModel(slots: readonly Slot[]): string | null {
  const byModel = new Map<string, number>();
  for (const slot of slots) {
    if (slot.model === null) continue;
    byModel.set(slot.model, (byModel.get(slot.model) ?? 0) + tokensOf(slot));
  }
  let best: string | null = null;
  let most = -1;
  for (const [model, tokens] of byModel) {
    if (tokens > most) {
      best = model;
      most = tokens;
    }
  }
  return best;
}

/** A tally for one chat, keeping per-turn figures for the newest `maxTurns` turns. */
export function usageTally(maxTurns: number): UsageTally {
  const turns: Turn[] = [];
  const byKey = new Map<string, Slot>();
  let lastContext: ThreadContext | null = null;
  const current = (): Turn => {
    const last = turns[turns.length - 1];
    if (last !== undefined) return last;
    const first: Turn = { at: null, slots: [] };
    turns.push(first);
    return first;
  };
  const turnAt = (at: string | null | undefined): Turn => {
    const time = at ? Date.parse(at) : Number.NaN;
    if (!Number.isFinite(time)) return current();
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index];
      if (turn !== undefined && turn.at !== null && Date.parse(turn.at) <= time) return turn;
    }
    return turns[0] ?? current();
  };
  return {
    prompt(at) {
      turns.push({ at, slots: [] });
    },
    add(key, entry, at) {
      const known = key === null ? undefined : byKey.get(key);
      if (known !== undefined) {
        // A later line of the same reply: its counts are as complete or more.
        known.model = entry.model ?? known.model;
        known.input = Math.max(known.input, entry.input);
        known.output = Math.max(known.output, entry.output);
        known.cacheRead = Math.max(known.cacheRead, entry.cacheRead);
        known.cacheWrite = Math.max(known.cacheWrite, entry.cacheWrite);
        known.cacheWrite1h = Math.max(known.cacheWrite1h, entry.cacheWrite1h);
        return;
      }
      const slot: Slot = { ...entry };
      if (key !== null) byKey.set(key, slot);
      (at === undefined ? current() : turnAt(at)).slots.push(slot);
    },
    context(context) {
      lastContext = context;
    },
    done() {
      const all = turns.flatMap((turn) => turn.slots);
      if (all.length === 0) return null;
      const models: string[] = [];
      for (const slot of all) {
        if (slot.model !== null && tokensOf(slot) > 0 && !models.includes(slot.model)) models.push(slot.model);
      }
      const perTurn: ThreadUsageTurn[] = turns
        .filter((turn) => turn.slots.some((slot) => tokensOf(slot) > 0))
        .map((turn) => ({ at: turn.at, model: mainModel(turn.slots), ...sum(turn.slots) }));
      return { ...sum(all), models, pricesAsOf: PRICES_AS_OF, turns: perTurn.slice(-maxTurns), context: lastContext, billing: null, limits: null };
    },
  };
}
