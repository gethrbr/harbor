/**
 * The generic connector contract.
 *
 * One fixed contract so plumbing in a new external stream (Slack / email /
 * calendar / transcript) is "implement a module + register one line",
 * not a new subsystem. Everything here is pure types + an interface, and it
 * adds no behavior. The concrete connectors implement
 * `KnowledgeConnector`; the registry (`connector-registry.ts`) holds them.
 */
import type { ContextScopeLevel, PrismaClient, FactType } from '@prisma/client';

import type { KnownPerson } from '@/lib/kg/workspace-people';
import type { AgentPrMark, AtomProvenance } from '@/lib/types/knowledge-graph';

/**
 * External streams the KG can ingest. Adding one is a module + a registration
 * line; the matching `ConnectorEvent.source` column is a String, so a new
 * source needs no migration.
 *
 * This tuple is the single definition: `connector-settings.validation.ts`
 * builds its `z.enum` from it rather than restating the list, so the two
 * cannot drift apart.
 */
export const CONNECTOR_SOURCES = [
  'slack',
  'github',
  'gitlab',
  'notion',
  'google_drive',
  'linear',
  'confluence',
  'jira',
  'gmail',
  'outlook',
  'transcript',
  // Its own slot, not folded into `transcript`: `ConnectorRegistry` allows one
  // connector per `source`, and the taps differ. `transcript` reads a finished
  // Doc from someone with manage rights-opted Drive folder; `granola` polls Granola's REST API
  // with a workspace key. Both share one distiller and
  // `RecommendationSourceType.TRANSCRIPT` (see `source-type.ts`).
  'granola',
  // Resolved production errors with their fix and the comments on them. A push
  // connector: Sentry has no "resolved since" filter, so a poll cannot find new
  // resolutions cheaply, and the webhook payload names its space, which is
  // what makes a webhook legal here (README "check that `sourceUnitId()` can
  // answer from the payload by itself").
  'sentry',
] as const;

export type ConnectorSource = (typeof CONNECTOR_SOURCES)[number];

/**
 * Coarse shape of a source event (generalizes the per-source normalizers).
 */
export type SourceEventKind = 'message' | 'transcript';

/**
 * Raw actor as seen on the source, normalized to the shape `IdentityResolver`
 * consumes (`ActorIdentity`): an external id + optional email/name.
 */
export interface SourceActor {
  externalId?: string;
  email?: string;
  name?: string;
  /**
   * How this person is addressed where they wrote, when `externalId` is not it.
   * Slack and Jira key on opaque ids, and showing a reader `U04H2QP1X` is not
   * naming an author. Omitted where the id already IS the handle, as on GitHub.
   */
  handle?: string;
  /** The provider's avatar, so an unlinked person still reads as a person. */
  avatarUrl?: string;
}

/**
 * Internal identity once `IdentityResolver` matches the actor. Absent = no
 * confident match → a fail-closed actor (never a guess)
 */
export interface ResolvedActor {
  userId: string;
  email?: string;
  /**
   * How the match was made, on `IdentityResolver`'s scale: 1.0 manual/exact,
   * 0.8 email, 0.6 name.
   *
   * Carried so downstream can tell an exact mapping from a fuzzy one, including
   * `resolveAtomOrigin`, which counts the presence of a `userId` as a
   * confidence signal on the atom.
   */
  confidence?: number;
}

/**
 * WHO wrote this, as distinct from which
 * Harbor account they hold.
 *
 * `ResolvedActor` above answers "is the author a person?" and is absent for
 * everyone else, which left the pipeline with no author at all for the ordinary
 * case of a known person who has simply never been linked. This answers the prior
 * question ("have we seen this person?"), and it is answerable for every actor
 * that arrives with an external id, which is nearly all of them.
 */
