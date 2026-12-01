// Shapes the knowledge graph service returns and the errors it throws.

import { STORED_FACT_ATOM_TYPE } from '@/lib/kg/stored-values';
import { type TurnGateReason } from '@/lib/kg/turn-gate';
import {
  type EdgeType,
  type ManifestEntry,
  type DisputedRule,
} from '@/lib/types/knowledge-graph';

import { type AtomReach } from '../scope-tags';

/** Thrown by `mutateManifest` when CAS retries are exhausted. */
export class KGManifestRetryExhausted extends Error {
  readonly code = 'KG_MANIFEST_RETRY_EXHAUSTED';
  constructor(
    public readonly spaceId: string,
    public readonly writerType: string
  ) {
    super(
      `Knowledge-graph manifest CAS retries exhausted for space "${spaceId}" (writer=${writerType})`
    );
    this.name = 'KGManifestRetryExhausted';
  }
}

/**
 * What the semantic arm reports back. `cosines` is the floored map every caller
 * already used; the other two exist so the turn gate can tell "the corpus has
 * nothing close to this turn" apart from "we could not embed the query", which
 * are the same empty map and opposite instructions.
 */
export interface SemanticArmResult {
  /** atomId → cosine, for atoms at or above the read floor. */
  readonly cosines: Map<string, number>;
  /** Best cosine seen, floor ignored. 0 when nothing was scored. */
  readonly maxCosine: number;
  /** At least one atom was actually compared - i.e. the query embedded. */
  readonly scored: boolean;
  /**
   * Wall time of the query-embed call: a round trip to the embedding provider, or
   * about 0 on a `queryEmbedCache` hit. Kept apart from `cosineMs` because the two
   * have different fixes: the cosine loop is a few milliseconds of CPU, so a bigger
   * task only helps `cosineMs`.
   */
  readonly embedMs: number;
  /** Wall time of the cosine loop itself: pure in-process CPU. */
  readonly cosineMs: number;
}

export interface KnowledgeContextResult {
  /** Rendered `<knowledge_graph>…</knowledge_graph>` block, or '' if empty. */
  block: string;
  chars: number;
  /** IDs of atoms selected - feeds `recordSuccessfulInjection` from caller. */
  atomIds: string[];
  /**
   * The `[#n]` each selected atom was rendered with, parallel to `atomIds`. Present
   * only when the caller supplied an `assignOrdinals` callback; `0` means that atom
   * rendered unnumbered. The caller must persist this alongside `atomIds` (via
   * `appendSessionRetrieval`) or the numbers the agent read resolve to nothing.
   */
  ordinals?: number[];
  /**
   * The selected atoms that entered through a path anchor on `anchorPath`, a subset
   * of `atomIds`. Absent when no anchor matched. The pull hook injects such a block
   * without its own token-overlap filter: the anchor is the relevance test.
   */
  anchoredAtomIds?: string[];
  /**
   * An empty file Read whose text search did find facts. The
   * graph knows this area and nothing in it is tied to the file, so the hook
   * must not read the empty answer as a graph with nothing to say (the
   * `X-Harbor-Nearby` header). Only on an empty result.
   */
  fileNearby?: boolean;
  /**
   * The terms retrieval ranked this bundle on: the server's own tokens
   * (`defaultTokenize` of `sanitizeQueryHint`), i.e. the BM25 query itself. The
   * caller persists them next to `atomIds` so an empty or badly ranked bundle can be
   * re-run offline and classified (honest, ranked-out, below-floor, scoped-out).
   * Present on every path that had a query, including those that returned nothing.
   */
  queryTokens?: string[];
  // Budget-trim telemetry for the "what was trimmed and why" half of the
  // chat-header receipt. Optional: the legacy fallback path leaves these undefined.
  /** In-scope atoms eligible for this query, before the budget/cap selection. */
  candidateCount?: number;
  /** True when selection stopped because the next pick wouldn't fit charBudget
   *  (vs. exhausting candidates or hitting type/total caps). */
  budgetExhausted?: boolean;
  // Re-injection attribution. Display metadata for the
  // top selected atoms (title + kind only) so a chat-header banner
  // can name the actual rules that shaped the chat instead of just a count.
  // Optional - empty paths leave it undefined.
  /** Top selected atoms, display-only. */
  atoms?: InjectedAtomMeta[];
  /**
   * The score each atom won its slot with, parallel to `atomIds`. `-1` marks an
   * always-on atom: force-included, never ranked, so it must not be pooled with
   * scored ones. Diagnostic only, nothing on the serve path reads it. A
   * complementary atom legitimately scores far below its bundle's top hit (that is
   * what `KG_TYPE_BUDGETS` admits), so do not build a selection bar on it.
   */
  selectionScores?: number[];
  /**
   * Why the ranked half was declined, when it was declined on purpose. Set on the
   * decline path only, independently of whether atoms went out: a gated turn still
   * delivers its always-on block, so `atomIds` can be non-empty on a row that was
   * refused ranked recall. `undefined` means not declined, never declined for an
   * unknown reason.
   */
  suppressedReason?: TurnGateReason | 'low-signal';
  /**
   * What the cross-encoder did, or would have done, to this bundle's order.
   * `topBefore` / `topAfter` let a reader join both picks against the atoms each
   * session cited, to measure whether the reranker changes the pick. `undefined`
   * means the stage did not run (mode `off`, no query, fewer than two candidates),
   * never "ran and changed nothing".
   */
  rerankShadow?: RerankShadowObservation;
  /**
   * The open disputes this pass read, keyed by atom id,
   * so a widened pass in the same request (`searchWiderRecall`) marks its rows
   * from the same map instead of reading it again. Absent when the pass
   * returned before its read (the turn gate), and the widening then reads.
   */
  openDisputes?: Map<string, DisputedRule>;
}

