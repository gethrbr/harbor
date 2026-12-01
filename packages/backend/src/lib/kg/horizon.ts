/**
 * Deterministic content-expiry horizon resolution, shared by every connector's
 * distiller and by agent captures.
 *
 * One strict, future-only parser for every source. The atom body never changes;
 * only a verbatim temporal qualifier from the source ("until Q3 2026", "through
 * end of 2026") is resolved to a concrete future ISO so the fact can retire when
 * it lapses. A person's capture needs the same parser: "staging is read-only
 * until <date>" must stop being served after that date.
 */

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
] as const;

/**
 * One alternation per month: the whole name or its first three letters
 * ("Oct 9, 2026"), plus "sept". `\b` at the end is what keeps "dec" out of
 * "decided" and "mar" out of "marketing".
 */
const MONTH_FORMS = MONTHS.map((m) =>
  m === 'september' ? 'sep(?:t|tember)?' : `${m.slice(0, 3)}(?:${m.slice(3)})?`
);
const MONTH_ALT = `(?:${MONTH_FORMS.join('|')})`;

const WEEKDAYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;

/** Index of the month a matched token names, or -1. */
function monthIndexOf(token: string): number {
  return MONTH_FORMS.findIndex((form) =>
    new RegExp(`^${form}$`).test(token.toLowerCase())
  );
}

/** Last calendar day of `month` (0-indexed) in `year`, as an end-of-day ISO. */
function endOfMonthIso(year: number, monthIdx: number): string {
  // Day 0 of the next month = last day of this month; 23:59:59.999 UTC so the
  // whole final day is still "current" until it fully passes.
  return new Date(
    Date.UTC(year, monthIdx + 1, 0, 23, 59, 59, 999)
  ).toISOString();
}

/**
 * The end of one calendar day, or `undefined` when the day does not exist
 * (February 30th). A date that rolled over into the next month is a typo, not a
 * horizon, and a horizon is only worth having when we are sure of it.
 */
function endOfDayIso(
  year: number,
  monthIdx: number,
  day: number
): string | undefined {
  const date = new Date(Date.UTC(year, monthIdx, day, 23, 59, 59, 999));
  if (date.getUTCMonth() !== monthIdx || date.getUTCDate() !== day) {
    return undefined;
  }
  return date.toISOString();
}

const QUARTER_END_MONTH: Record<string, number> = {
  '1': 2,
  '2': 5,
  '3': 8,
  '4': 11,
};

const ISO_DAY = /(?<!\d)(20\d{2})-(\d{2})-(\d{2})(?!\d)/;
const MONTH_DAY_YEAR = new RegExp(
  `\\b(${MONTH_ALT})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(20\\d{2})\\b`
);
const DAY_MONTH_YEAR = new RegExp(
  `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_ALT}),?\\s+(20\\d{2})\\b`
);

/**
 * A named day with its year ("YYYY-MM-DD", "Oct 9, 2026", "9 October 2026").
 *
 * `undefined` when the text names no day; `{ iso: undefined }` when it names
 * one that does not exist. The difference matters to the caller: February 30th
 * must resolve to nothing, not fall through to the bare-year rule and expire
 * on Dec 31.
 */
function resolveDay(text: string): { iso: string | undefined } | undefined {
  const iso = text.match(ISO_DAY);
  if (iso) {
    return {
      iso: endOfDayIso(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])),
    };
  }
  const mdy = text.match(MONTH_DAY_YEAR);
  if (mdy) {
    return {
      iso: endOfDayIso(Number(mdy[3]), monthIndexOf(mdy[1]), Number(mdy[2])),
    };
  }
  const dmy = text.match(DAY_MONTH_YEAR);
  if (dmy) {
    return {
      iso: endOfDayIso(Number(dmy[3]), monthIndexOf(dmy[2]), Number(dmy[1])),
    };
  }
  return undefined;
}

