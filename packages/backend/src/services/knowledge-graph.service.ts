/**
 * Knowledge Graph service: the rules and memories agents recall.
 *
 * The class holds the caches and the object store, and the small helpers that
 * tag, serialize and render one atom. Its other methods live in
 * `./knowledge-graph/`, one module per job (writes, recall, search, stores,
 * upkeep), and are installed on the prototype below, so callers and tests see
 * one class. Module-level helpers and types are re-exported from here.
 */

import { type PrismaClient } from '@prisma/client';

import { CITATION_ORDINAL_UNNUMBERED } from '@/lib/constants/context-budget';
import { provenanceValidTime } from '@/lib/kg/valid-time';
import {
  KG_LIMITS,
  KG_STORE_PATHS,
  EXTERNAL_EDGE_TARGETS,
  type AtomProvenance,
  type Edge,
  type ManifestEntry,
} from '@/lib/types/knowledge-graph';
import { installMethods } from '@/lib/utils/install-methods';
import { redactSecretsInString } from '@/lib/utils/secret-patterns';

import { BaseService } from './base.service';
import * as atomWrites from './knowledge-graph/atom-writes';
import * as brainStats from './knowledge-graph/brain-stats';
import * as embeddings from './knowledge-graph/embeddings';
import * as heal from './knowledge-graph/heal';
import * as labels from './knowledge-graph/labels';
import * as maintenance from './knowledge-graph/maintenance';
import * as manifestStore from './knowledge-graph/manifest-store';
import * as pgStore from './knowledge-graph/pg-store';
import * as recall from './knowledge-graph/recall';
import * as recallSupport from './knowledge-graph/recall-support';
import * as reinforcement from './knowledge-graph/reinforcement';
import {
  KG_ATOM_TYPE_PREFIX,
  renderTagChip,
  scrubForKgBlock,
  renderDisputedSuffix,
  factAsOf,
  renderAsOfSuffix,
  renderReplacedSuffix,
  KG_AGENT_UNREVIEWED_SUFFIX,
  isAgentUnreviewed,
  safeCitationUrl,
} from './knowledge-graph/render';
import * as search from './knowledge-graph/search';
import * as snapshots from './knowledge-graph/snapshots';
import {
  FRONTMATTER_RE,
  type CachedIndex,
  type CachedMergedIndex,
  type RecallSnapshot,
} from './knowledge-graph/storage';
import {
  PorterStemmer,
  STOP_WORDS,
  ISSUE_VERB_STOP,
  FILE_PATH_NOISE,
  jaccard,
  round2,
  dedupeByTriple,
  isFileTag,
  hasCooccurringTags,
} from './knowledge-graph/text';
import type { BrainStatsRead } from './knowledge-graph/types';
import { createObjectStorage } from './storage/create-object-storage';
import type { ObjectStorage } from './storage/object-storage';