/**
 * The reorder verdict from the rerank stage, in the shape the retrieval log
 * stores. It carries no tokens or latency: the rerank call already runs under
 * `meter: { feature: 'kg_rerank' }`, so cost lands in `token_usage` through the
 * existing hook.
 */
export interface RerankShadowObservation {
  /**
   * `miss` = the call was made and came back unusable, so the order stands.
   * `paused` = the spend gate refused the call (daily cap, Free budget), so
   * the order stands AND is served, never withheld.
   * Kept apart from `miss` so a workspace over budget does not read as a flaky
   * reader, and a flaky reader does not read as people over budget.
   */
  readonly mode: 'shadow' | 'live' | 'miss' | 'paused';
  /** Incumbent top candidate before reranking. Absent on a `miss`. */
  readonly topBefore?: string;
  /** Top candidate the cross-encoder would place first. Absent on a `miss`. */
  readonly topAfter?: string;
  /** How many of the reranked head changed position. */
  readonly displaced?: number;
  /**
   * With `KG_RERANK_ABSTAIN_BELOW` set: how many candidates fell under the bar
   * or past the judged head. `live` dropped them, `shadow` only counted them.
   * Absent when no bar is set, so a reorder-only row never reads as "dropped 0".
   */
  readonly abstained?: number;
  /**
   * `shadow` with a bar: the SERVED atoms `live` would have kept out. Joined
   * with the session's citations, it says whether the reader would have
   * dropped junk or the facts that changed the work.
   */
  readonly dropped?: readonly string[];
}

/**
 * Normalized atom kind for the injection receipt. Maps the
 * heterogeneous manifest atom `type`s onto a single user-facing vocabulary;
 * conventions further split on their `kind` (Convention / Pattern / Gotcha /
 * Preference) since that's the distinction the receipt names.
 */
export type InjectedAtomKind =
  | 'CONVENTION'
  | 'PATTERN'
  | 'GOTCHA'
  | 'PREFERENCE'
  | 'FACT'
  | 'RUN_OUTCOME'
  | 'TASK'
  | 'OTHER';

export interface InjectedAtomMeta {
  /** Short human label - the atom's gist, flattened, no markdown, ≤80 chars. */
  title: string;
  kind: InjectedAtomKind;
  /** Stable atom id - used as a React key and a future /context deep-link. */
  id: string;
  /**
   * The atom's full body text (≤`MAX_BODY_CHARS`). Forwarded so a chat
   * client can let users actually *read* the injected rule, not just its title.
   * Preserves the stored body verbatim (no flattening) so multi-line rules
   * stay legible in the expandable receipt.
   */
  body: string;
  /** 0–1 ranking confidence - how trusted this atom is by the workspace's KG. */
  confidence: number;
  /**
   * Where this atom came from, in one short
   * phrase: `via GitHub · acme/api#312`, `via Slack`. Absent for anything not
   * connector-sourced, which is most of the corpus.
   *
   * A shortening of the citation the block already prints, never a second
   * source of truth. `renderCitation` stays the full, clickable rendering for
   * the model; this is the same provenance sized for one terminal line, and it
   * drops the URL on purpose: a receipt is read, not clicked.
   */
  source?: string;
}

