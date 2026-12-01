import { LearningKind } from '@prisma/client';

/**
 * KG Auto-Mode: pure qualification evaluator and policy.
 *
 * The user-selectable mode is a thin policy layer over a pure, zero-LLM
 * evaluator. Nothing here touches the DB, the network, or an LLM: every input
 * is a signal already computed on the capture path (kind, contradiction,
 * emergence corroboration). The marginal cost is one indexed point-read, not a
 * model call.
 *
 * Three functions, checked or composed in order by the caller:
 *   1. qualifyLearningTier:  classify a learning into tier A / B / C
 *   2. shouldAutoPromote:    decide promote vs flag given a mode
 *   3. decideAutoInsert:     compose the mode and the review gate (stricter
 *                              wins) into the one decision callers use
 *
 * This module is dependency-free (only the LearningKind enum) so it can be
 * exhaustively unit-tested as a truth table.
 *
 * There is no per-user mode. Governance is workspace-wide.
 */

/** The three auto-capture modes, ordered least → most aggressive. */
export const KG_AUTO_MODES = ['manual', 'hybrid', 'auto'] as const;
export type KgAutoMode = (typeof KG_AUTO_MODES)[number];

/**
 * How risky it is to add a learning to the shared brain with no human in the loop:
 *  - A: routine, a novel, non-contradicting CONVENTION / PATTERN / GOTCHA /
 *       PREFERENCE. The ordinary output of an agent doing its job.
 *  - B: emergence-corroborated shared convention (3 or more authors),
 *       provisional.
 *  - C: needs a human: any contradiction, or a surface whose author or
 *       authority Harbor cannot vouch for (see `tierCRouter`). FACT is
 *       not in this tier: it goes live on trial like a rule.
 *
 * Tier A is a classification, never an exemption. It is governed by the mode
 * exactly like B and C: `manual` still flags it. Without the classification,
 * `hybrid` (which promotes "not C") would collapse into `manual`, because the
 * capture path cannot know the emergence count and Tier B would be
 * unreachable. Do not make Tier A skip the mode: a capture that skipped it
 * would auto-insert into every person's recall with no human.
 */
export type LearningTier = 'A' | 'B' | 'C';

export type PromotionDecision = 'promote' | 'flag';

/**
 * Distinct corroborating authors required for a shared convention to qualify as
 * emergence-corroborated (Tier B). Must stay in sync with
 * `EMERGENCE_AUTHOR_THRESHOLD` in staging.service.ts, which owns the actual
 * cluster detection; this constant is only the classification boundary.
 */
export const EMERGENCE_AUTHOR_THRESHOLD = 3;

/**
 * What to assume when the stored mode is not a valid `KgAutoMode`.
 *
 * This is not the product default. A new workspace starts on `hybrid`, which
 * lives in `schema.prisma` as the column default. This constant is reached only
 * when a row's string is garbage, and it fails to the stricter side on purpose,
 * mirroring `parseReviewPolicy`'s fail-to-`all`: a governance field we cannot
 * read is not a licence to auto-insert. The column is a validated enum, so this
 * is defence in depth.
 */
export const MALFORMED_MODE_FALLBACK: KgAutoMode = 'manual';

