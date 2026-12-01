// `harbor home`: the numbers on the Home page, in the terminal. What waits for
// you, what agents get, and what Harbor did over the last days.
//
// "Waiting" is the proposals in Review plus how-to edits held for a person.
// The web page's count also folds in drafts and routed conflicts; those are
// rare on one machine and land in Review anyway.

import { countHeldHowToEdits, getImpact, guardrailCatches, listReviewItems, signedInSession } from '../console-api.js';
import { count } from '../console-format.js';
import type { Endpoints } from '../endpoints.js';

export const HOME_WINDOWS = [7, 30, 90] as const;
export type HomeWindow = (typeof HOME_WINDOWS)[number];

export interface HomeOptions {
  readonly endpoints: Endpoints;
  readonly days: HomeWindow;
}

export interface HomeResult {
  readonly days: HomeWindow;
  readonly waiting: number;
  readonly rulesLive: number;
  readonly sessionsHelped: number;
  readonly delivered: number;
  readonly reused: number;
  readonly catches: number;
  readonly webUrl: string;
}

export async function runHome(opts: HomeOptions, now: number = Date.now()): Promise<HomeResult> {
  const session = await signedInSession(opts.endpoints);
  const since = new Date(now - opts.days * 86_400_000);
  const [proposals, held, impact, catches] = await Promise.all([
    listReviewItems(session),
    countHeldHowToEdits(session),
    getImpact(session, opts.days),
    guardrailCatches(session, since),
  ]);
  return {
    days: opts.days,
    waiting: proposals.length + held,
    rulesLive: impact.features.rules,
    sessionsHelped: impact.metrics.sessionsHelped.value,
    delivered: impact.metrics.delivered.value,
    reused: impact.metrics.reused.value,
    catches: [...catches.values()].reduce((sum, n) => sum + n, 0),
    webUrl: session.webUrl,
  };
}

export function renderHome(r: HomeResult): string {
  const rows: Array<[string, number, string]> = [
    ['Waiting for you', r.waiting, r.waiting > 0 ? 'harbor review' : ''],
    ['Rules agents get', r.rulesLive, 'harbor rules'],
    ['Sessions helped', r.sessionsHelped, ''],
    ['Rules sent', r.delivered, ''],
    ['Reused across sessions', r.reused, ''],
    ['Guardrail catches', r.catches, 'harbor guardrails'],
  ];
  const width = Math.max(...rows.map(([, n]) => count(n).length));
  return [
    `Harbor, last ${r.days} days`,
    '',
    ...rows.slice(0, 2).map(([label, n, hint]) => `  ${label.padEnd(23)} ${count(n).padStart(width)}   ${hint}`.trimEnd()),
    '',
    ...rows.slice(2).map(([label, n, hint]) => `  ${label.padEnd(23)} ${count(n).padStart(width)}   ${hint}`.trimEnd()),
    '',
    'The full page: harbor open',
  ].join('\n');
}