/**
 * What one repo's next session is eligible to receive. Produced by
 * `KnowledgeGraphService.previewRepoContext`, which runs the recall path's own
 * steps rather than re-deriving them.
 */
export interface RepoContextPreview {
  /**
   * The rungs, nested: ① ⊆ ② ⊆ ③, so each figure below is one rung's own
   * contribution and they sum to `total`.
   */
  reach: {
    /** ① no space tie - what reaches every repo in the workspace. */
    workspaceOnly: number;
    /** ② what the resolved Space ADDS on top of ①. */
    space: number;
    /**
     * ③ scoped to this repo alone. Always 0, by design.
     *
     * Reach is a set of Spaces, and the finest grain the tag vocabulary has
     * is `scope:project:` (`./scope-tags.ts`: there is no `scope:repo:` arm). A
     * repo rung would be a new scope level, which the design deliberately did
     * not take, so the rung is structural, not pending.
     */
    thisRepo: number;
    /** What a session in THIS repo may draw from. */
    total: number;
  };
  /** What injects on every session regardless of what the prompt says. */
  alwaysOn: {
    /** As the renderer emits it, minus the per-session `[#n]` handles. */
    block: string;
    chars: number;
    atoms: InjectedAtomMeta[];
    /** In scope and pinned - the set the caps cut down. */
    pinnedInScope: number;
    /** …of which injected. `pinnedInScope > injected` means rules were dropped. */
    injected: number;
    capRules: number;
    capChars: number;
  };
  /** The eligible set by atom type - what the bundle is made of. */
  byType: Record<string, number>;
  /** The pool before scoping: the denominator behind every rung. */
  workspaceAtoms: number;
  /** Atoms this principal may not see. A partial page must say so. */
  redactedAtoms: number;
  /**
   * The candidates the caller asked about, hydrated and
   * intersected with the set that is in scope right now.
   *
   * Empty unless `uncitedCandidateIds` was passed. See
   * {@link RepoUncitedAtom} for why the intersection is the point.
   */
  uncited: RepoUncitedAtom[];
}

/**
 * One row of *served here, never cited here*, with everything the verb beside
 * it needs to be honest.
 *
 * `reach` is read from the tags, not from `Convention.spaceIds`. The
 * tags are what `filterWorkspaceAtomsByScope` honours, so they are what decides
 * whether this atom is actually being served anywhere; the column is what a
 * writer stores. Tag order can decide reach and a validator can delete a target,
 * so the screen classifies from the serving half and its caller compares the two
 * rather than trusting either alone.
 */
export interface RepoUncitedAtom {
  id: string;
  title: string;
  kind: string;
  type: ManifestEntry['type'];
  /**
   * The row a re-scope writes to, or `null` for an atom kind with no editable
   * source (a memory chunk belongs to a document, not to a rule). A `null` here
   * is why a row can be listed and still carry no verb.
   */
  entity: {
    kind: 'convention' | typeof STORED_FACT_ATOM_TYPE;
    id: string;
  } | null;
  reach: AtomReach;
}

/**
 * Cap on how many selected atoms the receipt names. Sized so the readable
 * per-rule list matches the "Loaded N rules" count in practice: the injection
 * block itself is char-budget bounded (`INJECTION_CHAR_BUDGET` ~2k), so the
 * selected set is small - this cap is a payload backstop, not a display trim.
 */
export const INJECTED_ATOM_META_LIMIT = 24;

/** Trailing window for the org-brain "added this week" figure. */
export const BRAIN_STATS_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** How many top conventions the org-brain dashboard names. */
export const BRAIN_STATS_TOP_RULES_LIMIT = 5;
/**
 * Security: how long one read of a workspace's manifests serves brain stats. Any
 * person may call the route, and each uncached call reads the workspace manifest
 * plus every Space manifest, so a loop of calls would load the whole workspace
 * over and over. The dashboard's figures move by the day; a minute of lag is not
 * visible on it.
 */
