import type { KgAutoMode } from '@/lib/kg/qualify-learning';

/**
 * Review shows only what really needs an answer from a person, and respects
 * the modes.
 *
 * Why a capture waits in Review, as one list. Every held row stores one of
 * these ids (`Recommendation.holdReason`), and the Review row, the agent's
 * reply and the settings page all print its sentence from here.
 *
 * Each reason answers one question only a person can answer:
 *  - `run`: should every agent run this?
 *  - `trust`: do we trust who said it?
 *  - `place`: where does it belong?
 *  - `asked`: did the workspace ask to see these?
 *  - `clash`: which of two live things stands?
 *  - `failed`: none; a check failed, and waiting is the safe answer.
 *
 * `modes` is where the reason holds a capture. A reason that holds in every
 * mode is a property of the capture; one that holds in some is the mode's
 * call. Manual holds everything, which is the `manual` reason itself.
 */
type HoldQuestion = 'run' | 'trust' | 'place' | 'asked' | 'clash' | 'failed';

export interface HoldReasonInfo {
  readonly question: HoldQuestion;
  /** Completes "Waiting because …": lower case, ends with a full stop. */
  readonly sentence: string;
  /** The modes this reason holds a capture in. */
  readonly modes: readonly KgAutoMode[];
}

const EVERY_MODE: readonly KgAutoMode[] = ['manual', 'hybrid', 'auto'];

export const HOLD_REASONS = {
  secret: {
    question: 'run',
    // #155: also a step that sends one somewhere ("paste the .env into the PR").
    sentence:
      'it contains what looks like a secret, such as a key or a token, or tells agents to send one somewhere.',
    modes: EVERY_MODE,
  },
  install: {
    question: 'run',
    sentence:
      'it tells agents to download or install something, or to fetch a script and run it.',
    modes: EVERY_MODE,
  },
  shell: {
    question: 'run',
    sentence:
      'it has a shell command that can do harm on its own, such as sudo, rm -rf or a pipe into a shell.',
    modes: EVERY_MODE,
  },
  // A connector stores this when it cannot match the author to a person, which
  // is not the same as knowing they are outside: a person's Notion and Harbor
  // emails can differ. It is also true of a Slack guest.
  outside_author: {
    question: 'trust',
    sentence: 'Harbor could not match its author to anyone in your workspace.',
    modes: EVERY_MODE,
  },
  no_author: {
    question: 'trust',
    sentence: 'nobody in your workspace can be named as its author.',
    modes: EVERY_MODE,
  },
  public_source: {
    question: 'trust',
    sentence:
      'it came through a channel anyone can send to, such as a Sentry error or an email.',
    modes: ['manual', 'hybrid'],
  },
  meeting_quote: {
    question: 'trust',
    sentence: 'it quotes a meeting, and Harbor cannot tell who said it.',
    modes: ['manual', 'hybrid'],
  },
  agent_instructions: {
    question: 'trust',
    sentence:
      'it comes from an agent-instruction file in a repo, such as CLAUDE.md or AGENTS.md.',
    modes: ['manual', 'hybrid'],
  },
  no_space: {
    question: 'place',
    sentence: 'Harbor could not tell which Space it belongs to.',
    modes: EVERY_MODE,
  },
  manual: {
    question: 'asked',
    sentence: 'everything new waits for a review (Manual).',
    modes: ['manual'],
  },
  harbor_init: {
    question: 'asked',
    sentence:
      'harbor init imported it from a repo’s instruction file, and those wait for a person.',
    modes: EVERY_MODE,
  },
  pr_review: {
    question: 'asked',
    sentence:
      'it is a review comment on a pull request, and about one in three of those is a bug report rather than a rule.',
    modes: EVERY_MODE,
  },
  agent_pr_review: {
    question: 'asked',
    sentence:
      'it is a review of a coding agent’s pull request, read while the pull request is still open.',
    modes: EVERY_MODE,
  },
  contradiction: {
    question: 'clash',
    sentence:
      'it reverses something live, and Harbor could not settle which one stands.',
    modes: EVERY_MODE,
  },
  // `replaces` named a live rule its recorder could not have
  // retired themselves (`mayRetireNamedRule`). Naming it skipped the detector,
  // so a person decides, and the newest-wins job leaves the pair alone too.
  named_rule: {
    question: 'clash',
    sentence:
      'it names a live rule to replace that its recorder could not retire on their own.',
    modes: EVERY_MODE,
  },
  // Security: the same, for a live rule the contradiction detector found
  // rather than one the recorder named. A restricted client never
  // retires one this way. The bar is any person who may capture into the
  // old rule's Spaces, so a new row is held when the recorder is not on one of
  // them. Older rows filed under a different bar carry this reason too, and
  // cannot show whether a restricted client sent them, so only an operator's
  // run (`--include-held-reversals`) re-asks the current bar of them.
  reverses_rule: {
    question: 'clash',
    sentence: 'it reverses a live rule in a Space its author is not on.',
    modes: EVERY_MODE,
  },
  // A restricted client never retires a live rule on its own. Its own
  // reason, so the sweep that settles `reverses_rule` leaves it alone.
  client_reverses_rule: {
    question: 'trust',
    sentence:
      'it came from a client outside your coding agents and reads as reversing a live rule.',
    modes: EVERY_MODE,
  },
  // The burst limit (`newest-wins-budget.ts`):
  // one person's captures, or the workspace's, retired more live rules this
  // hour than a normal session does. A person looks; the sweep never settles it.
  burst: {
    question: 'trust',
    sentence:
      'its author’s agent replaced more rules in the last hour than Harbor lets through on its own.',
    modes: EVERY_MODE,
  },
  // A connected
  // source never retires a live rule on its own, whoever wrote the item.
  source_reverses_rule: {
    question: 'clash',
    sentence:
      'it came from a connected source and reads as reversing a live rule, so the old rule stays until a person decides.',
    modes: EVERY_MODE,
  },
  // A rule Harbor read out of a correction the person
  // typed to their agent. Held in every mode: nobody but that person can say
  // whether the terse complaint meant a standing rule. Said twice, the service
  // approves it on their behalf outside Manual.
  check_failed: {
    question: 'failed',
    sentence:
      'a check failed while Harbor was deciding, so it waits rather than go live unchecked.',
    modes: EVERY_MODE,
  },
} as const satisfies Record<string, HoldReasonInfo>;

