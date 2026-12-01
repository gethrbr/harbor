/**
 * The knowledge graph's atom, edge and manifest types.
 *
 * Schema contract: every atom and manifest persisted under v1 is immutable
 * storage. Adding a new field is always safe (readers ignore unknown keys).
 * Changing the shape of an existing field requires bumping
 * `KG_SCHEMA_VERSION` and running a manifest-wide migration.
 */

// The only import in this file, and it is one-directional on purpose:
// `lib/kg/atom-acl.ts` imports nothing at all (it is deliberately Prisma-free
// and unit-testable in isolation), so the ACL vocabulary can be named here
// without a cycle.
import type { ActionGuardLabel } from '@/lib/kg/action-guard-label';
import type { AtomSourceVisibility } from '@/lib/kg/atom-acl';
import type { HelpKind } from '@/lib/kg/help-kind';
import {
  STORED_FACT_ATOM_TYPE,
  STORED_FACT_ID_KEY,
} from '@/lib/kg/stored-values';

export const KG_SCHEMA_VERSION = 1 as const;

/** Hard caps enforced at ingestion and injection. */
export const KG_LIMITS = {
  /** Max atom body length in characters. BM25 tie-breaks degrade below this. */
  MAX_BODY_CHARS: 800,
  /** Min body length for ingestion; below this the quality signal is noise. */
  MIN_BODY_CHARS: 30,
  /** Max normalized tags per atom. Dedupe keeps highest-priority signals. */
  MAX_TAGS_PER_ATOM: 5,
  /** Max edges per atom across all types combined. Trim lowest-weight first. */
  MAX_EDGES_PER_ATOM: 12,
  /** Jaccard threshold for emitting a tag-overlap edge. */
  TAG_OVERLAP_THRESHOLD: 0.4,
  /** Max atoms to inject into agent run context (v1.1: reduced from 20). */
  INJECTION_ATOM_LIMIT: 12,
  /** Max total chars for injected atoms (~500 tokens). */
  INJECTION_CHAR_BUDGET: 2000,
  /** Max atoms to select during graph-bonus iteration. */
  INJECTION_TOTAL_CAP: 20,
  /** Max atom body length for standalone doc atoms. */
  MAX_DOC_BODY_CHARS: 600,
  /**
   * Cap for the per-chunk doc title header, so a pathological
   * doc name cannot eat the body budget it is subtracted from.
   */
  MAX_DOC_HEADER_CHARS: 80,
  /**
   * Max atoms one doc may produce.
   *
   * Each atom carries a 1,536-float embedding (~20KB) into every recall, so the
   * cap bounds the cost of one pasted document. Hitting it emits
   * `kg.doc_chunk.capped` naming the dropped char count (invariant #4).
   */
  MAX_DOC_CHUNKS: 200,
  /** Min content change (chars) to trigger a doc atom update. */
  DOC_UPDATE_CONTENT_THRESHOLD: 50,
  /**
   * Initial-confidence band for Class-B *automatic* atoms (task / run-outcome /
   * doc), which enter with no human review or significance gate. They seed
   * unproven inside this band, scaled by how much corroborating signal each
   * carries (`classBSeedConfidence`), and must earn rank via reinforcement,
   * self-pruning through decay if they never do. Both bounds stay below the 0.85
   * human-approved convention prior, so a curated rule always outranks a fresh
   * automatic atom of equal relevance. A bare done-transition / failed run /
   * stub doc seeds at the floor; a PR-merged run with a multi-file diff and
   * comments seeds near the max.
   */
  CLASS_B_CONFIDENCE_FLOOR: 0.5,
  CLASS_B_CONFIDENCE_MAX: 0.7,
  /**
   * Positive-only reinforcement applied to the atoms a *free*
   * chat injected, when it closes after real engagement. A free chat has no
   * outcome (no merged PR, no tests, no labels) so `reinforceFromCompletion`'s
   * tag-Jaccard ±credit doesn't apply; this is the honest middle weight between
   * the +0.01 bare retrieval touch and the +0.05 outcome credit - "this atom
   * shaped an engaged session," no penalty branch. Moves `lastReinforcedAt`
   * (counts as genuine use for decay).
   */
  SESSION_USAGE_REINFORCE: 0.02,
  /**
   * Max distinct task-class buckets kept in an atom's outcome ledger
   * (`OutcomeLedger.byClass`). The ledger must stay bounded (CAS-safe,
   * size-gauged): once an atom has seen this many classes, the lowest-evidence
   * bucket (fewest wins+losses) is evicted to make room for a newly-seen one.
   * Small on purpose: an atom is only meaningfully "situational" across a
   * handful of work-types.
   */
  OUTCOME_LEDGER_MAX_CLASSES: 4,
  /**
   * Beta-prior pseudo-count strength for the outcome `trust` estimator
   * (`ledgerTrustScore`). The atom's `confidence` is the prior mean; this is how
   * many decided outcomes it takes for the empirical win-rate to overcome that
   * prior. Higher = more conservative (a few lucky runs can't crown an atom: a
   * small-sample overfitting guard). At `4`, ~4 decided
   * outcomes move the estimate roughly halfway from the confidence prior to the
   * observed rate.
   */
  OUTCOME_TRUST_PRIOR_STRENGTH: 4,
  /**
   * Z multiplier for the Beta posterior LOWER bound (one-sided).
   * `1.0` ≈ an 84% lower confidence bound: gentle pessimism that keeps under-tried
   * atoms near the prior and only lets high-evidence atoms earn a wider authority
   * band. Deliberately below the 1.96 (95%) textbook value - ranking is a
   * soft reorder under relevance, not a hard gate.
   */
  OUTCOME_TRUST_Z: 1.0,
  /**
   * Capture "anchor guard" - Levenshtein-similarity threshold
   * above which a `record_learning` capture is treated as a restatement of an
   * existing LIVE atom: instead of staging a near-duplicate, we reinforce the
   * matched atom. Conservative on purpose (high bar → few false reinforces);
   * the metric is whole-body normalized edit-distance, so it catches restated
   * conventions and tolerates a long memory-chunk missing the embedded rule.
   * Env-overridable via `KG_CAPTURE_DEDUPE_SIMILARITY` (read at the staging call
   * site); the whole branch is gated off behind `KG_CAPTURE_DEDUPE_ENABLED`.
   */
  CAPTURE_DEDUPE_SIMILARITY: 0.85,
} as const;

/**
 * Recall-weight multiplier for an unproven, auto-inserted shared convention.
 * With `KG_PROVISIONAL_RANKING=on`, a provisional atom competes at this
 * fraction of its confidence in `rankingConfidence` until it graduates (a
 * genuine reinforcement clears the marker, giving full weight). Off by
 * default. See `KnowledgeManifest`'s `autoProvisional` field and the
 * `Convention.autoProvisional` durable mirror.
 */
export const PROVISIONAL_CONFIDENCE_MULTIPLIER = 0.7;

/**
 * A provisional atom that goes this many days without a genuine reinforcement
 * (`lastReinforcedAt`, falling back to `created`) and without a serve on any
 * surface (`lastServedAt`) is archived by `runProvisionalDecayForWorkspace`
 * (status ARCHIVED, atom dropped from recall, object-store body kept). That is two
 * weekly decay cycles. Human-curated and graduated rules never carry the
 * marker, so they are exempt. Read only when `KG_PROVISIONAL_DECAY=on`; the
 * job is off by default.
 */
export const PROVISIONAL_DECAY_STALE_DAYS = 14;

/**
 * Edge types for v1.1. Enum is closed - adding a new type is additive
 * (readers ignore unknown types) but requires a manifest re-generation
 * pass to backfill existing atoms.
 */