export interface RecognizedActor {
  /**
   * `IntegrationUserMapping.id`: the person, independent of any account. Null
   * only for actors that arrive with no external id to key one on (a bare email
   * address on a Drive revision), where there is nothing stable to record.
   */
  identityId: string | null;
  /** Their Harbor account, or null: seen, and not linked to one. */
  userId: string | null;
  /** Confidence in the LINK, on the resolver's scale. 0 when there is none. */
  confidence: number;
}

/**
 * The source-agnostic envelope every connector consumes. Generalizes
 * `NormalizedEmailData` / `NormalizedCalendarEventData`: `source` is the
 * discriminator (replacing their `_source`) and `_raw` keeps the passthrough.
 */
export interface SourceEvent {
  source: ConnectorSource;
  kind: SourceEventKind;
  workspaceId: string;
  integrationId: string;
  /** Stable per-event dedup key (Stage-2 ledger), e.g. `<slackWorkspace>:channel:ts`. */
  externalId: string;
  /** ISO timestamp the event occurred at the source. */
  occurredAt: string;
  /** Raw actor - feeds `IdentityResolver.resolve`. */
  actor: SourceActor;
  /** Internal identity once resolved (absent = unmatched, fail-closed). */
  resolvedActor?: ResolvedActor;
  /**
   * The person, recorded on arrival whether or not they could be linked.
   * Set alongside `resolvedActor` by `dispatchToConnectors`, and the two are
   * deliberately not merged: a consumer asking "is the author a person?" and
   * one asking "who wrote this?" are asking different questions, and the second
   * has an answer far more often than the first.
   */
  resolvedIdentity?: RecognizedActor;
  /** The message / segment text to distill. */
  text: string;
  /**
   * A wiki page's opening section, on every later section's event (Confluence,
   * Notion, Drive, Linear documents). Read only by the fact check, which needs
   * the page's own "this proposal…" or decision table to judge a later
   * section's fact; never by the distiller. Inside the payload, so the TTL purge removes it with
   * `text`; it must never be copied to a column.
   */
  documentLead?: string;
  /**
   * The end of a wiki page's last section, on every earlier section's event.
   * Same rules as `documentLead`: the fact check reads it to see that a
   * problem the page lists was fixed, the distiller never does, and it is
   * never copied to a column.
   */
  documentEnding?: string;
  /**
   * Everyone who created or last edited the document this section came from,
   * or any block of it (Notion). `actor` is only the page's LAST editor, so a
   * guest's paragraph followed by a person's edit elsewhere on the page would
   * read as the person's. A source that vouches for people (`authorIsMember`)
   * asks about every one of these.
   *
   * A top-level field because `_raw` is stripped before the ledger persist.
   * Ids only, no names.
   */
  editorIds?: string[];
  /** Canonical deep link to this event at the source (the citation permalink). */
  sourceUrl?: string;
  /**
   * The object's own name (a Drive file, a Granola meeting, an email subject)
   * for the drill-down list on `/sources`, which cannot read `payload` (the TTL
   * purge zeroes it) and must still say which item a row was.
   *
   * Set only by sources whose item has a title. Source control names its rows
   * from `externalId`; Confluence, Linear and Notion carry the title in
   * `sourceUrl` already. Slack must never set this: a chat message has no
   * title, so it would be the opening of the body and outlive the purge.
   * Top-level, not `_raw`, because `trimForLedger` strips `_raw`.
   */
  title?: string;
  /** Thread / meeting grouping = the coalescing unit (one distill per key). */
  conversationKey?: string;
  /**
   * Source-control merge commit SHA. Top-level (not `_raw`) so it survives
   * `trimForLedger` and reaches `distill`. Threaded into `AtomProvenance.sha`
   * for the citation. Absent for non-source-control sources.
   */
  mergeCommitSha?: string;
  /**
   * The code change an item points at when the item is not itself a
   * source-control event: the pull request that resolved a Sentry issue. `pr`
   * is the graph's ref form (`owner/repo#n` for GitHub, `group/project!n` for
   * GitLab), so `connectorPrEdge` can draw `implemented-by` to the PR atom. The
   * commit itself rides on `mergeCommitSha`. Top-level for the same reason.
   */
  linkedChange?: { pr?: string; repo?: string };
  /**
   * The event's position inside its source unit, nearest first:
   * `[selfId, parentId, …, unitId]`. Lets a connector resolve a per-sub-unit
   * override (a Notion page inside its opted-in space) by walking outward until
   * it finds an explicit decision; see `resolveSubUnitConfig`. Top-level so it
   * reaches `distill`. The producer resolves the path once, so the worker needs
   * no API call or DB read. Absent for flat sources.
   */
  subUnitPath?: string[];
  /**
   * Could only people this workspace vetted have written into the unit this
   * event came from? A private repo is closed; a public one, a mailbox and a
   * shared Drive folder are open.
   *
   * Read by the gate as the second half of `identityIsTrusted`. The producer
   * answers it with `unitIsClosedFor`; see `unit-openness.ts` for why `false`
   * is the safe side. Required, so a source cannot inherit `false` by saying
   * nothing. Top-level because `_raw` is stripped before the ledger persist; an
   * event persisted without it reads as open.
   */
  unitIsClosed: boolean;
  /**
   * Set when this event came from a pull request a
   * coding agent opened (`agent-pull-request.ts`). Absent on every other event.
   *
   * A TOP-LEVEL field for the reason `unitIsClosed` is: `_raw` is stripped
   * before the ledger persist, and this has to reach the gate in the worker,
   * where `fromReview: true` holds every candidate for a person. The distill
   * engine copies it onto each atom's provenance unchanged.
   */
  agentPr?: AgentPrMark;
  /** Original payload passthrough; dropped before the trimmed ledger persist. */
  _raw?: Record<string, unknown>;
}