export interface QualifyLearningInput {
  /** The learning's kind (CONVENTION / PATTERN / GOTCHA / FACT). */
  kind: LearningKind;
  /**
   * True iff this capture contradicts a live, same-category ACTIVE atom.
   * A contradiction is the one hard router: it collapses to Tier C and is never
   * auto-promoted in any mode (see shouldAutoPromote). Computed by the caller
   * via the read-only contradiction pre-check.
   */
  contradictsLiveAtom: boolean;
  /**
   * Count of distinct corroborating authors when this capture is part of an
   * emergence cluster; 0 when it is not an emergence event. Tier B requires
   * `>= EMERGENCE_AUTHOR_THRESHOLD`.
   */
  emergenceAuthorCount: number;
  /**
   * True when the capture arrived on a surface that does not authenticate its
   * author. Today that means a shared mailbox: an SMTP `From:`
   * is asserted by the sender, and Harbor does not evaluate SPF/DKIM/DMARC, so
   * "this mail is from that sender" is a claim, not a fact. Slack, the trackers
   * and the forges all authenticate the account that wrote the text; mail does
   * not.
   *
   * Routes to Tier C: held under `manual` and `hybrid`, auto-inserted only by a
   * workspace that explicitly chose full `auto`. Not a hard veto: see
   * `identityIsTrusted` on {@link decideAutoInsert} for that, because a
   * spoofed sender that does not resolve to a person is already stopped there,
   * and this tier is about the residual: a resolved sender we cannot prove.
   */
  senderIsUnauthenticated: boolean;
  /**
   * True when the atom's body is itself an imperative addressed to an AI agent.
   * Today that means the agent-rules arm (`CLAUDE.md`, `AGENTS.md`,
   * `.cursorrules`, `.cursor/rules/*.mdc`, `copilot-instructions.md`).
   *
   * Prompt hardening cannot help this arm: the distiller is told never to
   * follow the imperatives it reads, but the arm's whole job is to transport
   * them into another agent's context. Its prompt also runs the lowest bar in
   * the system on purpose ("A rule with no stated reason is still a rule").
   * Lowest bar plus highest authority should not clear a gate nobody opened, so
   * it lands in Tier C and a human sees it, unless the workspace chose full
   * `auto`.
   */
  atomIsAgentDirective: boolean;
  /**
   * True when the source could name the author of the item but not the author
   * of the quote. Today that means a meeting transcript: Granola gives one owner
   * per note and no per-speaker identity, so every atom a meeting yields
   * carries the id of whoever recorded it.
   *
   * It needs its own router because `identityIsTrusted`'s person arm reads
   * `provenance.resolvedUserId` and asks "is this a person?". On a transcript
   * the answer is yes, about the wrong person: the veto passes on behalf of an
   * external participant whose sentence became the atom. The closed-unit arm
   * cannot rescue it either: `unit-openness.ts` answers `false` for both
   * meeting slots.
   *
   * Routes to Tier C, held under `manual` and `hybrid`, auto-inserted only by a
   * workspace that explicitly chose full `auto`. Not a veto, for the same reason
   * `senderIsUnauthenticated` is not: a meeting between people who work together is the normal
   * case and most of these atoms are fine. See
   * `services/connectors/quote-authorship.ts`.
   */
  quoteAuthorIsUnverified: boolean;
}

/**
 * The hard router that sent a learning to Tier C, named for the hold telemetry
 * so holds can be split by cause.
 */
export type TierCRouter =
  | 'contradiction'
  | 'unauthenticated_sender'
  | 'agent_directive'
  | 'unverified_quote';

/**
 * Which hard router, if any, routes this learning to Tier C. Pure; order
 * matters: the first matching router wins, and it is the one reported.
 *
 * `qualifyLearningTier` answers C exactly when this is non-null, by calling it,
 * so the name a hold reports cannot drift from the tier that held it.
 */
export function tierCRouter(input: QualifyLearningInput): TierCRouter | null {
  // A contradiction is always Tier C (never auto; see policy).
  if (input.contradictsLiveAtom) {
    return 'contradiction';
  }
  // FACT is not routed here: an auto-added memory goes live on trial
  // (`Fact.autoProvisional`) and is archived if nobody is sent it.
  //
  // The two surfaces where the atom would carry more authority than the
  // surface earned. Both are Tier C rather than a veto:
  // a workspace that deliberately set full `auto` has opted into exactly this,
  // and that is a different statement from a default that never asked.
  if (input.senderIsUnauthenticated) {
    return 'unauthenticated_sender';
  }
  if (input.atomIsAgentDirective) {
    return 'agent_directive';
  }
  // The atom is attributed to the item's owner and not to whoever actually
  // said it, so the authorship veto was answered about the wrong person. Tier
  // C for the same reason as the two above: full `auto` opted into this, a
  // default did not.
  if (input.quoteAuthorIsUnverified) {
    return 'unverified_quote';
  }
  return null;
}

/**
 * Classify a learning into a tier. Pure; order matters - the hard routers
 * (`tierCRouter`) are checked before the permissive one (emergence).
 */
