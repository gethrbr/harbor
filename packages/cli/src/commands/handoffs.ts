// `harbor handoffs`: the Handoffs page in the terminal. The handoffs this
// person left (or, with --to-me, the ones left for them), and withdrawing one
// nobody picked up yet.

import { signedInSession, listHandoffs, withdrawHandoff, type Handoff } from '../console-api.js';
import { age, capped, ConsoleUsageError, findById, oneLine, plural, shortId } from '../console-format.js';
import type { Endpoints } from '../endpoints.js';
import { printable } from '../printable.js';

export const HANDOFFS_ACTIONS = ['list', 'withdraw'] as const;
export type HandoffsAction = (typeof HANDOFFS_ACTIONS)[number];

export const HANDOFFS_USAGE = [
  'harbor handoffs                      the ones you left  (--to-me: left for you)',
  'harbor handoffs withdraw <id>        take one back before anyone picks it up',
].join('\n');

export type HandoffState = 'open' | 'picked up' | 'withdrawn' | 'expired';

/** The server keeps no status; it is read off the dates, as the page does. */
export function handoffState(h: Handoff, now: number = Date.now()): HandoffState {
  if (h.cancelledAt !== null) return 'withdrawn';
  if (h.pickedAt !== null) return 'picked up';
  if (Date.parse(h.offerUntil) < now) return 'expired';
  return 'open';
}

export interface HandoffsOptions {
  readonly endpoints: Endpoints;
  readonly action: HandoffsAction;
  readonly args: readonly string[];
  readonly toMe: boolean;
}

export interface HandoffLine {
  readonly id: string;
  readonly shortId: string;
  readonly state: HandoffState;
  readonly goal: string;
  readonly repo: string;
  readonly who: string;
  readonly when: string;
}

export interface HandoffsResult {
  readonly action: HandoffsAction;
  readonly toMe: boolean;
  readonly rows: readonly HandoffLine[];
  readonly done: string | null;
}

export async function runHandoffs(opts: HandoffsOptions): Promise<HandoffsResult> {
  const session = await signedInSession(opts.endpoints);
  const rows = await listHandoffs(session, opts.toMe ? 'to-me' : 'mine');
  const base = { action: opts.action, toMe: opts.toMe, rows: [], done: null };

  if (opts.action === 'list') {
    return {
      ...base,
      rows: rows.map((h) => ({
        id: h.id,
        shortId: shortId(h.id),
        state: handoffState(h),
        goal: h.goal,
        repo: h.branch ? `${h.repo} @ ${h.branch}` : h.repo,
        who: opts.toMe ? `from ${h.from.name ?? 'someone'}` : h.to ? `to ${h.to.name ?? 'someone'}` : 'to anyone',
        when: age(h.createdAt),
      })),
    };
  }

  const [id] = opts.args;
  if (!id) throw new ConsoleUsageError('harbor handoffs withdraw <id>');
  const handoff = findById(await listHandoffs(session, 'mine'), id, 'handoff you left', 'harbor handoffs');
  const state = handoffState(handoff);
  if (state === 'picked up') throw new ConsoleUsageError(`"${handoff.goal}" was already picked up, so it cannot be withdrawn.`);
  if (state !== 'withdrawn') await withdrawHandoff(session, handoff.id);
  return { ...base, done: `Withdrew "${handoff.goal}". No session will pick it up.` };
}

export function renderHandoffs(result: HandoffsResult, options: { readonly all?: boolean } = {}): string {
  if (result.done !== null) return printable(result.done);
  if (result.rows.length === 0) {
    return result.toMe ? 'Nobody has left you a handoff.' : 'You have left no handoffs. An agent leaves one when you ask it to hand off.';
  }
  const open = result.rows.filter((r) => r.state === 'open').length;
  const { shown, more } = capped(result.rows, options.all === true, 'Newest first');
  const stateWidth = Math.max(...shown.map((r) => r.state.length));
  const lines = shown.map(
    (r) => `  ${r.shortId}  ${r.state.padEnd(stateWidth)}  ${r.when.padEnd(11)}  ${oneLine(r.goal, 50)}  (${oneLine(r.repo, 40)}, ${oneLine(r.who, 30)})`
  );
  return [
    `${plural(result.rows.length, 'handoff')}${result.toMe ? ' left for you' : ' you left'}, ${open} open.`,
    '',
    ...lines,
    ...(more === null ? [] : [more]),
    ...(result.toMe || open === 0 ? [] : ['', 'Take one back:  harbor handoffs withdraw <id>']),
  ].join('\n');
}