/**
 * Atom types a connector may propose. The rule-shaped kinds
 * (`convention`/`pattern`/`gotcha`) map 1:1 onto `LearningKind` at the gate;
 * `fact` (facts/intel/validated Q&A/org-facts) maps onto the
 * `FACT` kind and mints a linked `Fact` at the gate.
 */
export type CandidateAtomType = 'convention' | 'pattern' | 'gotcha' | 'fact';

/**
 * Resolved scope for a candidate, in the existing `ContextScopeLevel` vocabulary
 * (so it flows to approval with no translation).
 */
export interface CandidateScope {
  level: ContextScopeLevel;
  spaceId?: string;
}

/**
 * A connector's output before it becomes a KG atom. `confidenceSignals`
 * feeds `classBSeedConfidence`; `dedupSuffix` makes the eventual atom id
 * deterministic (`ka_conn_<source>_<dedupSuffix>`) so redelivery upserts the
 * same atom. `scope` and the gating intents come from the person's per-source-unit
 * config, not inference.
 */
export interface CandidateAtom {
  proposedType: CandidateAtomType;
  body: string;
  tags: string[];
  confidenceSignals: boolean[];
  scope: CandidateScope;
  /** `'suggest'` means every candidate is human-gated. */
  trust: 'suggest' | 'auto';
  /**
   * True when this atom's body is an imperative addressed to an AI agent,
   * because the source item was a repo's agent-rules file (`CLAUDE.md`,
   * `AGENTS.md`, `.cursorrules`, `.cursor/rules/*.mdc`,
   * `.github/copilot-instructions.md`). The gate routes such a candidate to
   * Tier C unless the workspace chose full `auto`; see
   * `qualify-learning.QualifyLearningInput.atomIsAgentDirective`.
   *
   * Required rather than optional, so a new arm cannot skip the gate by saying
   * nothing. Every connector answers it.
   */
  atomIsAgentDirective: boolean;
  /**
   * Carried through from `SourceEvent.unitIsClosed`, unchanged, so the gate can
   * read one object. A property of the unit, so identical for every atom an item
   * yields. The engine copies it; no connector computes it per atom.
   */
  unitIsClosed: boolean;
  /**
   * True when the arm that proposed this atom holds every atom it yields for a
   * person, in every capture mode, full `auto` included. Today that is the
   * GitHub review arm (inline comments on a person's merged PR), because many
   * of its atoms are bug reports or fix notes rather than knowledge.
   *
   * Optional, unlike `atomIsAgentDirective`: an arm that leaves it out gets the
   * gate every other arm gets.
   */
  holdForPerson?: boolean;
  /**
   * True when the per-fact check (`distill/fact-check.ts`) failed on every try
   * the ledger gives an item, so nothing has read this fact against its source.
   * It waits for a person in every mode, and a contradiction it carries is
   * filed. Never persisted: the row it holds is `check_failed`, which no later
   * re-check sends through this gate again.
   */
  factUnchecked?: boolean;
  provenance: AtomProvenance;
  dedupSuffix: string;
  /**
   * Coarse category hint for a `Fact` candidate - the distiller
   * proposes it, the gate maps it onto the DRAFT `Fact.type` (default
   * `REFERENCE`). Ignored for the rule-shaped kinds.
   */
  memoryType?: FactType;
  /**
   * Optional content-expiry horizon (ISO) for a time-bound but durable fact
   * ("until Q3"). The distiller sets it only when a horizon is explicitly
   * resolvable; the daily expiry sweep retires the Recommendation. Absent for
   * the ordinary durable atom.
   */
  expiresAt?: string;
}