export { KGManifestRetryExhausted } from './knowledge-graph/types';
export type {
  KnowledgeContextResult,
  RerankShadowObservation,
  InjectedAtomKind,
  InjectedAtomMeta,
  RepoContextPreview,
  RepoUncitedAtom,
  BrainTopRule,
  WorkspaceBrainStats,
  BrainMapHub,
  BrainMapClusterMember,
  BrainMapCluster,
  BrainMapSurprise,
  WorkspaceBrainMap,
  RecallAfterApproveStats,
  ScopeTagHealSummary,
  MirrorMembershipHealSummary,
} from './knowledge-graph/types';
export {
  buildUncitedAtoms,
  buildInjectedAtomMeta,
  EMPTY_SEARCH_OUTCOME,
  describeSearchOutcome,
  mergeSearchOutcomes,
} from './knowledge-graph/results';
export type {
  KnowledgeSearchResult,
  KnowledgeSearchOutcome,
} from './knowledge-graph/results';
export {
  DEFAULT_BM25_CONFIG,
  MIN_SEARCH_SCORE,
  MIN_INJECTION_COVERAGE,
  MIN_INJECTION_MATCHED_TERMS,
  SINGLE_TERM_RESIDUE_MAX_DF,
  KG_EXPAND_SEED_COUNT,
  KG_EXPAND_DECAY,
  KG_EXPAND_HUB_MIN,
  getExpandMaxPerSeed,
  getExpandMinSeedRelevance,
  isSemanticRetrievalEnabled,
  getRerankMode,
  rerankModeForHookRecall,
  getRerankAbstainBelow,
  getRerankGovernanceBand,
  getCosineFloor,
  getDistinctiveMaxDf,
  isRankFusionEnabled,
  getFusionCosineMin,
  getCosineReadFloor,
  getFusionListSize,
  getFusionSemanticWeight,
  getMinDistinctiveMatches,
  getDistinctiveMaxDfRatio,
  getTopicTermMinDf,
  getDistinctiveSoloCoverage,
  getMidSessionMinAnswerableCoverage,
  RETRIEVAL_TOUCH,
  RETRIEVAL_TOUCH_WINDOW_MS,
  STALENESS_EXPIRY_WEEKS,
  STALENESS_EXPIRY_RAMP_WEEKS,
  MIN_EMERGENCE_SCORE,
} from './knowledge-graph/config';
export type {
  BM25RetrievalConfig,
  RerankMode,
  HookRecallKind,
} from './knowledge-graph/config';
export {
  KG_DR_PROJECTION_TAGS,
  isGovernanceOnlyWriter,
  isPgSourceOfTruthEnabled,
  recordKgReadFallback,
  stripEmbeddingsIfAsked,
} from './knowledge-graph/storage';
export type { ManifestAdmit } from './knowledge-graph/storage';
export {
  sanitizeQueryHint,
  stripTrailingDigits,
  queryTermCoverage,
  computeQueryTermIdf,
  idfWeightedCoverage,
  stalenessFactor,
  SUPPRESSED_READ_TOP,
  SUPPRESSED_KEEP_AT,
  searchableTagsText,
  defaultTokenize,
  classifyQueryText,
} from './knowledge-graph/text';
export type { RelevanceMode } from './knowledge-graph/text';
export {
  KG_WIDER_RECALL_TITLE,
  visibleTags,
  KG_TRUST_LEAD,
  KG_RECALL_INVITATION,
  KG_TRUST_LEAD_LOCAL,
  KG_RECALL_INVITATION_LOCAL,
  kgTrustLead,
  kgRecallInvitation,
  scrubForKgBlock,
  scrubForKgPage,
  REPLACED_RULE_WINDOW_MS,
  REPLACED_RULE_MAX_CHARS,
  shortReplacedBody,
  DISPUTED_RULE_MAX_CHARS,
  renderDisputedSuffix,
  factAsOf,
  ACTION_GUARD_SWEEP_LIMIT,
  MAX_ACTION_GUARD_RULES,
  HELP_KIND_SWEEP_LIMIT,
  RULE_CARD_SWEEP_LIMIT,
  renderAsOfSuffix,
  renderReplacedSuffix,
  titledBody,
  KG_AGENT_UNREVIEWED_SUFFIX,
  isAgentUnreviewed,
  appendWiderRecall,
  safeCitationUrl,
} from './knowledge-graph/render';
export type { ActionGuardRule, WiderRecallRow } from './knowledge-graph/render';

export class KnowledgeGraphService extends BaseService {
  declare prisma: PrismaClient;
  readonly s3: ObjectStorage;
  readonly indexCache = new Map<string, CachedIndex>();
  readonly mergedIndexCache = new Map<string, CachedMergedIndex>();
  /**
   * The atoms a recall reads, kept per scope for
   * `RECALL_SNAPSHOT_TTL_MS`. Without it every served bundle would re-read the whole
   * scope from PG, because the retrieval touch bumps `updatedAt`. Read
   * paths only: a mutation still loads the truth inside its transaction.
   * Marked stale by `invalidateIndex`, which every content write already calls.
   */
  readonly recallSnapshotCache = new Map<string, RecallSnapshot>();
  /** Content writes per workspace, so a read can tell one landed while it ran. */
  readonly recallSnapshotWrites = new Map<string, number>();
  /**
   * The snapshot read in flight per scope, with the workspace's write count when
   * it began. Holds a scope only while its read runs.
   */
  readonly recallSnapshotReads = new Map<
    string,
    {
      read: Promise<{ atoms: ManifestEntry[]; updatedAt: string } | null>;
      writesAtStart: number;
    }
  >();

  /** Brain stats' shared read, per workspace. See {@link readBrainStatsAtoms}. */
  readonly brainStatsReads = new Map<string, BrainStatsRead>();

  constructor(s3?: ObjectStorage) {
    super();
    // A folder in the local edition, the object store otherwise.
    this.s3 = s3 ?? createObjectStorage();
  }