export type EdgeType =
  // Inferred edges (computed at ingestion from tag/file/body similarity)
  | 'tag-overlap' // Jaccard ≥ KG_LIMITS.TAG_OVERLAP_THRESHOLD on normalized tags
  | 'same-tag' // both atoms lead with the same normalized (non-file) tag
  | 'modifies-same-files' // completionMeta.whatChanged file-path overlap
  | 'body-mentions' // body text mentions peer's issueId or top tags
  // v1.1: Explicit relationship edges (task ↔ task)
  | 'parent-of' // this atom's issue is parent of target
  | 'child-of' // this atom's issue is child of target
  | 'blocks' // this atom's issue blocks target
  | 'blocked-by' // this atom's issue is blocked by target
  // v1.1: Task ↔ Doc edges
  | 'documented-in' // task links to doc atom
  | 'documents' // doc atom links back to task
  // v1.2: User ↔ Task edges
  // v2: Cross-manifest edges (built by reinforcement or at ingestion)
  | 'applied-to' // convention → task atom where it was used
  | 'applied-in' // run-outcome → convention atoms injected in that run
  | 'spawned-by' // convention → task atom that triggered the correction
  | 'resolved' // run-outcome → task atom for the same issue
  | 'similar-approach' // run-outcome → run-outcome with overlapping file tags
  | 'related-to' // memory-chunk → other chunks from the same file
  // v1.1: External entity edges (target is external ID, not atom)
  | 'implemented-by' // target: `pr:{owner}/{repo}#{number}`
  | 'designed-in'; // target: `figma:{fileKey}:{nodeId}`

/** Inferred edge types (computed from similarity at ingestion). */
const INFERRED_EDGE_TYPES: readonly EdgeType[] = [
  'tag-overlap',
  'same-tag',
  'modifies-same-files',
  'body-mentions',
] as const;

/** Explicit relationship edge types (from user-created links). */
const EXPLICIT_EDGE_TYPES: readonly EdgeType[] = [
  'parent-of',
  'child-of',
  'blocks',
  'blocked-by',
  'documented-in',
  'documents',
  'applied-to',
  'applied-in',
  'spawned-by',
  'resolved',
  'similar-approach',
  'related-to',
] as const;

/** External entity edge types (target is external ID, not atom). */
export const EXTERNAL_EDGE_TYPES: readonly EdgeType[] = [
  'implemented-by',
  'designed-in',
] as const;

export const EDGE_TYPES: readonly EdgeType[] = [
  ...INFERRED_EDGE_TYPES,
  ...EXPLICIT_EDGE_TYPES,
  ...EXTERNAL_EDGE_TYPES,
] as const;

/**
 * Edge weights used for graph bonus calculation during injection ranking.
 * Higher weights = stronger boost when connected atoms are already selected.
 */
export const EDGE_BONUS_WEIGHTS: Record<EdgeType, number> = {
  // Explicit task relationships (strongest signal)
  'parent-of': 0.2,
  'child-of': 0.2,
  blocks: 0.15,
  'blocked-by': 0.15,
  // Doc relationships
  'documented-in': 0.1,
  documents: 0.1,
  // User ↔ Task relationships
  // Inferred relationships
  'modifies-same-files': 0.12,
  'same-tag': 0.1,
  'body-mentions': 0.1,
  'tag-overlap': 0.08,
  // Cross-manifest relationships (v2)
  'applied-to': 0.15,
  'applied-in': 0.12,
  'spawned-by': 0.1,
  resolved: 0.2,
  'similar-approach': 0.1,
  'related-to': 0.08,
  // External (informational, can't traverse further)
  'implemented-by': 0.05,
  'designed-in': 0.05,
};