export const BRAIN_STATS_SHARE_MS = 60 * 1000;

/** Brain-map presentation limits (god-nodes / clusters / surprises). */
export const BRAIN_MAP_HUB_LIMIT = 8;
export const BRAIN_MAP_CLUSTER_LIMIT = 8;
export const BRAIN_MAP_SURPRISE_LIMIT = 6;
export const BRAIN_MAP_MEMBERS_PER_CLUSTER = 3;
/** An atom counts as "reinforced" once it's been touched after creation. */
export const BRAIN_MAP_REINFORCE_EPSILON_MS = 1000;

/**
 * Both halves of the scope rule (the tag writers and
 * `filterWorkspaceAtomsByScope`) live in `./scope-tags`, including the
 * fail-closed `NO_ORIGINATOR_PREFERENCE_SCOPE_TAG` sentinel. See that file for
 * why the write and read halves are neighbours.
 */

/** One "top rule" row in the org-brain dashboard. */
export interface BrainTopRule {
  /** Flattened atom gist, ≤80 chars (same shaping as injection receipts). */
  title: string;
  kind: InjectedAtomKind;
  /** 0–1 confidence, rounded to 2dp for display. */
  confidence: number;
}

/**
 * V1.6 org-brain dashboard payload - the legibility numbers that let a user
 * watch their shared brain grow. `served` (total injections) is merged
 * in at the controller since it lives in Postgres (`mcpConnection`), not the KG
 * manifests; this DTO carries only the manifest-derived figures.
 */
export interface WorkspaceBrainStats {
  /** Total real (non-reverted, non-seed) atoms across all manifests. */
  totalAtoms: number;
  /** Of those, how many were created within the trailing window. */
  addedThisWeek: number;
  topRules: BrainTopRule[];
}

/**
 * What brain stats keep of one real atom, so a shared read holds tags
 * and a title rather than whole manifests with their vectors. Pre-reach: each
 * call filters for its own caller.
 */
export interface BrainStatsAtom {
  /** The Space manifest it was read from; `null` for the workspace manifest. */
  readonly manifestSpaceId: string | null;
  readonly tags: readonly string[];
  readonly created: string;
  /** Conventions only: a top-rules row, with the raw confidence it sorts on. */
  readonly rule: {
    readonly title: string;
    readonly kind: InjectedAtomKind;
    readonly confidence: number;
    readonly lastAccessedAt: string;
  } | null;
}

/** One shared brain-stats read; `settledAt` is null while in flight. */
export interface BrainStatsRead {
  readonly atoms: Promise<BrainStatsAtom[] | null>;
  readonly startedAt: number;
  settledAt: number | null;
}

/** A load-bearing hub - an atom the most other atoms connect to. */
export interface BrainMapHub {
  id: string;
  title: string;
  kind: InjectedAtomKind;
  /** Meaningful (traversable) neighbor count. */
  degree: number;
}

export interface BrainMapClusterMember {
  id: string;
  title: string;
  kind: InjectedAtomKind;
}

/** A Louvain community - a cluster of densely-linked atoms. */
export interface BrainMapCluster {
  /** Opaque community index (stable within one response). */
  id: number;
  /** The highest-degree atom's title - an LLM-free cluster label. */
  label: string;
  size: number;
  topAtoms: BrainMapClusterMember[];
}

/** A non-obvious cross-cluster link - the "insight" surface. */
export interface BrainMapSurprise {
  aId: string;
  aTitle: string;
  bId: string;
  bTitle: string;
  edgeType: EdgeType;
  /** Traversal-weighted strength, 0–1, rounded to 2dp. */
  weight: number;
}

/**
 * Org-brain map: the read-only whole-brain report (god-nodes, communities,
 * cross-cluster surprises, suggested questions). Built over the same meaningful
 * edges retrieval walks, so it reflects the graph the moat actually uses.
 * `null` for a cold/empty workspace so the dashboard shows an empty state.
 */