/**
 * Resolved per-source-unit config for the unit an event belongs to: the
 * person's decision for one channel / mailbox / calendar. `intents` are the
 * `classifyIntent` event-type values enabled for the unit; `relatedScopes` is
 * the scope menu *and* the privacy ceiling for atoms distilled from it.
 */
export interface ResolvedSourceUnitConfig {
  enabled: boolean;
  intents: string[];
  relatedScopes: CandidateScope[];
  /**
   * Per-sub-unit overrides, keyed by sub-unit id (a Notion page id). Same shape
   * as the unit itself, one level down, so any hierarchical source can adopt it.
   *
   * Sub-units are not source units: `countEnabledSourceUnits` iterates `units`
   * only, so filing many pages into many spaces uses no `maxConnectorSources`
   * slots. Consent costs a slot; routing is free.
   */
  subUnits: Record<string, ResolvedSubUnitConfig>;
}

/**
 * One sub-unit's override. Every field is optional and `undefined` means
 * inherit: an absent `enabled` follows the nearest ancestor that sets one, and
 * likewise for `relatedScopes`. The two inherit independently.
 */
export interface ResolvedSubUnitConfig {
  enabled?: boolean;
  relatedScopes?: CandidateScope[];
  /**
   * How a Notion database's rows are read, set on the database's own entry.
   * Unset means the default the reader detects from the rows. Not cascaded: it
   * describes one database, so a page below it never inherits it.
   */
  rowsAs?: DatabaseRowsAs;
}

/**
 * The two ways to read a database. `documents`:
 * each row is distilled, its body and long text columns as content. `records`:
 * no row is ever sent to the model; one generated document describes the
 * table's layout.
 */
export const DATABASE_ROWS_AS = ['documents', 'records'] as const;
export type DatabaseRowsAs = (typeof DATABASE_ROWS_AS)[number];

/**
/**
 * Which layer of the distiller declined an item, and what it said.
 *
 * The stages all surface as the single skip reason `no_signal`, which is too
 * coarse to diagnose: an item the L2 gate never let through and one whose atoms
 * the quote guard all deleted are different problems.
 */