/**
 * Deterministically resolve a verbatim horizon phrase to an explicit future
 * end-date ISO, or `undefined`. Strict and future-only by design: a captured
 * expiry must be a date we are confident about and that hasn't already passed
 * (a past or ambiguous parse must never silently archive a still-discussed fact).
 * Recognizes, anchored on a 4-digit year or an explicit quarter:
 *   • "YYYY-MM-DD", "Oct 9, 2026", "9 October 2026" → end of that day
 *   • "Q<n> <year>"            → end of that quarter
 *   • "<month> <year>"         → end of that month
 *   • "end of <year>" / "<year>" → Dec 31 of that year
 *   • "Q<n>" (no year)         → the next end-of-quarter strictly after `now`
 * Anything else (bare "fiscal year", "soon", relative-without-anchor) → undefined.
 *
 * The day forms come first: a full date carries a year, and would otherwise
 * resolve to Dec 31 of that year.
 */
export function resolveHorizon(phrase: string, now: Date): string | undefined {
  const text = phrase.toLowerCase();
  const nowMs = now.getTime();
  const future = (iso: string | undefined): string | undefined =>
    iso && new Date(iso).getTime() > nowMs ? iso : undefined;

  const day = resolveDay(text);
  if (day) return future(day.iso);

  const yearMatch = text.match(/\b(20\d{2})\b/);
  const quarterMatch = text.match(/\bq([1-4])\b/);

  // Quarter (+ optional year).
  if (quarterMatch) {
    const monthIdx = QUARTER_END_MONTH[quarterMatch[1]];
    if (yearMatch) {
      return future(endOfMonthIso(Number(yearMatch[1]), monthIdx));
    }
    // No year - the next occurrence of that quarter-end strictly after now.
    for (let y = now.getUTCFullYear(); y <= now.getUTCFullYear() + 1; y++) {
      const candidate = endOfMonthIso(y, monthIdx);
      if (new Date(candidate).getTime() > nowMs) return candidate;
    }
    return undefined;
  }

  if (!yearMatch) return undefined;
  const year = Number(yearMatch[1]);

  // Month + year.
  const monthToken = text.match(new RegExp(`\\b${MONTH_ALT}\\b`));
  const monthIdx = monthToken ? monthIndexOf(monthToken[0]) : -1;
  if (monthIdx >= 0) return future(endOfMonthIso(year, monthIdx));

  // Bare / "end of" year → Dec 31.
  return future(endOfMonthIso(year, 11));
}

/**
 * "tomorrow", "Thursday", "next Thursday": the end of that day counted from
 * `now`, in UTC. A weekday that is today means next week's, since "read-only
 * until Thursday" said on a Thursday is not over by tonight.
 *
 * Only for a capture, never for the connector distiller. A capture is
 * written the moment it is said, so `now` is the speaker's today. A connector
 * reads a message that may be months old, and "until Thursday" in a March
 * Slack thread is not a Thursday after the import.
 */
function resolveRelativeDay(phrase: string, now: Date): string | undefined {
  const text = phrase.trim().toLowerCase();
  const offset = (days: number): string =>
    new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + days,
        23,
        59,
        59,
        999
      )
    ).toISOString();
  if (/^tomorrow\b/.test(text)) return offset(1);
  const weekday = text.match(
    new RegExp(`^(?:(?:next|this|end of)\\s+)?(${WEEKDAYS.join('|')})\\b`)
  );
  if (!weekday) return undefined;
  const target = WEEKDAYS.indexOf(weekday[1] as (typeof WEEKDAYS)[number]);
  return offset((target - now.getUTCDay() + 7) % 7 || 7);
}

/**
 * The `until` an agent passed with a capture: anything `resolveHorizon`
 * reads, plus a weekday or "tomorrow" counted from now (see
 * `resolveRelativeDay` for why only here). `undefined` when it names no future
 * day we can be sure of.
 */
export function resolveCaptureHorizon(
  phrase: string,
  now: Date
): string | undefined {
  return resolveHorizon(phrase, now) ?? resolveRelativeDay(phrase, now);
}