export function qualifyLearningTier(input: QualifyLearningInput): LearningTier {
  if (tierCRouter(input) !== null) {
    return 'C';
  }
  // Tier B: an emergence-corroborated shared convention.
  if (input.emergenceAuthorCount >= EMERGENCE_AUTHOR_THRESHOLD) {
    return 'B';
  }
  // Everything else: a novel single-author convention / pattern / gotcha /
  // memory. Routine - the hard routers above have already taken the risky
  // shapes out, so what is left is what `hybrid` exists to auto-add.
  return 'A';
}

/**
 * Decide whether to auto-promote a learning or flag it for manual approval.
 *
 * Two invariants the auto path never crosses: a capture nothing places inside
 * this company is always flagged (see `identityIsTrusted` on
 * {@link decideAutoInsert}), and a contradiction is always flagged, in every
 * mode. Auto-archiving a human-curated rule would erode trust irrecoverably, so it is
 * guarded here independently of the tier classification (defense in depth:
 * qualifyLearningTier already routes a contradiction to Tier C).
 */
export function shouldAutoPromote(
  tier: LearningTier,
  effectiveMode: KgAutoMode,
  contradictsLiveAtom: boolean
): PromotionDecision {
  if (contradictsLiveAtom) {
    return 'flag';
  }
  if (effectiveMode === 'manual') {
    return 'flag';
  }
  if (effectiveMode === 'hybrid') {
    // Hybrid = "auto the safe (A/B), flag the important/not-sure (C)".
    return tier === 'C' ? 'flag' : 'promote';
  }
  // Full auto: promote every tier (contradiction already returned above).
  return 'promote';
}

/**
 * The three review-gate policies (`WorkspaceAgentSettings.reviewPolicy`), from
 * most permissive to strictest. Orthogonal to `KgAutoMode`: the mode decides how
 * aggressive auto-insert is; the review policy decides what still requires a
 * human review. A capture auto-adds only when both allow it (stricter wins).
 */
export const REVIEW_POLICIES = ['none', 'high_risk', 'all'] as const;
export type ReviewPolicy = (typeof REVIEW_POLICIES)[number];

/** Narrow an unknown value to a valid ReviewPolicy. */
function isReviewPolicy(value: unknown): value is ReviewPolicy {
  return value === 'none' || value === 'high_risk' || value === 'all';
}

/**
 * Read the workspace review policy out of the (string-typed) settings column.
 * Fails to the stricter side ('all' = require the most review) on an
 * unrecognized value. The column is a validated enum defaulting to 'none', so a
 * malformed value is not expected - this is defense in depth.
 */
export function parseReviewPolicy(value: unknown): ReviewPolicy {
  return isReviewPolicy(value) ? value : 'all';
}

/**
 * Whether the review policy permits an auto-insert (does not require a human
 * review) for this capture. An independent veto composed with the mode:
 *  - 'none' / 'high_risk' → the mode decides.
 *  - 'all'               → everything requires review.
 * A contradiction always requires review (defense in depth; `shouldAutoPromote`
 * force-flags it too).
 *
 * The settings page shows one dial: `all` reads as Manual, and `none` behaves
 * as `high_risk`, which hold the same things.
 */
export function reviewGateAllows(
  contradictsLiveAtom: boolean,
  reviewPolicy: ReviewPolicy
): boolean {
  if (contradictsLiveAtom) {
    return false;
  }
  return reviewPolicy !== 'all';
}

/**
 * The composed auto-insert decision used by every capture path (Tier B / C).
 * Two orthogonal vetoes (the workspace mode, how aggressive, and the review
 * policy, what still needs a human) plus the contradiction safety net.
 * Stricter always wins.
 *
 * The mode is unconditional, with no exemption for any tier. It is a
 * shared-brain noise budget, existing so one person cannot flood everyone
 * else's recall; a capture that skipped it would auto-insert into every
 * person's recall with no human in the loop.
 *
 * There is no per-user mode. If a per-person posture is ever wanted (say, a
 * contractor being conservative in a client's workspace), it belongs on the
 * person's place in the workspace as its own field, not as a third aggressiveness dial multiplying
 * against these two.
 */