export interface Edge {
  /**
   * Target ID. For atom edges: `ka_xxx` or `ka_doc_xxx`.
   * For external edges: `pr:{owner}/{repo}#{number}` or `figma:{fileKey}:{nodeId}`.
   */
  targetId: string;
  type: EdgeType;
  /**
   * 0.0–1.0. For tag-overlap and modifies-same-files this is the Jaccard
   * score. For same-tag and body-mentions this is a binary 1.0.
   * For explicit edges: 1.0. For external edges: 0.8.
   */
  weight: number;
  /** ISO timestamp - feeds future bi-temporal / staleness queries. */
  createdAt: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// The outcome ledger
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Per-atom, bounded record of how the atom fared when it was actually injected
 * into runs.
 *
 * `confidence` stays the popularity/reinforcement prior; this ledger is the
 * earned evidence: how often injecting this atom co-occurred with a winning
 * vs. losing outcome, conditioned on the task class the run belonged to
 * (`byClass`). `ledgerTrustScore` turns it into a serving `trust` signal; the
 * write side only accumulates it, so ranking moves only through that score.
 *
 * Bounded by design (CAS-safe, size-gauged): a handful of scalars plus at most
 * `KG_LIMITS.OUTCOME_LEDGER_MAX_CLASSES` task-class buckets. Absent on legacy
 * atoms → treated as `emptyLedger()`.
 */
export interface OutcomeLedger {
  /** Times this atom was injected into a run that reached the ledger. */
  injected: number;
  /** Of those, runs that reached a decided (non-neutral) outcome. */
  applied: number;
  /** Decided outcomes that were wins. */
  wins: number;
  /** Decided outcomes that were losses. */
  losses: number;
  /** ISO: last decided (win/loss) outcome. Neutral runs don't move it. */
  lastOutcomeAt?: string;
  /**
   * Win/loss tallies conditioned on task-class (`classifyTaskContext`). Bounded
   * to `OUTCOME_LEDGER_MAX_CLASSES`. Absent until the atom has seen a decided
   * outcome.
   */
  byClass?: Record<string, { wins: number; losses: number }>;
}

/** Polarity of a completed run's outcome, w.r.t. the atoms it injected. */
export type OutcomePolarity = 'win' | 'loss' | 'neutral';

/**
 * Coarse work-type axis of a task-class. Rules-first, ~7 buckets; the
 * other axis is a free-form `area` (package / Space), so a class reads e.g.
 * `bugfix:backend`. Situational, deliberately low-cardinality.
 */
type WorkType =
  | 'bugfix'
  | 'feature'
  | 'refactor'
  | 'infra'
  | 'docs'
  | 'test'
  | 'chore';

/** A coarse `${WorkType}:${area}` conditioning bucket. */
type TaskClass = string;

// ─────────────────────────────────────────────────────────────────────────────
// v1.1: Atom type discrimination
// ─────────────────────────────────────────────────────────────────────────────

/** Discriminator for atom types in the manifest. */
export type AtomType =
  | 'convention'
  | typeof STORED_FACT_ATOM_TYPE
  | 'memory-chunk'
  | 'run-outcome';

/**
 * Per-type injection caps for type-diversity budget fill.
 *
 * These are a diversity guard, not a size guard: their job is to stop one
 * atom type monopolising the block. `INJECTION_CHAR_BUDGET` decides how big
 * the block gets, so these numbers must stay high enough to leave that
 * decision to it. A workspace's rulebook is mostly conventions, so a low cap on
 * conventions would drop relevant atoms while budget goes unspent.
 */
export const KG_TYPE_BUDGETS: Record<AtomType, number> = {
  convention: 15,
  'memory-chunk': 9,
  [STORED_FACT_ATOM_TYPE]: 9,
  'run-outcome': 9,
};

/** Short atom types scored by category-match + confidence, not BM25. */
export const SHORT_ATOM_TYPES: readonly AtomType[] = [
  'convention',
  STORED_FACT_ATOM_TYPE,
] as const;

/**
 * Episodic atom types - a record of *what happened* (a run finished, a
 * memory was captured). These are only useful when topically matched to a
 * query; a high-confidence past event surfaced with no topic is noise. The
 * no-query injection paths exclude these so a
 * contextless session gets only the standing rules (convention /
 * fact), which apply regardless of topic. `getTopAtomsByConfidence`
 * itself stays type-agnostic - callers that genuinely want episodic atoms just
 * don't pass this list.
 */
export const EPISODIC_ATOM_TYPES: readonly AtomType[] = [
  'memory-chunk',
  'run-outcome',
] as const;

/**
 * Retired atom types. The retention sweep reaps any atom carrying one (or
 * carrying no `type` at all) so retired vocabulary cannot linger in a
 * manifest, get scored as an unlabelled long atom, and be injected into a real
 * session.
 *
 * This is an allowlist of retired names rather than "anything not in
 * `AtomType`". A reaper that deleted every unrecognised type would also delete
 * forward-dated atoms (a newer build's atom type read by an older one),
 * turning a rollback into data loss.
 */
export const RETIRED_ATOM_TYPES: readonly string[] = [
  'task',
  'user-activity',
  'doc',
  'skill',
] as const;

/**
 * True for a leftover skill atom. Skills are retired, and recall never serves
 * one; other retired types keep their own handling.
 */
export function isLegacySkillAtom(atom: { type?: string }): boolean {
  return atom.type === 'skill';
}

/**
 * PROSE atom types: matched by MEANING (embeddings), not
 * tokens. These carry an `embedding` vector (populated at capture + by the
 * embedding backfill).
 */
export const PROSE_ATOM_TYPES: readonly AtomType[] = [
  'convention',
  STORED_FACT_ATOM_TYPE,
  'memory-chunk',
  'run-outcome',
] as const;

/**
 * The contract `buildContextForRun` uses to
 * number the atoms it selected, so the agent can name them back (`[#7]` …
 * "applied #7"). Given the served set, return one ordinal per atom, in order;
 * `CITATION_ORDINAL_UNNUMBERED` (0) means "render this one unnumbered".
 *
 * Lives here, not on either service, precisely because it is the seam between
 * them: ranking decides WHAT is served, the session served-set log decides what
 * each atom is CALLED for this session, and neither has to know about the other.
 */
export type OrdinalAssigner = (
  atomIds: string[],
  issuedThisServe?: IssuedOrdinals
) => Promise<number[]>;

/**
 * Ordinals a serve has already issued but not yet written to the served-set
 * log, as parallel arrays exactly like the row. See `assignSessionOrdinals`
 * rule 4 for why a second pass in the same serve must pass these.
 */
export interface IssuedOrdinals {
  readonly atomIds: readonly string[];
  readonly ordinals: readonly number[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Base atom fields (shared by task and doc atoms)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The coding agents whose pull requests Harbor can recognise.
 */
export type CodingAgent =
  | 'claude'
  | 'cursor'
  | 'copilot'
  | 'codex'
  | 'jules'
  | 'devin';

/**
 * Which signal named the agent: the PR's author is the agent's bot account,
 * the head branch carries the agent's prefix, or a commit carries its trailer.
 */
export type AgentPrSignal = 'author' | 'branch' | 'trailer';

/**
 * "this came from a pull request a coding agent
 * opened". Stamped on the connector `SourceEvent` (so it rides the ledger
 * payload) and copied onto every atom that event yields, so /review can label
 * the row and later phases can filter on it. Json, no migration.
 */
export interface AgentPrMark {
  agent: CodingAgent;
  signal: AgentPrSignal;
  /** The PR number, for the label ("agent PR #<n>"). */
  prNumber: number;
  /** The PR's head branch, e.g. `claude/fix-retry-x1`, when the payload named it. */
  headRef?: string;
  /**
   * `true`: the text is a person's review of the agent's PR (4b). A new inlet,
   * so every row it yields waits for a person whatever the capture mode
   * (`connector-ingestion.service.ts`, hold reason `agent_pr_review`).
   * `false`: the agent PR's own description, gated as every merged PR is.
   */
  fromReview: boolean;
}

/**
 * Optional source provenance for
 * legibility + citation ("the cited rule from a room the agent was never in").
 * Additive on Base/WorkspaceAtomFields; rides in the `KgAtom.body` JSON, so no
 * migration. For human-gated connector atoms it lives on the `Recommendation`
 * and is copied onto the atom at approve-time. `sourceQuote` is a SHORT verbatim
 * excerpt (the anti-hallucination guard) - never the full message; no raw
 * transcript is ever stored.
 */
export interface AtomProvenance {
  /** What produced this atom. `'connector'` = an external integration stream. */
  origin: 'connector';
  /** Connector source id, e.g. `'slack' | 'gmail' | 'google_calendar'`. */
  connectorId: string;
  /** Deep link back to the source message/thread - the clickable citation. */
  sourceUrl?: string;
  /** Short verbatim excerpt from the source (anti-hallucination; not full text). */
  sourceQuote?: string;
  /** ISO - when the candidate was distilled/captured from the source. */
  capturedAt?: string;
  /**
   * ISO, when the quoted message was written at the
   * source. `capturedAt` is when Harbor read it, which on a 12-month import is
   * the same afternoon for a March decision and its July reversal. May be absent;
   * read both through `provenanceValidTime` (`lib/kg/valid-time.ts`), which falls back.
   */
  validAt?: string;
  /** Resolved internal user id of the actor (IdentityResolver), when matched. */
  resolvedUserId?: string;
  /**
   * `IntegrationUserMapping.id`: WHO wrote
   * the quoted text, whether or not they hold a Harbor account.
   *
   * `resolvedUserId` above answers the narrower question and is absent for
   * everyone unlinked, which is most external contributors most of the time.
   * This is present for any author the source named, so a citation can say
   * "octocat on GitHub" instead of nothing.
   */
  identityId?: string;
  /**
   * Source-control pointer that makes the citation machine-followable, so
   * an agent can open the actual PR / diff:
   *   • `pr`: structured ref `owner/repo#number` (matches the graph PR-node id).
   *   • `repo`: `owner/repo` (the source unit).
   *   • `sha`: the merge commit SHA (`git show <sha>` / the precise diff anchor).
   */
  pr?: string;
  repo?: string;
  sha?: string;
  /**
   * Set when the source item was a coding agent's
   * pull request. Absent on everything else, including every human PR.
   */
  agentPr?: AgentPrMark;
}

/**
 * Fields shared by all atom types.
 */
interface BaseAtomFields {
  schemaVersion: typeof KG_SCHEMA_VERSION;
  id: string;
  workspaceId: string;
  /** Scope axis - atoms belong to exactly one space. */
  spaceId: string;
  /** Normalized (lowercase + porter-stemmed) tags. Max `MAX_TAGS_PER_ATOM`. */
  tags: string[];
  /** Free-form text truncated to `MAX_BODY_CHARS`. */
  body: string;
  confidence: number;
  /** True = excluded from injection, pruned by cron. */
  reverted: boolean;
  /**
   * True = demo / sample / test content. Excluded from real retrieval exactly
   * like `reverted`, but not cron-pruned - it persists for fixtures/onboarding
   * while never ranking into a real run's injection. Absent on legacy atoms
   * (→ treated as falsy). See `isSeedAtom` and the corpus-hygiene guard.
   */
  isSeed?: boolean;
  /** Structured edges. Max `MAX_EDGES_PER_ATOM` across all types. */
  edges: Edge[];
  /** ISO - creation timestamp of this atom record. */
  created: string;
  /** ISO - bumped on every successful injection (a retrieval *touch*). Feeds
   * ranking recency (`stalenessFactor`), not the decay clock - see `lastReinforcedAt`. */
  lastAccessedAt: string;
  /**
   * ISO - last time this atom was genuinely *reinforced*: positive tag-overlap
   * at run/chat completion (`reinforceFromCompletion`), or its own creation.
   * Distinct from `lastAccessedAt`, which a mere injection touch bumps. The decay
   * clock and the staleness expiry tier key on this, so an atom that is
   * injected often but never actually *used* still decays instead of
   * self-reinforcing as noise. Optional: callers fall back to `created`.
   */
  lastReinforcedAt?: string;
  /**
   * ISO - the last time any surface served this atom to an agent or a person
   * (the CLI hook bundle, MCP `get_knowledge` and search, an ask). Stamped by
   * `recordSuccessfulInjection` beside `lastAccessedAt`.
   *
   * Read only by `runProvisionalDecayForWorkspace`, which keeps an auto-added
   * rule that agents are pulling. This moves no confidence, no ranking recency
   * and no space decay.
   *
   * Separate from `lastAccessedAt` because a re-upsert resets that one to now,
   * which would let a reconcile heal keep an unused rule alive forever. Absent
   * on atoms never served.
   */
  lastServedAt?: string;
  /**
   * True = an unproven, auto-inserted shared convention awaiting graduation. Recall down-weights it
   * (`PROVISIONAL_CONFIDENCE_MULTIPLIER`); a genuine reinforcement clears it
   * (`reinforceFromCompletion`); with `KG_PROVISIONAL_DECAY=on`, the weekly pass
   * archives it if it stays un-reinforced past
   * `PROVISIONAL_DECAY_STALE_DAYS`. Convention and fact atoms set it
   * (memories never graduate). Declared on the base so the shared
   * `ManifestEntry` union exposes it to `rankingConfidence`. The durable/queryable mirror is the
   * `Convention.autoProvisional` / `Fact.autoProvisional` column. Absent
   * → treated as falsy (not provisional).
   */
  autoProvisional?: boolean;
  /**
   * Always-on directive - true = a standing rule the recall path force-includes
   * on every in-scope session, bypassing the relevance floor. Declared on the
   * base so the shared `ManifestEntry` union exposes it to `renderGroupedOutput` /
   * `buildContextForRun`. Only convention atoms set it; mirror of
   * `Convention.alwaysInject`. Absent → not always-on (the usual case).
   */
  alwaysInject?: boolean;
  /**
   * ISO timestamp set when the retention fence archived this (episodic) atom
   * out of recall because it aged past the retention window. The atom is
   * `reverted: true` (so every recall/search/edge path already skips it) and
   * carries this marker, which distinguishes a restorable fence archival from
   * a correctness revert (decay/issue-undo, never restored). Cleared on
   * restore (a wider window, or back in window). Rides in body JSON. Absent =
   * not retention-archived. The window is the edition's
   * (`services/usage-limits.ts`, `recallRetentionDays`).
   *
   * Disjoint from `capArchivedAt` (the atom-cap fence): an atom carries at
   * most one marker - each sweep only archives a live (non-reverted) atom and
   * only restores atoms bearing its OWN marker, so retention and cap can never
   * fight over (or flip-flop) the same atom.
   */
  planArchivedAt?: string;
  /**
   * ISO timestamp set when the atom-cap fence
   * LRU-archived this atom out of recall because the workspace exceeded its
   * atom cap. Like `planArchivedAt` the atom is `reverted: true` (skipped
   * everywhere) and this is a restorable fence marker, cleared when the
   * workspace drops back under cap (delete / a higher cap). Distinct from
   * `planArchivedAt` so the cap and retention sweeps stay decoupled (see that
   * field). Mirrored to the indexed `KgAtom.capArchivedAt` column so the daily
   * sweep can find restore candidates without scanning object-store bodies. Rides in body
   * JSON. Absent = not cap-archived.
   */
  capArchivedAt?: string;
  /**
   * Outcome ledger. Accumulated write-side by
   * `applyOutcomeLedger` (flag `KG_OUTCOME_LEDGER_ENABLED`); consumed into a
   * serving `trust` signal by `ledgerTrustScore`. Absent on legacy atoms (→ `emptyLedger`).
   */
  ledger?: OutcomeLedger;
  /**
   * Optional source provenance/citation.
   * Set on connector-sourced atoms (copied from the Recommendation at approve-
   * time); absent on internally-sourced atoms. Rides in body JSON, no migration.
   */
  provenance?: AtomProvenance;
  /**
   * Semantic-recall vector for prose atoms (convention,
   * fact, memory-chunk, doc, run-outcome). `text-embedding-3-small`,
   * 1536-dim. Embedded best-effort at capture; a capture-time embed failure
   * stores the atom without a vector and the backfill/reconcile job fills it in
   * (never blocks capture). Rides in body JSON: the query side reads it from
   * the in-memory manifest, not Postgres. Absent = not yet embedded, so the
   * semantic arm contributes nothing for this atom (degrade to silence, never
   * lexical).
   */
  embedding?: number[];
  /** Model id that produced `embedding`, so a model
   * change is detectable and re-embeddable. Absent iff `embedding` is. */
  embeddingModel?: string;
  /**
   * How far this atom may reach, from the source it was distilled from.
   * Mirrored to the indexed `KgAtom.sourceVisibility` column; the body is the
   * source of record, exactly as with `capArchivedAt`.
   *
   * Absent = grandfathered, not public. Read through `ATOM_ACL_GRANDFATHER`
   * (`lib/kg/atom-acl.ts`), never directly. No ingest path stamps it.
   */
  sourceVisibility?: AtomSourceVisibility;
  /**
   * User or workspace ids that may reach this atom when
   * `sourceVisibility` is `RESTRICTED`. Empty/absent otherwise.
   *
   * Not tags: `MAX_TAGS_PER_ATOM` is 5 and a source ACL is unbounded, so an
   * ACL encoded in tags truncates into a WIDER grant.
   */
  aclPrincipals?: string[];
  /**
   * Bumped when the source's ACL changes, so a backfill can find stale
   * stamps. Nothing writes it; `atom-acl-coverage` counts the atoms without it.
   */
  aclVersion?: number;
  /** object-store key of the backing atom file. */
  storeKey: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// v2: Workspace atom fields (no spaceId - workspace-scoped)
// ─────────────────────────────────────────────────────────────────────────────

export interface WorkspaceAtomFields {
  schemaVersion: typeof KG_SCHEMA_VERSION;
  id: string;
  workspaceId: string;
  tags: string[];
  body: string;
  confidence: number;
  reverted: boolean;
  /** See `BaseAtomFields.isSeed` - demo/sample/test content, never ranked. */
  isSeed?: boolean;
  edges: Edge[];
  created: string;
  lastAccessedAt: string;
  /** See `BaseAtomFields.lastReinforcedAt` - reinforcement recency that the
   * decay clock + staleness expiry key on. Optional for legacy atoms
   * → callers fall back to `created`. */
  lastReinforcedAt?: string;
  /** See `BaseAtomFields.lastServedAt` - the serve clock that only the
   * provisional-decay pass reads. */
  lastServedAt?: string;
  /** See `BaseAtomFields.autoProvisional` - TRUE = unproven auto-inserted shared
   * convention (Tier B/C) awaiting graduation; recall-down-weighted then
   * graduated-or-archived. Convention and fact atoms set it. Mirror
   * of `Convention.autoProvisional` / `Fact.autoProvisional`. */
  autoProvisional?: boolean;
  /** See `BaseAtomFields.alwaysInject` - TRUE = a standing directive the recall
   * path force-includes on every in-scope session, bypassing the relevance floor.
   * Only convention atoms set it. Mirror of `Convention.alwaysInject`. */
  alwaysInject?: boolean;
  /**
   * What kind of help this rule or fact is, labelled once
   * by the help-kind sweep (`lib/kg/help-kind.ts`). Kept across a re-upsert
   * while the body is unchanged, dropped on an edit so the sweep labels the
   * new text. Absent means not labelled yet, which ranks as it always has.
   */
  helpKind?: HelpKind;
  /**
   * `HELP_KIND_LABEL_VERSION` when `helpKind` was written. Absent means the
   * first label set (v1); the sweep relabels an atom whose version is older
   * than the current set, so a kind added later reaches it.
   */
  helpKindV?: number;
  /**
   * One line, `When <tasks>: <what to do>`,
   * that the reader reads before the body (`lib/kg/rule-card.ts`). Written by
   * the card sweep, kept across a re-upsert while the body is unchanged and
   * dropped on an edit. Search does not read it, and it is never rendered to
   * the agent. Rides in body JSON, no migration.
   */
  card?: string;
  /** `RULE_CARD_VERSION` when `card` was written. */
  cardV?: number;
  /**
   * Which agent actions this rule
   * governs, and how (`lib/kg/action-guard-label.ts`). `null` means labelled
   * and governing none; absent means not labelled yet. Written by the
   * action-guard sweep, kept across a re-upsert while the body is unchanged,
   * dropped on an edit. Rides in body JSON, no migration.
   */
  actionGuard?: ActionGuardLabel | null;
  /** `ACTION_GUARD_LABEL_VERSION` when `actionGuard` was written. */
  actionGuardV?: number;
  /**
   * Where this rule applies, as file patterns, so the
   * pull hook can hand it to an agent the moment it touches such a file
   * (`lib/kg/path-anchors.ts`). Derived from the body by the hourly anchor
   * sweep; kept across a re-upsert while the body is unchanged, dropped on an
   * edit. Absent means not derived yet; `paths: []` means the text names no
   * file. Rides in body JSON, no migration.
   */
  anchors?: AtomAnchors;
  /** See `BaseAtomFields.ledger` - Experience-Layer outcome ledger. */
  ledger?: OutcomeLedger;
  /** See `BaseAtomFields.provenance` - optional connector source/citation. */
  provenance?: AtomProvenance;
  /** See `BaseAtomFields.embedding` - semantic-recall
   * vector. Set on prose workspace atoms (convention / fact /
   * memory-chunk). */
  embedding?: number[];
  /** See `BaseAtomFields.embeddingModel`. */
  embeddingModel?: string;
  /**
   * Optional content-expiry
   * horizon (ISO). Set on a time-bound-but-durable fact distilled with a
   * resolvable horizon; copied from the Recommendation/row at approve-time.
   * The relational row is the sweep's source of truth; this rides on
   * the atom for legibility + future near-expiry ranking. Rides in body JSON,
   * no migration. Absent = no horizon.
   */
  expiresAt?: string;
  /**
   * See `BaseAtomFields.planArchivedAt`. Present so the shared
   * `ManifestEntry` union (which spans space and workspace atoms) keeps the
   * field, but workspace/curated atoms are exempt from time retention
   * (episodic-only), so in practice they never carry it. The cap is their only
   * plan fence (see `capArchivedAt`).
   */
  planArchivedAt?: string;
  /**
   * See `BaseAtomFields.capArchivedAt`. Set when the atom
   * cap LRU-archives this curated atom out of recall; cleared on restore.
   * The cap is the only plan fence that applies to workspace/curated atoms.
   */
  capArchivedAt?: string;
  /**
   * See `BaseAtomFields.sourceVisibility`. Absent = grandfathered, read
   * through `ATOM_ACL_GRANDFATHER`, never directly.
   *
   * A convention or fact authored in-product is `WORKSPACE` by nature,
   * but nothing stamps it, so a curated atom reads as grandfathered.
   */
  sourceVisibility?: AtomSourceVisibility;
  /** See `BaseAtomFields.aclPrincipals`. */
  aclPrincipals?: string[];
  /** See `BaseAtomFields.aclVersion`. */
  aclVersion?: number;
  storeKey: string;
  /**
   * An open challenge to this rule, as a recall saw it.
   * Query-time only: `buildContextForRun` sets it on a per-request copy from
   * the workspace's open CONTRADICTS conflicts, and no writer ever stores it.
   */
  disputed?: DisputedRule;
}

/** Where a rule applies: file patterns, and the derivation version they came from. */
export interface AtomAnchors {
  /** Globs over repo-relative paths (`packages/cli/src/hooks/**`, `**\/nav-main.tsx`) or `~/` paths. */
  paths: string[];
  /** `PATH_ANCHOR_VERSION` at derivation; the sweep re-derives older ones. */
  v: number;
}

/**
 * 3b: an open CONTRADICTS conflict that names a live rule as the incumbent,
 * as that rule's served line carries it.
 */
export interface DisputedRule {
  /** ISO time the oldest open challenge to the rule was filed. */
  since: string;
  /**
   * The challenger, cut to `DISPUTED_RULE_MAX_CHARS`. Absent when the reader
   * cannot see the challenger's space, so the line says only "disputed".
   */
  body?: string;
  /**
   * Every open challenge came from an agent's `wrong:` flag, none from a
   * person, so the line says an agent flagged it rather than that it is
   * disputed.
   */
  byAgent?: true;
}

// ─────────────────────────────────────────────────────────────────────────────
// v2: Convention Atom
// ─────────────────────────────────────────────────────────────────────────────

export interface ConventionManifestEntry extends WorkspaceAtomFields {
  type: 'convention';
  conventionId: string;
  // The originating LearningKind, so prompt-injection
  // and atom inspectors can distinguish Pattern/Gotcha/Preference from plain
  // Convention rows. Null when unknown (pre-existing rows / MANUAL entries).
  kind?: 'CONVENTION' | 'PATTERN' | 'GOTCHA' | 'PREFERENCE' | null;
  /**
   * The rule this one replaced, read from the newest
   * settled conflict it won. Rendered as "since <day>, replaces: <rule>" for
   * 30 days after `since`, so an agent told "use Vitest" beside 200 Jest files
   * can tell a migration from a wrong rule. Absent on a rule that replaced
   * nothing.
   */
  replaces?: ReplacedRule;
}

/** The losing side of a settled conflict, as its winner carries it. */
export interface ReplacedRule {
  /** The loser's body, cut to `REPLACED_RULE_MAX_CHARS`. */
  body: string;
  /** ISO time the conflict was settled. */
  since: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// v2: Fact Atom
// ─────────────────────────────────────────────────────────────────────────────

export interface FactManifestEntry extends WorkspaceAtomFields {
  type: typeof STORED_FACT_ATOM_TYPE;
  /** Stored under its first name; see `lib/kg/stored-values.ts`. */
  [STORED_FACT_ID_KEY]: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// v2: Memory Chunk Atom
// ─────────────────────────────────────────────────────────────────────────────

export interface MemoryChunkManifestEntry extends WorkspaceAtomFields {
  type: 'memory-chunk';
  filePath: string;
  chunkIndex: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// v2: Run Outcome Atom (space-scoped)
// ─────────────────────────────────────────────────────────────────────────────

export interface RunOutcomeManifestEntry extends BaseAtomFields {
  type: 'run-outcome';
  agentRunId: string;
  /**
   * A run outcome ties to the chat SESSION that produced it, not to an
   * Issue. Absent for an autonomous run (no session) and on legacy atoms
   * that carry `issueId` instead.
   */
  sessionId?: string;
  /**
   * Terminal outcome of the run. `'failure'` atoms are written too, because
   * the failure mode is the learning: a future run on the same work needs to
   * know what was already tried and didn't work. Absent → treated as `'success'`. Failure atoms carry
   * a `failed` tag + a body marker.
   */
  outcome?: 'success' | 'failure';
}

// ─────────────────────────────────────────────────────────────────────────────
// Union types and backward compatibility
// ─────────────────────────────────────────────────────────────────────────────

/** Workspace-scoped manifest entry types. */
export type WorkspaceManifestEntry =
  | ConventionManifestEntry
  | FactManifestEntry
  | MemoryChunkManifestEntry;

/**
 * Manifest entry - discriminated union of all atom types.
 * Use `entry.type` to narrow, or use the type guards below.
 */
export type ManifestEntry =
  | ConventionManifestEntry
  | FactManifestEntry
  | MemoryChunkManifestEntry
  | RunOutcomeManifestEntry;

export function isConventionAtom(
  entry: ManifestEntry | WorkspaceManifestEntry
): entry is ConventionManifestEntry {
  return 'type' in entry && entry.type === 'convention';
}

export function isFactAtom(
  entry: ManifestEntry | WorkspaceManifestEntry
): entry is FactManifestEntry {
  return 'type' in entry && entry.type === STORED_FACT_ATOM_TYPE;
}

export function isMemoryChunkAtom(
  entry: ManifestEntry | WorkspaceManifestEntry
): entry is MemoryChunkManifestEntry {
  return 'type' in entry && entry.type === 'memory-chunk';
}

export function isRunOutcomeAtom(
  entry: ManifestEntry
): entry is RunOutcomeManifestEntry {
  return 'type' in entry && entry.type === 'run-outcome';
}

/**
 * Is this atom demo / sample / test content that must never rank into a real
 * run's injection? Single source of truth for the corpus-hygiene retrieval
 * guard (see `BaseAtomFields.isSeed`). Deliberately keyed on the dedicated
 * `isSeed` flag rather than the overloaded task/run `source` field, which the
 * retrieval-eval fixtures set to `'test'` on atoms that are *meant* to rank.
 */
export function isSeedAtom(entry: { isSeed?: boolean }): boolean {
  return entry.isSeed === true;
}

/**
 * The shortest body that can carry a rule. Below this an atom is a
 * placeholder, not knowledge.
 *
 * Picked from a real corpus rather than guessed: everything at or under 19
 * chars was junk (`"Untitled"`, `"asdasd"`, `"did a thing"`), and the first
 * genuine rule appeared at 24 (`"Always use named exports"`). 20 sits in that
 * gap.
 */
export const MIN_ATOM_BODY_CHARS = 20;

/**
 * Can this atom inform the model at all?
 *
 * This is a content check, deliberately not a relevance one, and that is why
 * it is safe. No score-keyed bar can separate padding from useful atoms,
 * because a complementary atom (the memory next to the convention)
 * legitimately scores far below its bundle's top hit - that is what
 * `KG_TYPE_BUDGETS` admits on purpose. Body length is orthogonal to all of
 * that: a complement is short on score, never on content.
 *
 * An atom that cannot inform the model also cannot be cited, so excluding it
 * is pure waste removal with no recall trade.
 */
export function hasInjectableContent(entry: { body?: string }): boolean {
  return (entry.body ?? '').trim().length >= MIN_ATOM_BODY_CHARS;
}

/**
 * Initial confidence for a Class-B *automatic* atom, scaled by how much
 * corroborating signal it carries. `signals` is the list of significance
 * predicates evaluated at the call site. The fraction that hold maps linearly
 * across the [`CLASS_B_CONFIDENCE_FLOOR`, `CLASS_B_CONFIDENCE_MAX`] band: a
 * bare atom (no signal) seeds at the floor and must earn rank via
 * reinforcement; a fully-corroborated atom seeds at the max, still below the
 * 0.85 human-approved convention prior. Curated conventions do not use this;
 * they enter human-approved at their own confidence.
 *
 * Pure + deterministic (rounded to 2dp for diff-stable manifests) so the
 * ingestion eval and the unit suite can pin it.
 */
export function classBSeedConfidence(signals: boolean[]): number {
  const lo = KG_LIMITS.CLASS_B_CONFIDENCE_FLOOR;
  const hi = KG_LIMITS.CLASS_B_CONFIDENCE_MAX;
  if (signals.length === 0) return lo;
  const fraction = signals.filter(Boolean).length / signals.length;
  return Math.round((lo + fraction * (hi - lo)) * 100) / 100;
}

// ─────────────────────────────────────────────────────────────────────────────
// Task-class classification (the conditioning variable)
// ─────────────────────────────────────────────────────────────────────────────

/** Inputs available at credit time (run completion) or read time (a query). */
interface TaskClassInput {
  title?: string | null;
  description?: string | null;
  labels?: string[];
  branch?: string | null;
  /** Changed file paths (write-side) - strongest `area` + work-type signal. */
  filePaths?: string[];
  /** Read-side free-form context, when there are no file paths yet. */
  query?: string | null;
  /** Explicit area hint (a space slug) when paths don't resolve. */
  areaHint?: string | null;
}

const WORK_TYPE_KEYWORDS: Array<{ type: WorkType; re: RegExp }> = [
  // Order = priority: the first match wins. Most-specific first.
  { type: 'test', re: /\b(test|spec|e2e|coverage|flake|flaky)\b/ },
  { type: 'docs', re: /\b(docs?|documentation|readme|changelog|comment)\b/ },
  {
    type: 'infra',
    re: /\b(ci|cd|pipeline|deploy|docker|k8s|kubernetes|helm|terraform|infra|infrastructure|release|build|migration|cron|ops)\b/,
  },
  {
    type: 'refactor',
    re: /\b(refactor|cleanup|clean[\s-]?up|rename|tidy|dedupe|simplify|extract)\b/,
  },
  {
    type: 'bugfix',
    re: /\b(fix|bug|hotfix|patch|regression|broken|crash|error|defect)\b/,
  },
  {
    type: 'feature',
    re: /\b(feat|feature|add|implement|introduce|support|new|enhance|enhancement)\b/,
  },
  {
    type: 'chore',
    re: /\b(chore|bump|deps|dependency|dependencies|version|lockfile|config)\b/,
  },
];

/** Path-derived `area` - package/dir root the work touched. */
function areaFromPaths(filePaths: string[]): string | null {
  const counts = new Map<string, number>();
  for (const raw of filePaths) {
    const path = raw.replace(/\\/g, '/').replace(/^\.?\//, '');
    const segs = path.split('/').filter(Boolean);
    let area: string | null = null;
    const pkgIdx = segs.indexOf('packages');
    if (pkgIdx >= 0 && segs[pkgIdx + 1]) {
      area = segs[pkgIdx + 1];
    } else if (segs.length > 1) {
      // First directory of a multi-segment path. A bare root file
      // (`README.md`) contributes no area signal.
      area = segs[0];
    }
    if (area) counts.set(area, (counts.get(area) ?? 0) + 1);
  }
  if (counts.size === 0) return null;
  // Most-touched area wins; ties broken by lexical order for determinism.
  return [...counts.entries()].sort((a, b) =>
    b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])
  )[0][0];
}

/** True iff (case-insensitively) > half the paths look like test files. */
function pathsAreMostlyTests(filePaths: string[]): boolean {
  if (filePaths.length === 0) return false;
  const isTest = (p: string): boolean =>
    /(^|\/)(__tests__|tests?|e2e)(\/|$)|\.(test|spec)\.[a-z]+$/i.test(p);
  return filePaths.filter(isTest).length * 2 > filePaths.length;
}

/** True iff every path is docs (markdown or under a docs/ dir). */
function pathsAreAllDocs(filePaths: string[]): boolean {
  if (filePaths.length === 0) return false;
  return filePaths.every((p) => /(^|\/)docs?(\/|$)|\.mdx?$/i.test(p));
}

/**
 * Derive a coarse `${workType}:${area}` task-class. Rules-first and
 * deterministic (no ML, no clock, no randomness) so the unit suite + ingestion
 * eval can pin it. File-path evidence is strongest; otherwise title/labels/
 * branch/query keywords decide the work-type and `areaHint`/query the area.
 */
export function classifyTaskContext(input: TaskClassInput): TaskClass {
  const filePaths = input.filePaths ?? [];

  // Work-type: path shape first (most reliable), then keyword haystack.
  let workType: WorkType | null = null;
  if (pathsAreMostlyTests(filePaths)) workType = 'test';
  else if (pathsAreAllDocs(filePaths)) workType = 'docs';

  if (!workType) {
    const haystack = [
      input.title ?? '',
      input.branch ?? '',
      input.query ?? '',
      ...(input.labels ?? []),
    ]
      .join(' ')
      .toLowerCase();
    for (const { type, re } of WORK_TYPE_KEYWORDS) {
      if (re.test(haystack)) {
        workType = type;
        break;
      }
    }
  }
  workType ??= 'chore';

  // Area: package/dir from paths, else explicit hint, else a read-side query
  // keyword, else general. Deliberately not inferred from `title` - a task name
  // ("refactor the service layer") routinely mentions a component in passing,
  // and write-side always has file paths anyway; the query fallback is for the
  // read-side trust lookup where paths don't exist yet.
  let area =
    areaFromPaths(filePaths) ??
    (input.areaHint ? input.areaHint.toLowerCase().trim() : null);
  if (!area && input.query) {
    const q = input.query.toLowerCase();
    if (/\b(frontend|react|css|ui|tailwind|component)\b/.test(q))
      area = 'frontend';
    else if (
      /\b(backend|api|server|prisma|express|controller|service)\b/.test(q)
    )
      area = 'backend';
    else if (/\b(mcp|agent)\b/.test(q)) area = 'mcp';
  }
  area =
    (area ?? 'general').replace(/[^a-z0-9-]/gi, '').toLowerCase() || 'general';

  return `${workType}:${area}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Honest outcome polarity + ledger accumulation (pure)
// ─────────────────────────────────────────────────────────────────────────────

/** Real outcome signals available when a run completes (not tag overlap). */
interface OutcomeSignals {
  /** The run's own terminal success flag. */
  runSuccess: boolean;
  /** PR lifecycle if known; `merged` is a strong win, `closed`-unmerged a loss. */
  prState?: 'open' | 'merged' | 'closed' | null;
  /** Parsed from `testResults` - true=all green, false=some red, null=unknown. */
  testsGreen?: boolean | null;
  /** The work was later reverted - a loss regardless of run success. */
  reverted?: boolean;
  /** A human caught/removed the injected rule (REVIEW_CATCH) - a loss. */
  reviewCatch?: boolean;
}

/**
 * Derive an honest win/loss/neutral polarity from REAL outcome signals,
 * replacing the circular `completionTags` Jaccard that `reinforceFromCompletion`
 * credits on. Conservative: a run only earns `win` on a positive proof (merged
 * PR or green tests); anything failed/reverted/closed/caught is a `loss`; a bare
 * success with no corroboration is `neutral` (we don't yet know it helped).
 */
export function deriveOutcomePolarity(s: OutcomeSignals): OutcomePolarity {
  if (s.reverted || s.reviewCatch) return 'loss';
  if (!s.runSuccess) return 'loss';
  if (s.prState === 'closed') return 'loss';
  if (s.prState === 'merged' || s.testsGreen === true) return 'win';
  return 'neutral';
}

/**
 * Parse a `testResults` string ("12 passed, 0 failed") into a green/red/unknown
 * tri-state. Returns null when there's no parseable failure count.
 */
export function testResultsAreGreen(
  testResults?: string | null
): boolean | null {
  if (!testResults) return null;
  const failed = /(\d+)\s*(?:failed|failing|failures?)/i.exec(testResults);
  if (failed) return Number(failed[1]) === 0;
  const passed = /(\d+)\s*(?:passed|passing)/i.exec(testResults);
  if (passed && Number(passed[1]) > 0) return true;
  return null;
}

/** A zeroed ledger (legacy/absent atoms are treated as this). */
export function emptyLedger(): OutcomeLedger {
  return { injected: 0, applied: 0, wins: 0, losses: 0 };
}

/**
 * Fold one decided (or neutral) outcome into an atom's ledger, returning
 * a new ledger (pure; the CAS mutator spreads it onto the atom). Always counts
 * the injection; a non-neutral polarity also bumps `applied`, the win/loss tally,
 * the `byClass[taskClass]` bucket, and `lastOutcomeAt`. The bucket map is kept
 * to `OUTCOME_LEDGER_MAX_CLASSES` by evicting the lowest-evidence other class.
 */
export function applyLedgerOutcome(
  prev: OutcomeLedger | undefined,
  polarity: OutcomePolarity,
  taskClass: string,
  nowIso: string
): OutcomeLedger {
  const base = prev ?? emptyLedger();
  const decided = polarity !== 'neutral';
  const next: OutcomeLedger = {
    injected: base.injected + 1,
    applied: base.applied + (decided ? 1 : 0),
    wins: base.wins + (polarity === 'win' ? 1 : 0),
    losses: base.losses + (polarity === 'loss' ? 1 : 0),
    lastOutcomeAt: decided ? nowIso : base.lastOutcomeAt,
  };

  if (decided && taskClass) {
    const byClass: Record<string, { wins: number; losses: number }> = {
      ...(base.byClass ?? {}),
    };
    const bucket = byClass[taskClass] ?? { wins: 0, losses: 0 };
    byClass[taskClass] = {
      wins: bucket.wins + (polarity === 'win' ? 1 : 0),
      losses: bucket.losses + (polarity === 'loss' ? 1 : 0),
    };
    const keys = Object.keys(byClass);
    if (keys.length > KG_LIMITS.OUTCOME_LEDGER_MAX_CLASSES) {
      const evict = keys
        .filter((k) => k !== taskClass)
        .sort((a, b) => {
          const ea = byClass[a].wins + byClass[a].losses;
          const eb = byClass[b].wins + byClass[b].losses;
          return ea !== eb ? ea - eb : a.localeCompare(b);
        })[0];
      if (evict) delete byClass[evict];
    }
    next.byClass = byClass;
  } else if (base.byClass) {
    next.byClass = base.byClass;
  }

  return next;
}

/**
 * Smoothed win-rate from a ledger, optionally conditioned on a task-class.
 * Returns null when there is no decided evidence at the requested granularity
 * (caller falls back to the confidence prior: the cold-start guard). Not
 * consumed by ranking through `ledgerTrustScore`; kept separate so the write
 * side can be unit-pinned.
 */
export function ledgerWinRate(
  ledger: OutcomeLedger | undefined,
  taskClass?: string
): number | null {
  if (!ledger) return null;
  let wins = ledger.wins;
  let losses = ledger.losses;
  if (taskClass) {
    const bucket = ledger.byClass?.[taskClass];
    if (!bucket) return null;
    wins = bucket.wins;
    losses = bucket.losses;
  }
  const n = wins + losses;
  if (n === 0) return null;
  return wins / n;
}

/**
 * The serving `trust` signal: a Beta-posterior lower bound of the atom's
 * win-rate, conditioned on the current task class, smoothed toward the atom's
 * `confidence` as the prior mean. With no decided evidence it returns `null`
 * so the caller falls back to the `confidence` prior (the cold-start
 * guarantee: an atom with an empty ledger ranks by confidence alone).
 *
 * Granularity: prefer the `taskClass` bucket (situational win-rate); fall back
 * to the atom's overall decided tally when that class has not been seen (a
 * weaker but real signal); else `null`.
 *
 * The prior is encoded as `Beta(S·prior, S·(1−prior))` pseudo-counts
 * (`S = OUTCOME_TRUST_PRIOR_STRENGTH`), so a high-evidence winner climbs above
 * its confidence prior and a high-evidence loser sinks below it, while a single
 * lucky/unlucky run barely moves off the prior. Returns a win-rate proxy in
 * `[0, 1]` (not the final multiplier - the long-atom paths still wrap it in
 * `confidenceFactor`; short atoms fold it linearly).
 */
export function ledgerTrustScore(
  ledger: OutcomeLedger | undefined,
  taskClass: string | undefined,
  confidencePrior: number
): number | null {
  if (!ledger) return null;

  // Prefer situational (task-class) evidence; fall back to the overall tally.
  let wins = ledger.wins;
  let losses = ledger.losses;
  const bucket = taskClass ? ledger.byClass?.[taskClass] : undefined;
  if (bucket) {
    wins = bucket.wins;
    losses = bucket.losses;
  }
  if (wins + losses === 0) return null;

  const strength = KG_LIMITS.OUTCOME_TRUST_PRIOR_STRENGTH;
  const z = KG_LIMITS.OUTCOME_TRUST_Z;
  const alpha = wins + strength * confidencePrior;
  const beta = losses + strength * (1 - confidencePrior);
  const total = alpha + beta;
  const mean = alpha / total;
  const variance = (alpha * beta) / (total * total * (total + 1));
  const lowerBound = mean - z * Math.sqrt(variance);
  return Math.min(1, Math.max(0, lowerBound));
}

/** Box–Muller standard normal from two uniforms in (0, 1). Pure in `rng`. */
function standardNormal(rng: () => number): number {
  const u1 = Math.max(rng(), Number.EPSILON); // avoid log(0)
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Sample a standard `Gamma(shape, scale=1)` variate using the injected
 * uniform `rng` (Marsaglia-Tsang). Exact, fast (acceptance > 0.95), and
 * depends only on `rng`, so the draw is fully reproducible under a seeded
 * generator.
 * The `shape < 1` case is boosted: `Gamma(α) = Gamma(α+1) · U^(1/α)`.
 */
function sampleGamma(shape: number, rng: () => number): number {
  if (shape < 1) {
    const u = Math.max(rng(), Number.EPSILON);
    return sampleGamma(shape + 1, rng) * Math.pow(u, 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  // Bounded loop: a pure safety belt against a pathological RNG. Acceptance is
  // high, so this effectively always returns inside a couple of iterations.
  for (let i = 0; i < 1000; i++) {
    let x = 0;
    let v = 0;
    do {
      x = standardNormal(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
  return d; // unreachable in practice → fall back to the distribution mode-ish
}

/**
 * Sample a `Beta(alpha, beta)` variate as `Gamma(α)/(Gamma(α)+Gamma(β))`,
 * both gammas drawn from the same injected `rng`. Returns a value in `[0, 1]`.
 */
export function sampleBeta(
  alpha: number,
  beta: number,
  rng: () => number
): number {
  const x = sampleGamma(alpha, rng);
  const y = sampleGamma(beta, rng);
  const sum = x + y;
  if (sum <= 0) return alpha / (alpha + beta); // degenerate guard
  return Math.min(1, Math.max(0, x / sum));
}

/**
 * Thompson-sampling exploration: the stochastic counterpart of
 * `ledgerTrustScore`. Instead of taking the Beta posterior's lower bound (the
 * deterministic pessimism of `ledgerTrustScore`), it draws `trust` from that
 * same posterior `Beta(wins + S·prior, losses + S·(1-prior))`. The posterior's
 * own variance does the exploration work:
 *
 *  - a high-evidence atom has a tight posterior, so draws cluster near its
 *    earned win-rate (exploitation, close to `ledgerTrustScore`);
 *  - a low-evidence atom has a wide posterior, so draws occasionally land high
 *    and an under-tried but relevant atom periodically wins an injection slot
 *    and gets measured (exploration). This guards against a filter bubble: a
 *    low-seeded atom can still earn a track record.
 *
 * Same cold-start contract as `ledgerTrustScore`: with no decided evidence it
 * returns `null` and the caller falls back to the `confidence` prior, so an
 * empty-ledger atom is never sampled. Unlike `ledgerTrustScore` this does not
 * use `OUTCOME_TRUST_Z`; the draw's variance replaces the lower-bound
 * pessimism.
 */
export function ledgerThompsonSample(
  ledger: OutcomeLedger | undefined,
  taskClass: string | undefined,
  confidencePrior: number,
  rng: () => number
): number | null {
  if (!ledger) return null;

  // Prefer situational (task-class) evidence; fall back to the overall tally.
  let wins = ledger.wins;
  let losses = ledger.losses;
  const bucket = taskClass ? ledger.byClass?.[taskClass] : undefined;
  if (bucket) {
    wins = bucket.wins;
    losses = bucket.losses;
  }
  if (wins + losses === 0) return null;

  const strength = KG_LIMITS.OUTCOME_TRUST_PRIOR_STRENGTH;
  const alpha = wins + strength * confidencePrior;
  const beta = losses + strength * (1 - confidencePrior);
  return sampleBeta(alpha, beta, rng);
}

/**
 * Per-space manifest. Lives at
 * `{workspaceId}/memory/kg/projects/{spaceId}/_manifest.json`.
 */
export interface KnowledgeManifest {
  schemaVersion: typeof KG_SCHEMA_VERSION;
  spaceId: string;
  /** ISO - updated on every manifest write. */
  updatedAt: string;
  atoms: ManifestEntry[];
}

/**
 * Workspace-level manifest for conventions, `Fact` atoms, and memory-chunks.
 * Lives at `{workspaceId}/memory/kg/_workspace/_manifest.json`.
 */
export interface WorkspaceKnowledgeManifest {
  schemaVersion: typeof KG_SCHEMA_VERSION;
  workspaceId: string;
  updatedAt: string;
  atoms: WorkspaceManifestEntry[];
}

/**
 * DTO returned by `getWorkspaceManifestSnapshot` (store-backed) and its
 * Postgres-backed sibling `getWorkspaceManifestSnapshotFromDb`.
 * Named so both read paths provably return the
 * same shape: a compiler error catches drift between them. The `/context/graph` controller re-wraps this into the
 * `{schemaVersion, workspaceId, updatedAt, atoms, spaceCount}` manifest shape.
 */
export interface WorkspaceManifestSnapshot {
  workspaceId: string;
  /** ISO - most-recent write across the workspace + space manifests. */
  updatedAt: string;
  atoms: ManifestEntry[];
  spaceCount: number;
}

/**
 * object-store key builders. Kept in the types module so every consumer derives
 * paths from the same source of truth (drift here = orphaned atoms).
 */
export const KG_STORE_PATHS = {
  /** `{ws}/memory/kg/projects/{spaceId}/_manifest.json` */
  manifest(workspaceId: string, spaceId: string): string {
    return `${workspaceId}/memory/kg/projects/${spaceId}/_manifest.json`;
  },
  /** `{ws}/memory/kg/projects/{spaceId}/atoms/{atomId}.md` */
  atom(workspaceId: string, spaceId: string, atomId: string): string {
    return `${workspaceId}/memory/kg/projects/${spaceId}/atoms/${atomId}.md`;
  },
  /** Prefix covering a single space's entire KG subtree. */
  spacePrefix(workspaceId: string, spaceId: string): string {
    return `${workspaceId}/memory/kg/projects/${spaceId}/`;
  },
  /** Prefix covering every space's KG subtree in a workspace. */
  workspacePrefix(workspaceId: string): string {
    return `${workspaceId}/memory/kg/projects/`;
  },
  /** `{ws}/memory/kg/_workspace/_manifest.json` */
  workspaceManifest(workspaceId: string): string {
    return `${workspaceId}/memory/kg/_workspace/_manifest.json`;
  },
  /** `{ws}/memory/kg/_workspace/atoms/{atomId}.md` */
  workspaceAtom(workspaceId: string, atomId: string): string {
    return `${workspaceId}/memory/kg/_workspace/atoms/${atomId}.md`;
  },
  /** `{ws}/memory/kg/hot/{cacheKey}.md` */
  hotCache(workspaceId: string, cacheKey: string): string {
    return `${workspaceId}/memory/kg/hot/${cacheKey}.md`;
  },
} as const;

export const HOT_CACHE_MAX_CHARS = 800;

// ─────────────────────────────────────────────────────────────────────────────
// v1.1: External edge target ID builders
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build external edge target IDs for PR and Figma links.
 * These are terminal edges - graph traversal stops at them.
 */
export const EXTERNAL_EDGE_TARGETS = {
  /**
   * Build a PR edge target ID.
   * @example `pr:acme/harbor#123`
   */
  pr(prUrl: string): string | null {
    // Extract owner/repo#number from GitHub PR URL
    const match = prUrl.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
    if (!match) return null;
    const [, owner, repo, number] = match;
    return `pr:${owner}/${repo}#${number}`;
  },

  /**
   * Build a merge-request edge target ID from a GitLab MR URL.
   * @example `pr:group/project!42`
   *
   * Returns the same `pr:` namespace as {@link EXTERNAL_EDGE_TARGETS.pr} so a
   * source-control atom links to its MR with the same edge type a GitHub PR
   * link builds - only the ref grammar (`!iid`, possibly nested subgroups) differs.
   */
  mr(mrUrl: string): string | null {
    const match = mrUrl.match(/gitlab\.com\/(.+?)\/-\/merge_requests\/(\d+)/);
    if (!match) return null;
    const [, projectPath, iid] = match;
    return `pr:${projectPath}!${iid}`;
  },

  /**
   * Build a Figma edge target ID.
   * @example `figma:abc123:0:1`
   */
  figma(fileKey: string, nodeId: string): string {
    return `figma:${fileKey}:${nodeId}`;
  },

  /**
   * Check if a target ID is external (not an atom ID).
   */
  isExternal(targetId: string): boolean {
    return targetId.startsWith('pr:') || targetId.startsWith('figma:');
  },
} as const;