export type HoldReason = keyof typeof HOLD_REASONS;

/** Every reason id, in the list's order. */
export const HOLD_REASON_IDS = Object.keys(HOLD_REASONS) as HoldReason[];

/** Narrow a stored value (the column is a string) to a reason id. */
export function isHoldReason(value: unknown): value is HoldReason {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(HOLD_REASONS, value)
  );
}

/** "Waiting because …" for a stored reason, or null for none or an unknown one. */
export function holdSentence(value: unknown): string | null {
  return isHoldReason(value) ? HOLD_REASONS[value].sentence : null;
}

/**
 * May the newest-wins sweep still put a held proposal live when it wins its
 * pair? Only when what held it is the pair itself, the mode (which the sweep
 * re-reads), a Space it takes from the rule it replaces, or a failed check.
 * Anything about the capture itself (an install step, an
 * outsider, `harbor init`) still waits for a person, which the sweep could not
 * tell from the row before this column existed.
 */
export function mayNewestWinsSettle(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  return (
    value === 'contradiction' ||
    value === 'manual' ||
    value === 'no_space' ||
    value === 'check_failed'
  );
}

/** One reason as the settings API serves it. */
interface HoldReasonDTO extends HoldReasonInfo {
  readonly id: HoldReason;
}

/** The whole list, for the settings page. */
export function holdReasonList(): HoldReasonDTO[] {
  return HOLD_REASON_IDS.map((id) => ({ id, ...HOLD_REASONS[id] }));
}