/** What may follow the cue: a date first, or the phrase is not a horizon. */
const DATE_LED = new RegExp(
  '^(?:(?:the\\s+)?end\\s+of\\s+|next\\s+|this\\s+)?' +
    `(?:20\\d{2}\\b|q[1-4]\\b|${MONTH_ALT}\\b|\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH_ALT}\\b|` +
    `${WEEKDAYS.join('\\b|')}\\b|tomorrow\\b)`
);

/**
 * Where the phrase after a cue stops: a sentence break, a bracket, or a comma
 * that is not the one inside "Oct 9, 2026".
 */
const PHRASE_END = /[;!?()\n]|[.:](?=\s|$)|,(?!\s*20\d{2}\b)/;

/**
 * A horizon stated in the capture's own sentence: "staging is read-only
 * until Thursday YYYY-MM-DD". Run when the agent passed no `until`.
 *
 * The verbatim guard holds by construction. The connector distiller only
 * dates an atom when the model's horizon appears verbatim in the source
 * (`distill-engine.ts`, `quoteMatches`); here the phrase is cut out of the very
 * text that becomes the rule, so there is nothing to invent.
 *
 * Narrower than `resolveHorizon` on purpose. The cue is `until` or `till`
 * only, and the words after it must start with a date. "through" is left out
 * because "we go through the 2026 budget" would expire a standing rule on Dec
 * 31, and "until the migration lands in 2027" is skipped because its date is
 * about something else. A missed horizon costs a rule that outlives its date by
 * a review cycle; a false one archives a rule that is still true.
 */
export function horizonInCapture(text: string, now: Date): string | undefined {
  for (const cue of text.matchAll(/\b(?:until|till)\s+/gi)) {
    const rest = text.slice((cue.index ?? 0) + cue[0].length);
    const end = rest.search(PHRASE_END);
    const phrase = (end === -1 ? rest : rest.slice(0, end)).slice(0, 48);
    if (!DATE_LED.test(phrase.toLowerCase())) continue;
    const iso = resolveCaptureHorizon(phrase, now);
    if (iso) return iso;
  }
  return datedPlanInCapture(text, now);
}

const WEEKDAY_ALT = `(?:${WEEKDAYS.join('|')})`;

/** A day with its year, in the three forms `resolveDay` reads. */
const FULL_DAY =
  `(?:20\\d{2}-\\d{2}-\\d{2}(?!\\d)|` +
  `${MONTH_ALT}\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+20\\d{2}\\b|` +
  `\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH_ALT},?\\s+20\\d{2}\\b)`;

/**
 * "on YYYY-MM-DD", "scheduled for Oct 14, 2026", "on Sunday YYYY-MM-DD", or a
 * weekday written beside its date ("launch is Wednesday YYYY-MM-DD").
 */
const DATED_PLAN = new RegExp(
  `(?:\\b(?:on|scheduled\\s+for)\\s+(?:(${WEEKDAY_ALT}),?\\s+)?|\\b(${WEEKDAY_ALT}),?\\s+)(${FULL_DAY})`,
  'g'
);

/**
 * A word that makes a dated part the day the fact begins: "the new limits apply
 * from Monday YYYY-MM-DD", "starting on", "effective on", "goes live on".
 * Read over the clause before the date, so "applies to every workspace on"
 * counts too.
 *
 * A change that lasts starts a fact too: "X is deprecated on YYYY-MM-DD, use Y"
 * and "cutover to v2 on YYYY-MM-DD, callers must use v2" are the rule from that
 * day on. "Launch" is left out on purpose: "launch is Wednesday YYYY-MM-DD" is a
 * plan that is over once it happens.
 */