export interface WorkspaceBrainMap {
  totalAtoms: number;
  /** Distinct meaningful (traversable) undirected edges. */
  totalEdges: number;
  /** Communities with size ≥ 2. */
  clusterCount: number;
  /** Fraction of atoms touched after creation, 0–1, rounded to 2dp. */
  reinforcedPct: number;
  hubs: BrainMapHub[];
  clusters: BrainMapCluster[];
  surprises: BrainMapSurprise[];
  /** Deterministic "the brain suggests you ask…" prompts from top surprises. */
  questions: string[];
  /**
   * Per-atom overlay for the /context/graph view - Louvain community index and
   * meaningful degree, keyed by atom id (connected atoms only; isolated atoms
   * are omitted). Community indices match `clusters[].id`, so the graph's node
   * colors line up with the cluster report.
   */
  nodeCommunity: Record<string, number>;
  nodeDegree: Record<string, number>;
}

// Proof the capture→approve→recall loop closes. Of the approved captures
// (live knowledge atoms) in the window, how many were injected after they went
// live. `rate` is null until there is at least one approved atom to judge.
export interface RecallAfterApproveStats {
  approvedAtoms: number;
  recalledAtoms: number;
  rate: number | null;
}

/**
 * What one pass of {@link KnowledgeGraphService.healScopeTagDrift} found and did.
 *
 * `scanned` counts atoms that HAVE an ACTIVE row to be compared against, so
 * `scanned + unmatched` is the manifest: a heal reported over a denominator of
 * the atoms it could actually judge (the denominator has to survive the
 * numerator going to zero).
 */
export interface ScopeTagHealSummary {
  scanned: number;
  healed: number;
  /** Personal atoms whose row names a different author - refused, never healed. */
  skippedUserMove: number;
  /** No ACTIVE row: an orphan atom (a mirror leak) or an archived row. */
  unmatched: number;
  /** `workspace→space`, `space→workspace`, …: direction is what matters.
   *  Narrowing repairs over-service, widening would give an atom reach it should not have. */
  byDirection: Record<string, number>;
  healedAtomIds: string[];
}

/**
 * What one pass of {@link KnowledgeGraphService.healManifestMembershipDrift}
 * found and did: the MEMBERSHIP invariant, sibling of the CONTENT one above.
 *
 * The two directions are never summed, and this shape is why. The gauge
 * for this drift (`emitEntityAtomDriftGauges`) emits `activeRows − liveAtoms`,
 * and a workspace has read −3 while carrying 8 rules with no atom and
 * 11 atoms with no rule: the directions cancel, and a workspace where they
 * cancel exactly reads a clean zero, so every field below is per-direction, and
 * a caller that adds `revoked` to `revived` has re-created the bug.
 */
export interface MirrorMembershipHealSummary {
  /** Live manifest entries of a mirrored type - the revoke arm's denominator. */
  scannedAtoms: number;
  /** ACTIVE rows of a mirrored type - the revive arm's denominator. It has to be
   *  its own number: the two arms judge different populations, and a
   *  denominator must survive its numerator going to zero. */
  scannedRows: number;
  /** Live atoms that have no ACTIVE row - spliced out of the manifest. */
  revoked: number;
  /**
   * The causes, kept apart because they accuse different code. `noRow` is an
   * out-of-band delete (no writer was called). `archivedRow` is a rule the user
   * archived that kept being served (the archive path's revoke did not land).
   * `retiredType` accuses nobody: the atom's type is in `RETIRED_ATOM_TYPES`, so it
   * goes whatever its row says.
   */
  revokedByCause: { noRow: number; archivedRow: number; retiredType: number };
  /** ACTIVE rows with no atom at all - re-projected through the normal writer. */
  revived: number;
  /**
   * ACTIVE rows whose atom exists but is `reverted`: something took it out of
   * recall on purpose. Never overridden here - `capArchived` is the atom-cap
   * fence evicting LRU over the cap (reviving it would defeat the
   * cap), and `other` is a revert/retention decision this pass cannot read the
   * reason for. Absence of a row is decidable; *why* a row was reverted is not.
   */
  skippedReverted: { capArchived: number; other: number };
  /** Rows the revive writer threw on - surfaced, never folded into `revived`. */
  reviveFailures: number;
  byType: Record<string, { revoked: number; revived: number }>;
  revokedAtomIds: string[];
  revivedAtomIds: string[];
}