export function decideAutoInsert(params: {
  tier: LearningTier;
  /** Not read here; the kind's routing lives in `qualifyLearningTier`, which
   *  every caller runs. */
  kind: LearningKind;
  contradictsLiveAtom: boolean;
  workspaceMode: KgAutoMode;
  reviewPolicy: ReviewPolicy;
  /**
   * False when nothing about this capture places its author inside the company.
   *
   * The third veto, and unlike the other two it answers a question the mode and
   * the review policy never ask: did anyone here write this? Every ingest inlet
   * accepts text from people outside the workspace: a Slack Connect guest, an
   * external participant on a recorded call, a Jira Service Desk reporter (a
   * customer), an outside contributor's PR body, and, with no account anywhere,
   * anyone who can send mail to a watched address.
   *
   * It is satisfied two ways, and either is enough:
   *
   *  - `linkedToMember`: we know exactly who wrote this and they hold an
   *    account here. The identity resolver matches on email, and GitHub,
   *    GitLab and Slack hand us a bare handle, so this arm alone would never
   *    be true for those sources.
   *  - `unitIsClosed`: we do not know which person `octocat` is, and the
   *    room they wrote in answers for them: a private repository is
   *    push-restricted to people someone with manage rights let in, so everyone who can write
   *    there was already vetted by that decision. See `unit-openness.ts`, which
   *    is deliberately stingy about which sources may make this claim.
   *
   * Still a veto in every mode, including full `auto`. "Auto" is a statement
   * about trusting this company's captures, not strangers. It is held here
   * rather than as a tier because a tier is overridable and this must not be. A
   * public repo, a mailbox and a shared Drive folder are all still open, and an
   * unlinked author in one of them is still stopped.
   *
   * Do not satisfy this with a usage fallback. `resolveUsageUser` answers "who
   * pays for this token spend" and falls back to the integration owner; it does
   * not answer "who wrote this", and passing it here would attribute a
   * stranger's text to the person who connected the mailbox. The closed-unit arm
   * is different: it does not claim the person wrote the text, it claims the
   * room only admits vetted people, and the atom carries the real author in
   * `provenance.identityId` either way.
   */
  identityIsTrusted: boolean;
}): PromotionDecision {
  return explainAutoInsert(params).decision;
}

/** Why an auto-insert was held. `null` on the promote path. */
export type AutoInsertHoldReason = 'untrusted' | 'tier' | 'review_policy';

interface AutoInsertVerdict {
  decision: PromotionDecision;
  reason: AutoInsertHoldReason | null;
}

/**
 * {@link decideAutoInsert}, with the losing veto named.
 *
 * The same code path, not a parallel one: `decideAutoInsert` is one line calling
 * this, so the reason cannot drift from the decision it explains. Without the
 * reason, a held candidate and a promoted one that lost a race are
 * indistinguishable in the ledger.
 *
 * A contradiction reports `tier`, not a reason of its own. It is routed to
 * Tier C by `qualifyLearningTier` and force-flagged by `shouldAutoPromote`, so
 * `tier` is the honest label, and the funnel keeps `untrusted` holds apart
 * from tier holds.
 */
export function explainAutoInsert(params: {
  tier: LearningTier;
  kind: LearningKind;
  contradictsLiveAtom: boolean;
  workspaceMode: KgAutoMode;
  reviewPolicy: ReviewPolicy;
  identityIsTrusted: boolean;
}): AutoInsertVerdict {
  if (!params.identityIsTrusted) {
    return { decision: 'flag', reason: 'untrusted' };
  }
  const modePromotes =
    shouldAutoPromote(
      params.tier,
      params.workspaceMode,
      params.contradictsLiveAtom
    ) === 'promote';
  if (!modePromotes) {
    return { decision: 'flag', reason: 'tier' };
  }
  return reviewGateAllows(params.contradictsLiveAtom, params.reviewPolicy)
    ? { decision: 'promote', reason: null }
    : { decision: 'flag', reason: 'review_policy' };
}

/** Narrow an unknown value to a valid KgAutoMode. */
export function isKgAutoMode(value: unknown): value is KgAutoMode {
  return value === 'manual' || value === 'hybrid' || value === 'auto';
}

// Existing rows may still carry a `metadata.kgAutoMode` key. It is one key in a
// shared JSON blob (`updateMemberAiContext` writes others) and nothing reads
// it, so there is nothing to migrate.