const START_SENSE = new RegExp(
  '\\b(?:from|after|since|as\\s+of|start(?:s|ed|ing)?|begin(?:s|ning)?|began|effective|' +
    '(?:take|takes|took|taking)\\s+effect|(?:go|goes|went|going)\\s+live|' +
    'appl(?:y|ies|ied|ying)|kicks?\\s+in|rolls?\\s+out|opens?|' +
    'deprecat(?:e|es|ed|ing|ion)|remov(?:e|es|ed|ing|al)|requir(?:e|es|ed|ing)|mandatory|' +
    'enforc(?:e|es|ed|ing)|cut(?:s|ting)?\\s*-?\\s*over|sunset(?:s|ting)?|' +
    '(?:disabl|enabl)(?:e|es|ed|ing)|(?:switch(?:es|ed|ing)?|mov(?:e|es|ed|ing))\\s+to)\\b'
);

/** The clause a dated part sits in, up to the date: back to the last break. */
function clauseBefore(lower: string, index: number): string {
  return (
    lower
      .slice(0, index)
      .split(/[;!?\n]|[.:,](?=\s)/)
      .pop() ?? ''
  );
}

/** The day just read is the start of a range ("on YYYY-MM-DD to YYYY-MM-DD"). */
const RANGE_NEXT = new RegExp(
  `^(?:\\s*[-–—]\\s*|\\s+(?:to|through|until|till)\\s+)(?:${WEEKDAY_ALT},?\\s+)?(?:\\d|${MONTH_ALT}\\b)`
);

/**
 * A plan with a date expires on its date ("the stealth period ends on Sunday
 * YYYY-MM-DD").
 *
 * Narrower than it reads, on purpose:
 * - "by <date>" is not a cue. A deadline is usually still the rule once it
 *   passes ("migrate callers by <date>"), and a false horizon archives a rule
 *   that is still true. "Due" and "deadline" are left out for the same reason.
 * - "ends" and "expires" are not cues either. Their date is often the rule's
 *   reason: "Node 18 support ends <date>, so CI must always use Node 20" is
 *   still the rule afterwards.
 * - A start is not an end. "The new limits apply from Monday <date>" is true from
 *   that day on, so a `START_SENSE` word in the clause before the date skips it.
 *   Expiring it would archive the rule the day it begins.
 * - The day must come after the capture's own day. "Shipped on <today>" is
 *   history the moment it is said; only a later day is a plan.
 * - A full date only. "On Sunday" alone has no anchor, and "Oct 14" with no
 *   year would make us guess one. A weekday that does not fall on the date
 *   beside it is a typo in one of them, and we cannot tell which.
 * - No range. "On <date> to <date>" is skipped rather than guessed.
 *
 * Several dated parts ("beta on <date>, GA on <later date>") keep the rule until
 * the last of them: the GA half is still true after the beta.
 */
function datedPlanInCapture(text: string, now: Date): string | undefined {
  const lower = text.toLowerCase();
  const endOfToday = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    23,
    59,
    59,
    999
  );
  let latest: string | undefined;
  for (const match of lower.matchAll(DATED_PLAN)) {
    const after = lower.slice((match.index ?? 0) + match[0].length);
    if (RANGE_NEXT.test(after)) continue;
    if (START_SENSE.test(clauseBefore(lower, match.index ?? 0))) continue;
    const iso = resolveDay(match[3])?.iso;
    if (!iso || new Date(iso).getTime() <= endOfToday) continue;
    const weekday = match[1] ?? match[2];
    if (
      weekday &&
      WEEKDAYS[new Date(iso).getUTCDay()] !== weekday.toLowerCase()
    ) {
      continue;
    }
    if (!latest || iso > latest) latest = iso;
  }
  return latest;
}

/**
 * A restore outlives a date that has passed. The daily expiry sweep
 * (`connector-atom-expiry.job.ts`) archives an active row whose `expiresAt` is
 * past, so a restored rule would be archived again by the next sweep. Restoring
 * says it still holds: the passed date goes, a date still ahead stays, and a
 * date the caller sends wins.
 */
export function restoreClearsPassedExpiry(
  becomingActive: boolean,
  current: Date | null,
  explicit: Date | null | undefined,
  now: Date = new Date()
): { expiresAt?: null } {
  if (!becomingActive || explicit !== undefined) return {};
  if (!current || current.getTime() > now.getTime()) return {};
  return { expiresAt: null };
}