export interface DistillVerdict {
  /**
   * `l2` - the has-signal classifier returned false.
   * `l3` - the extractor ran and proposed no atoms at all.
   * `guard` - atoms were proposed and the verbatim-quote / transience guards
   * deleted every one of them (the hallucination case, and the one worth
   * knowing about because it means we spent an L3 call and got nothing).
   * `check` - a connector's own check dropped everything: before L2, every
   * message (the GitHub review arm's per-comment check,
   * `distill/pr-comment-check.ts`); after L3, every fact (the per-fact check,
   * `distill/fact-check.ts`).
   */
  stage: 'l2' | 'l3' | 'guard' | 'check';
  /** The model's own words at `l2`; the engine's summary at `l3` / `guard`. */
  reason: string;
}

export interface ConnectorContext {
  prisma: PrismaClient;
  sourceUnit?: ResolvedSourceUnitConfig;
  usageUserId?: string;
  /**
   * Where `distillSourceEvent` reports why it is returning no candidates. A
   * sink rather than a richer `distill` return type, so connectors keep the
   * plain `Promise<CandidateAtom[]>` contract. Optional: a connector that
   * distils without the shared engine never calls it, and the ledger keeps a
   * null `skipDetail`.
   */
  onDistillVerdict?: (verdict: DistillVerdict) => void;
  /**
   * True when a failure here sends the item back for another try. The ledger
   * stops at `CONNECTOR_MAX_ATTEMPTS`, so on the last try a step that may keep
   * what it has (`checkFacts`) must keep it. Absent outside the ledger.
   */
  moreTriesLeft?: boolean;
  /**
   * Everyone in the workspace, for the distiller's masking context: a thread
   * names people who never wrote in it.
   *
   * Read by whoever builds this context, never inside `distill`, which is pure.
   * `distillSourceEvent` throws without it, so a builder that forgets it fails
   * closed instead of masking only the authors.
   */
  people?: readonly KnownPerson[];
  /**
   * What this event's document already gave the brain: the bodies of the items
   * proposed from it before, whether they went live, wait in Review or were
   * dismissed. Newest first, at most `EARLIER_CAPTURES_MAX`.
   *
   * Read by the worker, never inside `distill` (pure, as `people` is), and
   * only for a connector that names its document (`documentKey`). The reader is
   * told to return only what is not on it, so a re-read of an edited page does
   * not say again what it already gave, and a dismissed item stays dismissed
   * when the page is reworded.
   */
  earlierCaptures?: readonly string[];
}

/**
 * What `resolveConversationKey` is handed. Not `ConnectorContext`: it runs
 * before the source unit is resolved.
 */
export interface ConversationKeyDeps {
  prisma: PrismaClient;
}

/**
 * The plug-in contract. A new stream = implement this + one registration
 * line. `match` is FREE / in-process (the firehose breaker); `shouldCapture` is
 * cheap / DB, NO LLM; `distill` is the only LLM step and is PURE (returns,
 * never writes); `dedupKey` defaults to `event.externalId`.
 */
/**
 * One bounded slice of a history
 * import for one unit.
 *
 * `floor` is how far back to reach (12 months by default); `resumeFrom` is the
 * connector's own opaque cursor from the previous batch, so a large import
 * survives a restart, a budget pause and a deploy. `budget.items` is the hard
 * per-batch ceiling: the runner yields between batches so one enormous unit
 * cannot monopolise a pod or a workspace's third-party quota.
 */
export interface BackfillArgs {
  unitId: string;
  integrationId: string;
  workspaceId: string;
  /** How far back this import reaches. */
  floor: Date;
  /** The connector's own cursor from the previous batch. */
  resumeFrom?: string;
  budget: { items: number };
}

/**
 * What one batch did. `done: true` ends the import; anything else is resumed
 * from `nextCursor` on the next tick.
 *
 * `done` is the connector's own judgement that it has reached `floor`, not "I
 * dispatched nothing this batch": a batch can scan a hundred already-seen items
 * and dispatch zero, and treating that as completion would truncate the import.
 */