  // ─────────────────────────── tag + edge logic ───────────────────────────

  normalizeTag(raw: string): string {
    const cleaned = raw
      .toLowerCase()
      .trim()
      .replace(/[\s_]+/g, '-')
      .replace(/[^a-z0-9-]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    if (!cleaned || !/[a-z0-9]/.test(cleaned)) return '';
    return PorterStemmer.stem(cleaned);
  }

  deriveTags(args: {
    labels: { name: string }[];
    title: string;
    fileTags: string[];
  }): string[] {
    const out: string[] = [];
    for (const l of args.labels) {
      const n = this.normalizeTag(l.name);
      if (n) out.push(n);
    }
    if (out.length === 0) {
      for (const t of this.extractTitleTags(args.title)) {
        out.push(t);
      }
    }
    for (const f of args.fileTags) {
      const n = this.normalizeTag(f);
      if (n) out.push(n);
    }
    const deduped = Array.from(new Set(out.filter(Boolean)));
    return deduped.slice(0, KG_LIMITS.MAX_TAGS_PER_ATOM);
  }

  extractTitleTags(title: string): string[] {
    return title
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(
        (w) => w.length >= 3 && !STOP_WORDS.has(w) && !ISSUE_VERB_STOP.has(w)
      )
      .map((w) => this.normalizeTag(w))
      .filter(Boolean);
  }

  extractFileTags(paths: string[]): string[] {
    const tags: string[] = [];
    for (const raw of paths) {
      if (!raw) continue;
      const segments = raw
        .split('/')
        .map((s) => s.replace(/\.[a-z0-9]+$/i, ''))
        .filter((s) => s && !FILE_PATH_NOISE.has(s.toLowerCase()));
      const tail = segments.slice(-2);
      for (const seg of tail) {
        const n = this.normalizeTag(seg);
        if (n) tags.push(n);
      }
    }
    return Array.from(new Set(tags));
  }

  // ─────────────────────────────────────────────────────────────────────────
  /** Multi-signal edge generation. All three producers run per peer. */
  computeEdges(newEntry: ManifestEntry, peers: ManifestEntry[]): Edge[] {
    const edges: Edge[] = [];
    const createdAt = new Date().toISOString();

    const newTagSet = new Set(newEntry.tags);
    const newLeadTag = newEntry.tags.find((t) => !isFileTag(t));

    for (const peer of peers) {
      if (peer.id === newEntry.id) continue;
      if (peer.reverted) continue;

      // 1. tag-overlap
      const peerTags = new Set(peer.tags);
      const tagJaccardScore = jaccard(newTagSet, peerTags);
      if (tagJaccardScore >= KG_LIMITS.TAG_OVERLAP_THRESHOLD) {
        edges.push({
          targetId: peer.id,
          type: 'tag-overlap',
          weight: round2(tagJaccardScore),
          createdAt,
        });
      }

      // 2. same-tag: both atoms lead with the same non-file tag
      if (newLeadTag) {
        const peerLeadTag = peer.tags.find((t) => !isFileTag(t));
        if (peerLeadTag && peerLeadTag === newLeadTag) {
          edges.push({
            targetId: peer.id,
            type: 'same-tag',
            weight: 1.0,
            createdAt,
          });
        }
      }

      // No `modifies-same-files` producer: no atom type carries changed-file
      // paths yet, so there is nothing to join on. Giving run-outcome atoms
      // their own `filePaths` would make a file-level edge possible.

      // 3. body-mentions: tag co-occurrence in the two bodies.
      const newBodyLower = newEntry.body.toLowerCase();
      const peerBodyLower = peer.body.toLowerCase();
      // Peer tags are the top 4 by weight, with a 120-char proximity window. A narrower
      // window is too strict for bodies whose tokens span a sentence, and this one
      // captures within-paragraph references without leaking into tag-overlap territory
      // (it still requires two of the peer's top tags, so a single noun match never fires
      // this signal).
      const peerTopTags = peer.tags.slice(0, 4);
      const newWidenedTopTags = newEntry.tags.slice(0, 4);
      const tagCooccurrence =
        hasCooccurringTags(newBodyLower, peerTopTags, 120) ||
        hasCooccurringTags(peerBodyLower, newWidenedTopTags, 120);
      // Strong signal: direct peer-id citation. Weak signal: tag cooccurrence.
      // Giving them different weights matters because the 12-edge-per-atom
      // cap is resolved weight-desc: with everything at 1.0 the widened
      // tag-cooccurrence path crowded out other edge types on dense clusters.
      if (tagCooccurrence) {
        edges.push({
          targetId: peer.id,
          type: 'body-mentions',
          weight: 0.5,
          createdAt,
        });
      }
    }

    return dedupeByTriple(edges);
  }

  // ─────────────────────────── serialization ───────────────────────────

  /**
   * Redact credential-shaped substrings from an atom's free text before it is
   * persisted to any long-lived store (the per-atom object-store `.md` file, the object store
   * `manifest.json`, the Postgres `kgAtom.body` projection) or staged by a connector.
   * A secret in atom text would otherwise be re-injected into every future prompt.
   *
   * Only `body` and `provenance.sourceQuote` are touched. That list is hand-maintained:
   * a new free-text field is unredacted until added here. Everything else is preserved
   * so dedup, back-refs and ranking stay stable. Returns a shallow clone and is
   * idempotent. Each field is redacted independently, because the generic
   * `key: value` pattern can span JSON delimiters.
   */
  redactAtomSecrets<T extends ManifestEntry>(atom: T): T {
    const redact = (s: string): string => redactSecretsInString(s).text;
    const src = atom as {
      body: string;
      provenance?: AtomProvenance;
    };

    const next: Record<string, unknown> = { ...atom };
    next.body = redact(src.body);

    if (src.provenance?.sourceQuote) {
      next.provenance = {
        ...src.provenance,
        sourceQuote: redact(src.provenance.sourceQuote),
      };
    }

    return next as T;
  }

  /**
   * Serialize an atom to its durable object-store `.md` form (frontmatter plus body). Used by
   * the live write path and by the DR rebuild in `rebuildScopeFromDb`, which
   * round-trips every atom type, so this must stay type-agnostic: the atom's own
   * fields are the frontmatter, minus `body` (which follows the fence), so a new atom
   * type needs no edit here.
   */
  serializeAtomFile(atom: ManifestEntry): string {
    const redacted = this.redactAtomSecrets(atom);
    const { body, ...frontmatter } = redacted;
    return `---\n${JSON.stringify(frontmatter, null, 2)}\n---\n${body}`;
  }

  /**
   * Read back a `.md` written by `serializeAtomFile`. No production caller - the
   * read path is Postgres - but it is the reader for our own disaster-recovery
   * copy, and the round-trip test is the only thing that pins the two halves of
   * that format together.
   */
  parseAtomFile(text: string): ManifestEntry {
    const match = text.match(FRONTMATTER_RE);
    if (!match) {
      throw new Error('Atom file has no frontmatter');
    }
    const fm = JSON.parse(match[1]) as ManifestEntry;
    return { ...fm, body: match[2] };
  }

  /**
   * The graph-level pointer for a source-control connector atom: an
   * `implemented-by → pr:owner/repo#n` (GitHub) or `pr:group/project!iid` (GitLab)
   * edge (the same terminal edge a task atom builds from a linked PR/MR), so the
   * distilled atom and its PR/MR connect in the `/context` graph.
   *
   * Prefers the structured `provenance.pr` the connector already resolved (the
   * provider-agnostic ref), falling back to parsing `sourceUrl` for either
   * provider. Returns `null` for non-source-control provenance (e.g. Slack).
   */
  connectorPrEdge(
    provenance: AtomProvenance | undefined,
    createdAt: string
  ): Edge | null {
    if (provenance?.origin !== 'connector') return null;
    const targetId = provenance.pr
      ? `pr:${provenance.pr}`
      : provenance.sourceUrl
        ? (EXTERNAL_EDGE_TARGETS.pr(provenance.sourceUrl) ??
          EXTERNAL_EDGE_TARGETS.mr(provenance.sourceUrl))
        : null;
    if (!targetId) return null;
    return { targetId, type: 'implemented-by', weight: 0.8, createdAt };
  }

  /**
   * @param ordinal The per-session citation handle,
   *   rendered as a `[#7]` prefix. Omitted (or `CITATION_ORDINAL_UNNUMBERED`)
   *   renders byte-identically to the pre-ordinal output; every caller without a
   *   session relies on that.
   */
  renderAtomLine(entry: ManifestEntry, ordinal?: number): string {
    // Both are free text reaching a block that is injected into many
    // sessions - see the render-fence section near `scrubForKgBlock`.
    const flatBody = scrubForKgBlock(entry.body);
    // Rendered tags are a VIEW of the indexed ones - see `visibleTags` for the
    // 34%-of-every-line measurement that made the two lists stop being one.
    const tagChip = renderTagChip(entry.tags);
    const typePrefix = KG_ATOM_TYPE_PREFIX[entry.type] ?? '';
    const ordinalPrefix =
      ordinal !== undefined && ordinal > CITATION_ORDINAL_UNNUMBERED
        ? `[#${ordinal}]`
        : '';
    // A recent winner says what it replaced. Part of the line, so every
    // budget that prices a line by rendering it pays for this too.
    const replaced =
      entry.type === 'convention' ? renderReplacedSuffix(entry.replaces) : '';
    const unreviewed = isAgentUnreviewed(entry)
      ? KG_AGENT_UNREVIEWED_SUFFIX
      : '';
    // A rule someone has challenged says so, after everything else.
    const disputed = renderDisputedSuffix(
      'disputed' in entry ? entry.disputed : undefined
    );
    // A shared fact says the day it was recorded, on its own line.
    const asOf = renderAsOfSuffix(factAsOf(entry));
    const base = `${ordinalPrefix}${typePrefix}${tagChip} ${flatBody}${asOf}${unreviewed}`;

    // The demo payoff: a connector-
    // sourced atom carries a clickable citation back to the room it came from.
    const provenance = entry.provenance;
    if (provenance?.origin === 'connector') {
      return `${base}${this.renderCitation(provenance)}${replaced}${disputed}`;
    }
    return `${base}${replaced}${disputed}`;
  }

  /**
   * Render the connector citation suffix. Slack:
   * ` - via Slack · <date> · [open ↗](url)`. Source control adds the
   * machine-followable pointer:
   * ` - via GitHub · pr: acme/server#1234 · sha a1b2c3d · [open ↗](url)`.
   */
  private renderCitation(provenance: AtomProvenance): string {
    const displayName: Record<string, string> = {
      github: 'GitHub',
      gitlab: 'GitLab',
    };
    const rawSource =
      displayName[provenance.connectorId] ??
      provenance.connectorId.charAt(0).toUpperCase() +
        provenance.connectorId.slice(1);
    const source = scrubForKgBlock(rawSource);
    // The day the source said it, not the day Harbor read it. A 12-month
    // import otherwise prints this afternoon under a nine-month-old decision.
    const sourceDate = provenanceValidTime(provenance);
    const date = sourceDate
      ? scrubForKgBlock(sourceDate.toISOString().slice(0, 10))
      : '';
    // Every field below is connector-supplied and lands in a block injected into other
    // people's sessions. Unlike the atom body this line is not whitespace-flattened by
    // the caller, so a newline here would start a real markdown line (a `sourceUrl`
    // could forge a whole standing-directive section).
    const safeUrl = safeCitationUrl(provenance.sourceUrl);
    // The structured PR ref (`owner/repo#n`), falling back to parsing the source
    // URL for an atom with no `provenance.pr`.
    const prRef = scrubForKgBlock(
      provenance.pr ??
        EXTERNAL_EDGE_TARGETS.pr(safeUrl ?? '')?.replace(/^pr:/, '') ??
        ''
    );
    const parts = [
      `via ${source}`,
      date,
      prRef ? `pr: ${prRef}` : '',
      provenance.sha
        ? `sha ${scrubForKgBlock(provenance.sha).slice(0, 7)}`
        : '',
      safeUrl ? `[open ↗](${safeUrl})` : '',
    ].filter(Boolean);
    return `\n  — ${parts.join(' · ')}`;
  }

  // ──────────────────────────────── Hot Cache ─────────────────────────────────

  async readHotCache(
    workspaceId: string,
    cacheKey: string
  ): Promise<string | null> {
    try {
      const key = KG_STORE_PATHS.hotCache(workspaceId, cacheKey);
      const buf = await this.s3.downloadFile(key);
      const content = buf.toString('utf-8').trim();
      return content || null;
    } catch {
      return null;
    }
  }

  // In ./knowledge-graph/atom-writes.ts.
  declare markAtomsAsSeed: typeof atomWrites.markAtomsAsSeed;
  declare revokeRunOutcomeAtom: typeof atomWrites.revokeRunOutcomeAtom;
  declare upsertConventionAtom: typeof atomWrites.upsertConventionAtom;
  declare readReplacedRule: typeof atomWrites.readReplacedRule;
  declare revokeConventionAtom: typeof atomWrites.revokeConventionAtom;
  declare graduateConventionAtom: typeof atomWrites.graduateConventionAtom;
  declare deriveConventionTags: typeof atomWrites.deriveConventionTags;
  declare computeWorkspaceEdges: typeof atomWrites.computeWorkspaceEdges;
  declare revokeLegacySkillAtoms: typeof atomWrites.revokeLegacySkillAtoms;
  declare upsertFactAtom: typeof atomWrites.upsertFactAtom;
  declare revokeFactAtom: typeof atomWrites.revokeFactAtom;
  declare deriveFactTags: typeof atomWrites.deriveFactTags;
  declare upsertMemoryChunkAtoms: typeof atomWrites.upsertMemoryChunkAtoms;
  declare revokeMemoryChunkAtoms: typeof atomWrites.revokeMemoryChunkAtoms;
  declare deriveMemoryChunkTags: typeof atomWrites.deriveMemoryChunkTags;
  declare upsertRunOutcomeAtom: typeof atomWrites.upsertRunOutcomeAtom;
  declare deriveRunOutcomeTags: typeof atomWrites.deriveRunOutcomeTags;

  // In ./knowledge-graph/embeddings.ts.
  declare embedMeter: typeof embeddings.embedMeter;
  declare rerankMeter: typeof embeddings.rerankMeter;
  declare embedAtomBody: typeof embeddings.embedAtomBody;
  declare enqueueEmbedRetry: typeof embeddings.enqueueEmbedRetry;
  declare embedAtomBodies: typeof embeddings.embedAtomBodies;
  declare embedQuery: typeof embeddings.embedQuery;
  declare computeSemanticCosines: typeof embeddings.computeSemanticCosines;
  declare atomNeedsEmbedding: typeof embeddings.atomNeedsEmbedding;
  declare computeMissingProseEmbeddings: typeof embeddings.computeMissingProseEmbeddings;
  declare backfillWorkspaceProseEmbeddings: typeof embeddings.backfillWorkspaceProseEmbeddings;
  declare backfillSpaceProseEmbeddings: typeof embeddings.backfillSpaceProseEmbeddings;
  declare backfillWorkspaceEmbeddings: typeof embeddings.backfillWorkspaceEmbeddings;

  // In ./knowledge-graph/recall.ts.
  declare buildContextForRun: typeof recall.buildContextForRun;

  // In ./knowledge-graph/recall-support.ts.
  declare buildContextForRunLegacy: typeof recallSupport.buildContextForRunLegacy;
  declare filterWorkspaceAtomsByScope: typeof recallSupport.filterWorkspaceAtomsByScope;
  declare countByType: typeof recallSupport.countByType;
  declare scoreByTagOverlap: typeof recallSupport.scoreByTagOverlap;
  declare classifyQuery: typeof recallSupport.classifyQuery;
  declare shadowRankByCitationPrior: typeof recallSupport.shadowRankByCitationPrior;
  declare getOrBuildMergedIndex: typeof recallSupport.getOrBuildMergedIndex;
  declare computeCrossManifestEdges: typeof recallSupport.computeCrossManifestEdges;
  declare pinnedAlwaysOnAtoms: typeof recallSupport.pinnedAlwaysOnAtoms;
  declare selectionEdgeBonus: typeof recallSupport.selectionEdgeBonus;
  declare selectAlwaysOnAtoms: typeof recallSupport.selectAlwaysOnAtoms;
  declare restoreServedContext: typeof recallSupport.restoreServedContext;
  declare judgeRestoredAtoms: typeof recallSupport.judgeRestoredAtoms;
  declare renderAlwaysOnOnly: typeof recallSupport.renderAlwaysOnOnly;
  declare resolveOrdinals: typeof recallSupport.resolveOrdinals;
  declare ordinalMap: typeof recallSupport.ordinalMap;
  declare citationPromptCost: typeof recallSupport.citationPromptCost;
  declare trustPreamble: typeof recallSupport.trustPreamble;
  declare reservedOrdinals: typeof recallSupport.reservedOrdinals;
  declare groupedBundleCost: typeof recallSupport.groupedBundleCost;
  declare renderGroupedOutput: typeof recallSupport.renderGroupedOutput;

  // In ./knowledge-graph/heal.ts.
  declare reconcileWorkspaceAtoms: typeof heal.reconcileWorkspaceAtoms;
  declare healScopeTagDrift: typeof heal.healScopeTagDrift;
  declare healManifestMembershipDrift: typeof heal.healManifestMembershipDrift;
  declare reconcileSpaceAtoms: typeof heal.reconcileSpaceAtoms;

  // In ./knowledge-graph/labels.ts.
  declare labelWorkspaceHelpKinds: typeof labels.labelWorkspaceHelpKinds;
  declare labelWorkspaceActionGuards: typeof labels.labelWorkspaceActionGuards;
  declare actionGuardRules: typeof labels.actionGuardRules;
  declare writeWorkspaceRuleCards: typeof labels.writeWorkspaceRuleCards;
  declare labelWorkspacePathAnchors: typeof labels.labelWorkspacePathAnchors;

  // In ./knowledge-graph/snapshots.ts.
  declare getManifestSnapshot: typeof snapshots.getManifestSnapshot;
  declare getWorkspaceManifestSnapshot: typeof snapshots.getWorkspaceManifestSnapshot;
  declare applyCrossManifestEdges: typeof snapshots.applyCrossManifestEdges;
  declare readWorkspaceAtomRowsWithoutEmbeddings: typeof snapshots.readWorkspaceAtomRowsWithoutEmbeddings;
  declare getWorkspaceManifestSnapshotFromDb: typeof snapshots.getWorkspaceManifestSnapshotFromDb;
  declare getWorkspaceManifestSnapshotPreferred: typeof snapshots.getWorkspaceManifestSnapshotPreferred;
  declare getSpaceGraphSnapshot: typeof snapshots.getSpaceGraphSnapshot;
  declare countAtomsBySpaceScope: typeof snapshots.countAtomsBySpaceScope;
  declare getManifestSnapshotFromDb: typeof snapshots.getManifestSnapshotFromDb;

  // In ./knowledge-graph/brain-stats.ts.
  declare getWorkspaceBrainStats: typeof brainStats.getWorkspaceBrainStats;
  declare readBrainStatsAtoms: typeof brainStats.readBrainStatsAtoms;
  declare loadBrainStatsAtoms: typeof brainStats.loadBrainStatsAtoms;
  declare computeFleetReach: typeof brainStats.computeFleetReach;
  declare selectAtomsInRepoScope: typeof brainStats.selectAtomsInRepoScope;
  declare previewRepoContext: typeof brainStats.previewRepoContext;
  declare getWorkspaceBrainMap: typeof brainStats.getWorkspaceBrainMap;

  // In ./knowledge-graph/reinforcement.ts.
  declare retrievalTouchIsFresh: typeof reinforcement.retrievalTouchIsFresh;
  declare retrievalTouch: typeof reinforcement.retrievalTouch;
  declare recordSuccessfulInjection: typeof reinforcement.recordSuccessfulInjection;
  declare splitServedAtomsByScope: typeof reinforcement.splitServedAtomsByScope;
  declare getTopAtomsByConfidence: typeof reinforcement.getTopAtomsByConfidence;
  declare reinforceFromCompletion: typeof reinforcement.reinforceFromCompletion;
  declare applyOutcomeLedger: typeof reinforcement.applyOutcomeLedger;
  declare recordReviewCatch: typeof reinforcement.recordReviewCatch;
  declare reinforceFromSessionUsage: typeof reinforcement.reinforceFromSessionUsage;
  declare reinforceFromCaptureDedupe: typeof reinforcement.reinforceFromCaptureDedupe;
  declare applyPositiveReinforce: typeof reinforcement.applyPositiveReinforce;
  declare listLiveKnowledgeAtomsForWorkspace: typeof reinforcement.listLiveKnowledgeAtomsForWorkspace;
  declare getRecallAfterApproveStats: typeof reinforcement.getRecallAfterApproveStats;

  // In ./knowledge-graph/search.ts.
  declare resolveRecallPrincipal: typeof search.resolveRecallPrincipal;
  declare resolveTransportPrincipal: typeof search.resolveTransportPrincipal;
  declare readOpenDisputes: typeof search.readOpenDisputes;
  declare redactForPrincipal: typeof search.redactForPrincipal;
  declare searchSpace: typeof search.searchSpace;
  declare searchWorkspace: typeof search.searchWorkspace;
  declare findPathAnchoredAtoms: typeof search.findPathAnchoredAtoms;
  declare findSimilarConventions: typeof search.findSimilarConventions;
  declare findSimilarStagedConventions: typeof search.findSimilarStagedConventions;
  declare findCorroboratingTaskAtoms: typeof search.findCorroboratingTaskAtoms;

  // In ./knowledge-graph/maintenance.ts.
  declare runReconciliationForSpace: typeof maintenance.runReconciliationForSpace;
  declare listSpaceIdsWithManifest: typeof maintenance.listSpaceIdsWithManifest;
  declare runDecayForSpace: typeof maintenance.runDecayForSpace;
  declare runProvisionalDecayForWorkspace: typeof maintenance.runProvisionalDecayForWorkspace;
  declare archiveStaleProvisionalMemories: typeof maintenance.archiveStaleProvisionalMemories;
  declare reconcileRetentionForSpace: typeof maintenance.reconcileRetentionForSpace;
  declare applyCapMarkers: typeof maintenance.applyCapMarkers;
  declare reconcileAtomCapForManifest: typeof maintenance.reconcileAtomCapForManifest;
  declare deleteSpaceAtoms: typeof maintenance.deleteSpaceAtoms;

  // In ./knowledge-graph/manifest-store.ts.
  declare loadManifestForRecall: typeof manifestStore.loadManifestForRecall;
  declare loadManifest: typeof manifestStore.loadManifest;
  declare mutateManifest: typeof manifestStore.mutateManifest;
  declare getWorkspaceManifestEtag: typeof manifestStore.getWorkspaceManifestEtag;
  declare getWorkspaceReconcileWatermark: typeof manifestStore.getWorkspaceReconcileWatermark;
  declare getWorkspaceScopePgWatermark: typeof manifestStore.getWorkspaceScopePgWatermark;
  declare loadWorkspaceManifestForRecall: typeof manifestStore.loadWorkspaceManifestForRecall;
  declare scopeKnownToPg: typeof manifestStore.scopeKnownToPg;
  declare loadScopeAtomsForRecall: typeof manifestStore.loadScopeAtomsForRecall;
  declare readScopeSnapshot: typeof manifestStore.readScopeSnapshot;
  declare loadWorkspaceManifest: typeof manifestStore.loadWorkspaceManifest;
  declare mutateWorkspaceManifest: typeof manifestStore.mutateWorkspaceManifest;
  declare principalCacheKey: typeof manifestStore.principalCacheKey;
  declare getOrBuildIndex: typeof manifestStore.getOrBuildIndex;
  declare invalidateIndex: typeof manifestStore.invalidateIndex;

  // In ./knowledge-graph/pg-store.ts.
  declare recordLedger: typeof pgStore.recordLedger;
  declare persistAtomsToDb: typeof pgStore.persistAtomsToDb;
  declare loadScopeAtomsFromDb: typeof pgStore.loadScopeAtomsFromDb;
  declare runPgTruthMutation: typeof pgStore.runPgTruthMutation;
  declare spaceScopeToStore: typeof pgStore.spaceScopeToStore;
  declare loadProjectedAtomBodies: typeof pgStore.loadProjectedAtomBodies;
  declare uploadWithConcurrency: typeof pgStore.uploadWithConcurrency;
  declare backfillWorkspaceToDb: typeof pgStore.backfillWorkspaceToDb;
  declare reconcileWorkspaceToDb: typeof pgStore.reconcileWorkspaceToDb;
  declare reconcileWorkspaceStoreFromDb: typeof pgStore.reconcileWorkspaceStoreFromDb;
  declare reconcileScopeStoreFromDb: typeof pgStore.reconcileScopeStoreFromDb;
  declare listSpaceIdsWithDbAtoms: typeof pgStore.listSpaceIdsWithDbAtoms;
  declare reconcileScopeToDb: typeof pgStore.reconcileScopeToDb;
  declare emitEntityAtomDriftGauges: typeof pgStore.emitEntityAtomDriftGauges;
}

installMethods(
  KnowledgeGraphService,
  atomWrites,
  embeddings,
  recall,
  recallSupport,
  heal,
  labels,
  snapshots,
  brainStats,
  reinforcement,
  search,
  maintenance,
  manifestStore,
  pgStore
);