export interface BackfillResult {
  /** Items the batch examined - for Drive's reconcile, files LISTED. */
  scanned: number;
  /**
   * Items whose content the batch actually fetched to read (for Drive, files
   * exported). Distinct from `scanned`: an unchanged folder scans many items and
   * fetches none. Feeds the same `itemsFetched` meter the sweep writes.
   */
  fetched: number;
  dispatched: number;
  nextCursor?: string;
  done: boolean;
}

export interface KnowledgeConnector {
  readonly source: ConnectorSource;
  readonly name: string;
  match(event: SourceEvent): boolean;
  /**
   * Import this unit's history, one bounded batch per call.
   *
   * Optional: a connector without it cannot import history.
   * `supportsBackfill` on the frontend registry is the same fact.
   *
   * It dispatches through `dispatchToConnectors` like live traffic: same gates,
   * ledger, scope resolution and normalizers, so a backfilled atom is
   * indistinguishable from a live one. Re-running is cheap: `dedupKey` is a
   * content hash and the ledger write is an upsert with `update: {}`, so a
   * section already distilled costs no LLM.
   */
  backfill?(args: BackfillArgs): Promise<BackfillResult>;
  /**
   * The per-source-unit identity an event belongs to (Slack channel, mailbox,
   * calendar) - the key the person enables in `sourceConfig`. Pure /
   * in-process; `undefined` if the event carries no resolvable unit. Used by the
   * dispatch opt-in gate before any DB write.
   */
  sourceUnitId(event: SourceEvent): string | undefined;
  /**
   * Whether this event's author is someone a closed unit does not vouch for,
   * though the delivery did not say so (a Slack guest in an internal channel).
   * Dispatch asks only when the unit reads closed and the author is not linked
   * to a person, and opens the unit on `true`.
   *
   * Optional: a source whose closedness already bounds who can write (a private
   * repository) does not implement it.
   */
  authorIsOutsider?(event: SourceEvent): Promise<boolean>;
  /**
   * The mirror of `authorIsOutsider`: whether this event's author is a person
   * of the source's own workspace, though the unit is open (a Notion page can be
   * shared with a guest, so the page cannot vouch, but Notion's people list
   * can). Dispatch asks only when the unit reads open and the author is not
   * linked to a person, and closes the unit on `true`.
   *
   * Optional: most open sources have no people list that excludes outsiders
   * (a public repository, a mailbox), so they do not implement it.
   */
  authorIsMember?(event: SourceEvent): Promise<boolean>;
  /**
   * The stable id of the document this event is a section of, as it appears
   * in the `sourceUrl` of every item proposed from it. The worker reads those
   * items into `ctx.earlierCaptures` before `distill`.
   *
   * Optional: only a source whose documents are edited and read again needs
   * it. Pure, like `sourceUnitId`.
   */
  documentKey?(event: SourceEvent): string | undefined;
  shouldCapture(event: SourceEvent, ctx: ConnectorContext): Promise<boolean>;
  /**
   * The scope this event's atoms would carry, or `null` when the unit has no
   * resolvable scope. Pure / in-process, so the ingestion service can ask before
   * the costly distill step and skip with an honest reason: a unit with no
   * configured scope is a configuration fact, not the content verdict
   * `no_signal` records.
   *
   * Required, so a connector cannot skip the scope drop by not declaring it.
   * Must stay free of DB and network calls: ingestion calls it on every
   * coalesced event.
   */
  resolveScope(
    event: SourceEvent,
    ctx: ConnectorContext
  ): CandidateScope | null;
  /**
   * Override the `conversationKey` the normalizer derived, at ingest time, with
   * knowledge of what arrived just before. It cannot live in the normalizer,
   * which is sync and pure and shared with the backfill; this needs a DB read.
   *
   * Returning `undefined` keeps `event.conversationKey`.
   */
  resolveConversationKey?(
    event: SourceEvent,
    deps: ConversationKeyDeps
  ): Promise<string | undefined>;
  distill(event: SourceEvent, ctx: ConnectorContext): Promise<CandidateAtom[]>;
  dedupKey(event: SourceEvent): string;
}
