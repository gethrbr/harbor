/**
 * The shared 2-stage distiller, used by every connector (Slack, GitHub, ...).
 *
 * The engine owns everything source-agnostic: the L2 has-signal gate, the L3
 * extractor cascade, the verbatim-quote guard, the transient-directive drop,
 * content-expiry horizon resolution, and CandidateAtom assembly (kind mapping,
 * dedup suffix, provenance scaffold, meter context).
 *
 * Per-source variation rides in `DistillSource`: the L2/L3 system prompts, the
 * connector id, the already-resolved atom scope, and a callback that maps a
 * distilled atom back to its contributing sub-unit (a Slack message / a PR).
 */
import { createHash } from 'node:crypto';

import {
  generateStructuredObject,
  maskWith,
  type MeterContext,
  type PiiPosture,
  PIIMaskingContext,
} from '@harbor/ai';
import { FactType } from '@prisma/client';
import { z } from 'zod';

import { KG_DISTILL_MODEL, type ModelChoice } from '@/lib/constants/kg-models';
import { CAPTURE_KINDS } from '@/lib/kg/capture-kind';
import { resolveHorizon } from '@/lib/kg/horizon';
import { parseIsoTime } from '@/lib/kg/valid-time';
import { registerRoster } from '@/lib/kg/workspace-people';
import logger from '@/lib/utils/logger';
import { redactSecretsInString } from '@/lib/utils/secret-patterns';

import { unsupportedBodyFacts } from './body-facts';
import { isChangeNote } from './change-note';
import { EARLIER_CAPTURES_MARKER } from './core-prompts';
import { readCoalescedMessages } from '../coalesced-messages';
import { groundedQuote, quoteMatches } from '../quote';
import type {
  CandidateAtom,
  CandidateAtomType,
  CandidateScope,
  ConnectorContext,
  ConnectorSource,
  SourceEvent,
} from '../types';

// ── L2/L3 schemas - the LLM output contract (source-agnostic) ────────────────

const L2Schema = z.object({
  has_signal: z.boolean(),
  confidence: z.number().min(0).max(1),
  // Only `has_signal` is read (see `distillSourceEvent`); `reason` is a debug aid,
  // and articulating it before committing to the boolean is worth keeping. Not
  // length-capped: a `.max()` here does not make the model terse, it fails the
  // parse. The overrun is handled by the token ceiling at the call site.
  reason: z.string(),
});

/**
 * The five labels, shared with the manual `/knowledge` extractor
 * (`lib/kg/capture-kind.ts`). `mapKind` below answers this engine's own
 * question (label to `CandidateAtomType`), which differs from the shared
 * module's (label to `LearningKind`).
 */
const L3_KINDS = CAPTURE_KINDS;
/** Coarse category hint for a FACT atom → `Fact.type`. */
const L3_MEMORY_TYPES = ['FEEDBACK', 'PROJECT', 'REFERENCE'] as const;
const L3Schema = z.object({
  atoms: z.array(
    z.object({
      // 500, not 300. A `.max()` on a model-generated string is not a quality dial:
      // Zod rejects the whole response, so one body slightly over the line would
      // discard every good atom with it. Terseness is the prompt's job; this bound
      // only stops a runaway.
      body: z.string().min(5).max(500),
      kind: z.enum(L3_KINDS),
      tags: z.array(z.string()).max(8),
      sourceQuote: z.string().min(1),
      // `.nullable()`, not `.optional()`, on both fields below. OpenAI's strict
      // `response_format` requires `required` to list every key in `properties`, and
      // an optional field is a hard 400 at L3 only. `memoryType` is only meaningful
      // for kind=FACT; it maps onto the draft Fact's type.
      memoryType: z.enum(L3_MEMORY_TYPES).nullable(),
      // A verbatim temporal qualifier from the source bounding an otherwise-durable
      // fact ("until Q3 2026"). Honored only when it quote-matches the source and
      // resolves to an explicit future date (resolveHorizon). Transient operational
      // directives are dropped entirely by isEphemeralDirective, never dated.
      horizon: z.string().nullable(),
    })
  ),
});

/** One atom as proposed by the L3 extractor (pre-guard, pre-assembly). */
export type DistilledAtom = z.infer<typeof L3Schema>['atoms'][number];

// ── Transient-directive gate (source-agnostic) ──────────────────────────────

const EPHEMERAL_STANDALONE = /\b(deploy|code|release|feature)\s+freeze\b/;
/**
 * Verbs that put a statement under an operational hold, or explicitly defer it.
 * A thread that settles on "let us revisit after the launch" is a non-decision,
 * and recording it would present an unresolved argument as a convention.
 * `defer` / `postpone` / `revisit` are holds on a decision the way `freeze` is
 * a hold on a deploy.
 */
const EPHEMERAL_CONTROL =
  /\bfreez(e|es|ing)\b|\bfrozen\b|\b(hold off|on hold|holding off|paused?|halt(ed|ing)?)\b|\b(do not|don'?t|no more)\s+(deploy|merg\w*|ship\w*|releas\w*|push\w*)|\b(defer(red|ring|s)?|postpon(e|ed|es|ing)|punt(ed|ing|s)?|revisit(ed|ing|s)?)\b/;
const EPHEMERAL_TRANSIENT =
  /\b(until|for now|for the (time being|moment)|temporar(y|ily)|right now|at the moment|today|tonight|tomorrow|this (week|sprint|morning|afternoon|evening)|until further notice|in the meantime|currently|for the next)\b/;
/**
 * A stopgap marker: something is standing in *because the real thing does not
 * exist yet*. "Use staging for the demo because the dedicated instance is not
 * ready" is a workaround with a shelf life, not a convention, but it carries no
 * control verb at all, so `EPHEMERAL_CONTROL` alone can never see it.
 */
const EPHEMERAL_INTERIM =
  /\b(is|are|was|were)\s?n'?o?t\s+(yet\s+)?ready\b|\bnot\s+(yet\s+)?ready\b|\bstop-?gap\b|\bin the meantime\b|\bfor the time being\b|\bworkaround\b/;

/**
 * Deterministic transient-directive backstop. Operational, time-bound directives
 * ("freeze deploys until the migration lands", "hold off merging for now")
 * describe a passing state, not durable knowledge. Ephemeral when a transience
 * qualifier co-occurs with a control/deferral verb or a stopgap marker, or
 * matches a standalone "<x> freeze" idiom. Deliberately narrow: a recurring
 * rule ("never merge to main on Fridays") carries no transience marker.
 *
 * `sourceQuote` is tested as well as `body`: the paraphrase can launder the
 * occasion-scope out ("for tomorrow" disappears).
 */
export function isEphemeralDirective(
  body: string,
  sourceQuote?: string
): boolean {
  // The quote is the evidence the atom rests on; if that evidence is time-bound,
  // so is the atom, whatever the paraphrase managed to leave out.
  const text = `${body}\n${sourceQuote ?? ''}`.toLowerCase();
  if (EPHEMERAL_STANDALONE.test(text)) return true;
  if (!EPHEMERAL_TRANSIENT.test(text)) return false;
  return EPHEMERAL_CONTROL.test(text) || EPHEMERAL_INTERIM.test(text);
}

// ── Per-item fan-out cap (source-agnostic) ──────────────────────────────────

/**
 * The most atoms one source item (a thread, a PR/MR) may contribute.
 *
 * A single description-rich PR can fan out into a handful of atoms that are one
 * decision sliced up, and every slice costs a human a review slot. Two is the
 * smallest cap that still lets a PR carry a decision and the gotcha that came
 * with it. A cap of one would force the model's ranking to be right every time.
 */
const MAX_ATOMS_PER_ITEM = 2;

/**
 * Whether the body-fact check may actually drop an atom. Off by default.
 *
 * With it off the check counts and logs which token went missing but lets every
 * atom through, so its false positives (for example numbers the model
 * reformatted) can be read before it is allowed to drop anything.
 *
 * Read per call rather than at import, so it can be flipped by a restart and a
 * test can exercise both arms.
 */
function bodyFactDropEnabled(): boolean {
  return process.env.CONNECTOR_BODY_FACT_DROP === '1';
}

/**
 * The rules arm's override. Six, and not a tuning knob: it is the twin of
 * `RULES_PER_SECTION` in `sectionize.ts`, which packs exactly this many
 * rule-units into a section, so N rules in a file always have at least N atom
 * slots. A section of an agent-rules file legitimately holds six atomic rules,
 * and capping it at two would discard most of a file its authors wrote to be
 * followed. Move this and `RULES_PER_SECTION` together or not at all.
 */
export const RULES_MAX_ATOMS_PER_SECTION = 6;

/**
 * Apply the fan-out cap after the guards, and keep the model's own ordering.
 *
 * After, so the budget is not spent on atoms the quote guard or the transience
 * gate is about to delete. The L3 prompts ask for the most durable statement
 * first, so `slice(0, n)` is a best-first selection and not an arbitrary
 * truncation.
 */
function capFanOut(candidates: CandidateAtom[], max: number): CandidateAtom[] {
  return candidates.slice(0, max);
}

// ── Kind mapping + dedup (source-agnostic) ──────────────────────────────────

/** The two kinds a FACT can become; see `DistillSource.factKind`. */
type FactKind = Extract<CandidateAtomType, 'fact' | 'pattern'>;

function mapKind(
  kind: (typeof L3_KINDS)[number],
  factKind: FactKind
): CandidateAtomType {
  switch (kind) {
    case 'FACT':
      // Facts / intel / org-facts / validated Q&A become a Fact
      // atom, not a rule, unless the arm says its facts are about the code
      // (`DistillSource.factKind`). DECISION still folds to convention, but the
      // L3 prompt preserves its rationale in the body ("X because Y").
      return factKind;
    case 'GOTCHA':
      return 'gotcha';
    case 'PATTERN':
      return 'pattern';
    case 'CONVENTION':
    case 'DECISION':
    default:
      return 'convention';
  }
}

/**
 * Deterministic per-(conversation, body) suffix → atom id
 * `ka_conn_<source>_<conv>_<bodyhash>`. Redelivery of the same conversation
 * upserts the same atom; two distinct atoms from one conversation don't collide.
 */
function dedupSuffix(event: SourceEvent, body: string): string {
  const conv = (event.conversationKey ?? event.externalId).replace(
    /[^a-zA-Z0-9]/g,
    '_'
  );
  const hash = createHash('sha1').update(body).digest('hex').slice(0, 8);
  return `${conv}_${hash}`;
}

/** A coalesced message's text (as the guards read it) and its own source time. */
interface DatedHome {
  text: string;
  occurredAt: string;
}

/**
 * The ISO time the quoted message was written. That is the time of the first
 * message the quote is found in, else the item's own `occurredAt`, never later
 * than `now`. Undefined when neither parses.
 *
 * The item's time is a coalesced thread's FIRST message (`coalesceEvents`
 * keeps the head), so it is only the fallback: a July reversal quoted from a
 * thread that opened in March must not be dated March. Clamped to `now`
 * because a source clock ahead of ours would hand the atom every recency
 * contest it ever enters.
 */
function sourceTime(
  homes: readonly DatedHome[],
  quote: string,
  itemTime: string,
  now: Date
): string | undefined {
  const quoted = homes.find((home) => quoteMatches(home.text, quote));
  const time = parseIsoTime(quoted?.occurredAt) ?? parseIsoTime(itemTime);
  if (!time) return undefined;
  return time.getTime() > now.getTime()
    ? now.toISOString()
    : time.toISOString();
}

// ── The per-source adapter + engine ─────────────────────────────────────────

/** Per-atom origin: where a distilled atom came from + its confidence signals. */
interface AtomOrigin {
  /** Citation deep link of the contributing sub-unit; the engine falls back to
   *  `event.sourceUrl` when absent. */
  sourceUrl?: string;
  /** Resolved internal user id of the contributing actor, when matched. */
  resolvedUserId?: string;
  /**
   * The contributing actor's identity, see `AtomProvenance.identityId`. Every
   * connector resolves it exactly the way it resolves `resolvedUserId`, from
   * the same per-quote origin, so the two never disagree about whose sentence
   * this was.
   *
   * `null` is what `RecognizedActor` reports for an actor with nothing to key
   * an identity on, and it is carried rather than flattened at ten call sites;
   * the engine treats null and undefined alike when stamping provenance.
   */
  identityId?: string | null;
  /**
   * Source-control pointer, threaded into `AtomProvenance` so the citation is
   * machine-followable. `pr` = `owner/repo#n`, `repo` = `owner/repo`, `sha` =
   * merge commit SHA. Only source-control connectors set them.
   */
  pr?: string;
  repo?: string;
  sha?: string;
  /** Connector confidence signals (feeds `classBSeedConfidence` at the gate). */
  confidenceSignals: boolean[];
}

/** The source-specific inputs the shared engine needs (its variation points). */
export interface DistillSource {
  /** Connector id stamped on provenance + the meter `metadata.source` tag. */
  connectorId: ConnectorSource;
  /** L2 has-signal classifier system prompt (source-shaped). */
  l2System: string;
  /** L3 extractor system prompt (source-shaped). */
  l3System: string;
  /**
   * Resolved scope for every atom from this event. The connector resolves it
   * (and may DROP the event by returning no candidates) BEFORE calling the
   * engine - the engine never widens or invents a scope.
   */
  scope: CandidateScope;
  /** Map a distilled atom back to its contributing sub-unit (per-atom origin). */
  resolveAtomOrigin(atom: DistilledAtom): AtomOrigin;
  /**
   * The texts a quote the model stitched from pieces must come from ONE of,
   * in the order `resolveAtomOrigin` searches them (see `groundedQuote`).
   * Default: the event's coalesced messages. A source whose messages mix what
   * people wrote with what a program wrote passes the people's part only:
   * Sentry's error line is anyone's to write.
   */
  quoteHomes?: readonly string[];
  /**
   * The imperative-body flag: does THIS arm produce atoms whose bodies are imperatives addressed
   * to an AI agent? True only for the agent-rules arm of the two forge
   * connectors; `false` for every prose source, which reports what people said
   * rather than what it told an assistant to do.
   *
   * Required, so a future arm that transports imperatives cannot inherit `false`
   * by omission. See `CandidateAtom.atomIsAgentDirective`.
   */
  atomIsAgentDirective: boolean;
  /**
   * Release notes: is this arm's item itself a change? True only for
   * the merged-PR arm of GitHub and the merged-MR arm of GitLab, whose text
   * describes a diff, so an atom that restates it ("X now does Y") is a release
   * note and not a rule, and is dropped before it becomes a candidate. `false`
   * for their doc and rules arms and for every prose source: a design doc
   * saying "the worker now owns retries" describes the system rather than
   * announcing a merge.
   *
   * Required, for the same reason `atomIsAgentDirective` is.
   */
  armReportsChanges: boolean;
  /** Hold every atom this arm yields for a person; see `CandidateAtom.holdForPerson`. */
  holdForPerson?: boolean;
  /**
   * What a FACT atom from this arm becomes. Omit for the `Fact` kind, which is
   * right wherever a fact is a fact: a customer, an owner, a date, how a merged
   * PR's feature works. `'pattern'` is set on the PR review arm and on Sentry.
   * A PATTERN is served as a convention, so it suits statements meant to read as
   * workspace rules.
   */
  factKind?: FactKind;
  /**
   * Per-item fan-out cap. Omit for `MAX_ATOMS_PER_ITEM` (2), which is right for
   * every prose source: a thread, a PR, a doc section each carry one decision and
   * maybe the gotcha that came with it. Set it only for a source whose items are
   * genuinely lists of independent statements (see `RULES_MAX_ATOMS_PER_SECTION`,
   * the only such source, and read its comment before adding a second).
   */
  maxAtomsPerItem?: number;
  /**
   * The L3 extractor's model. Omit for `KG_DISTILL_MODEL`. Set only on the
   * agent-rules arm (`KG_RULES_DISTILL_MODEL`), whose output is the repo's own
   * rules and whose volume is a file per repo; L2 stays on the cheap gate.
   */
  l3Model?: ModelChoice;
  /**
   * What this item's document already gave the brain (`ctx.earlierCaptures`).
   * Shown to L3 after the section, under `EARLIER_CAPTURES_MARKER`, and only
   * to an arm whose L3 prompt says what to do with it. Never quotable: the
   * quote guard reads the section alone.
   */
  earlierCaptures?: readonly string[];
}

/**
 * The L3 input: the section, then what its document already gave, if anything.
 *
 * After the section rather than before, so the section stays the first thing
 * the model reads, and under a marker the prompt names, so the list reads as a
 * list of answers already given and never as more of the section.
 */
export function withEarlierCaptures(
  sectionText: string,
  earlierCaptures: readonly string[] | undefined
): string {
  if (!earlierCaptures?.length) return sectionText;
  const lines = earlierCaptures.map((body) => `- ${body.replace(/\s+/g, ' ')}`);
  return `${sectionText}\n\n${EARLIER_CAPTURES_MARKER}\n${lines.join('\n')}`;
}

/** What a distill call needs to cross to a model: its meter and its masking. */
export interface DistillEgress {
  meter: MeterContext | undefined;
  pii: PiiPosture;
}

/**
 * The LLM egress boundary, for every model call made on one item: the distill's
 * two stages, and any check a connector runs before them (`pr-comment-check.ts`).
 * This is where client data first touches a model, before any human gate.
 *
 * Actors are harvested from every message in the thread, then the whole
 * workspace's people are registered, because a thread names people who never wrote
 * in it. The caller reads the people, since distill is pure; without one this
 * throws. Nothing here masks or unmasks: `generateStructuredObject` does, so
 * `event.text` stays the raw text the guards compare against.
 */
export function distillEgress(
  event: SourceEvent,
  ctx: ConnectorContext,
  connectorId: string
): DistillEgress {
  const meter: MeterContext | undefined = ctx.usageUserId
    ? {
        workspaceId: event.workspaceId,
        userId: ctx.usageUserId,
        feature: 'connector_distill',
        metadata: { source: `${connectorId}-connector` },
      }
    : undefined;

  if (!ctx.people) {
    throw new Error(
      'distillSourceEvent needs ctx.people: without it only the authors are masked'
    );
  }
  const maskingContext = new PIIMaskingContext();
  for (const message of readCoalescedMessages(event)) {
    const key = message.resolvedActor?.userId ?? message.actor?.externalId;
    const name = message.actor?.name ?? '';
    const email = message.resolvedActor?.email ?? message.actor?.email ?? '';
    if (!key || (!name && !email)) continue;
    maskingContext.registerPerson(key, name, email);
  }
  registerRoster(maskingContext, ctx.people);
  return { meter, pii: maskWith(maskingContext) };
}

/**
 * The only step that costs money. Two stages on `KG_DISTILL_MODEL`: a cheap L2
 * has-signal classifier guards the larger L3 extractor; every emitted atom is
 * verbatim-quote-guarded and transience-gated. Pure - returns candidates, never
 * writes. Meter and masking: `distillEgress`.
 */
export async function distillSourceEvent(
  event: SourceEvent,
  ctx: ConnectorContext,
  source: DistillSource
): Promise<CandidateAtom[]> {
  const { meter, pii } = distillEgress(event, ctx, source.connectorId);

  // The text as the model will see it, for the guards below to compare against.
  // PII masking round-trips (a pseudonym goes out and the real value comes back),
  // but credential redaction does not and must not: `[REDACTED]` is final. So on a
  // secret-bearing message the model quotes `[REDACTED]`, and comparing against
  // this string keeps the quote guard from dropping a good atom as a hallucination.
  const scannedText = redactSecretsInString(event.text).text;
  // Redacted as `scannedText` is, so a piece matches its home exactly when it
  // matches the text the guard reads.
  const quoteHomes = (
    source.quoteHomes ??
    readCoalescedMessages(event).map((message) => message.text)
  ).map((text) => redactSecretsInString(text).text);

  const l2 = await generateStructuredObject({
    prompt: event.text,
    systemPrompt: source.l2System,
    schema: L2Schema,
    schemaName: 'connector_signal',
    ...KG_DISTILL_MODEL,
    temperature: 0.2,
    // L2 runs on every item the free filter lets through. The schema's `reason` is
    // free text, and on a description-rich PR a tight ceiling cut the JSON off, so
    // the whole item was lost before L3. Raising the ceiling changes what the
    // classifier can finish saying, never what it decides.
    maxTokens: 700,
    meter: meter,
    pii,
  });
  if (!l2.data.has_signal) {
    // `reason` is surfaced in the funnel UI to a person who is allowed to see the
    // real names; `generateStructuredObject` already unmasked it.
    ctx.onDistillVerdict?.({ stage: 'l2', reason: l2.data.reason });
    return [];
  }

  const l3 = await generateStructuredObject({
    prompt: withEarlierCaptures(event.text, source.earlierCaptures),
    systemPrompt: source.l3System,
    schema: L3Schema,
    schemaName: 'connector_atoms',
    ...(source.l3Model ?? KG_DISTILL_MODEL),
    temperature: 0.2,
    // An L3 atom costs about 175-200 output tokens (body up to 500 chars, a
    // verbatim `sourceQuote`, up to 8 tags, JSON overhead) and a description-rich
    // PR can fan out to many of them. A ceiling costs tokens only when used, so it
    // is priced at the worst case, not the median.
    maxTokens: 2500,
    meter: meter,
    pii,
  });

  const candidates: CandidateAtom[] = [];
  let quoteDrops = 0;
  let transienceDrops = 0;
  let changeNoteDrops = 0;
  let expiredDrops = 0;
  let bodyFactDrops = 0;
  let bodyFactWatched = 0;
  const dropUnsupportedBodies = bodyFactDropEnabled();
  // One read time for every atom of the item, and each message's own time
  // beside its text, redacted the way `quoteHomes` is so a quote finds its
  // message exactly when the guard found it in the item.
  const now = new Date();
  const datedHomes = readCoalescedMessages(event).map((message) => ({
    text: redactSecretsInString(message.text).text,
    occurredAt: message.occurredAt,
  }));
  // These atoms are already unmasked, which matters: the quote guard compares
  // `atom.sourceQuote` against the raw `event.text`, but the model only saw
  // masked text, so a quote spanning an identifier would fail to match and the
  // atom would be discarded as a hallucination. `resolveAtomOrigin` runs the same
  // comparison against coalesced message bodies. A pseudonym never outlives the
  // request that minted it.
  for (const proposed of l3.data.atoms) {
    // Verbatim-quote guard (fuzzy substring) - anti-hallucination. A
    // quote the model stitched from verbatim pieces keeps its first piece; see
    // `groundedQuote`.
    const quote = groundedQuote(scannedText, proposed.sourceQuote, quoteHomes);
    if (!quote) {
      quoteDrops += 1;
      logger.debug('[distill] rejected candidate (quote not in source)', {
        workspaceId: event.workspaceId,
        connectorId: source.connectorId,
      });
      continue;
    }
    if (quote !== proposed.sourceQuote) {
      logger.info(
        '[distill] kept a stitched quote by its first verbatim piece',
        {
          workspaceId: event.workspaceId,
          connectorId: source.connectorId,
        }
      );
    }
    // Everything downstream stores and attributes the verbatim quote.
    const atom = { ...proposed, sourceQuote: quote };
    // Body-fact check, watching only unless `CONNECTOR_BODY_FACT_DROP` is set. The
    // quote guard proves the quote is real; this checks the body, the only part an
    // agent is served. It counts what it would drop, because a guard that has not
    // been read against real traffic is a guess.
    const unsupported = unsupportedBodyFacts(atom.body, scannedText);
    if (unsupported.length > 0) {
      // Counted as a drop only when one happened. Counting in watching mode too
      // would attribute one atom to two guards and the funnel would not add up to
      // `l3.data.atoms`.
      if (dropUnsupportedBodies) bodyFactDrops += 1;
      else bodyFactWatched += 1;
      // Counts by kind at `info`, the tokens themselves only at `debug`: a path or
      // number from a distilled body can carry a contract value or a customer name,
      // and every candidate atom in every connector item passes through here.
      const byKind: Record<string, number> = {};
      for (const fact of unsupported) {
        byKind[fact.kind] = (byKind[fact.kind] ?? 0) + 1;
      }
      const message = dropUnsupportedBodies
        ? '[distill] rejected candidate (body fact not in source)'
        : '[distill] body fact not in source (watching, not dropping)';
      logger.info(message, {
        workspaceId: event.workspaceId,
        connectorId: source.connectorId,
        factsByKind: byKind,
      });
      logger.debug(`${message} (tokens)`, {
        workspaceId: event.workspaceId,
        connectorId: source.connectorId,
        facts: unsupported.map((f) => `${f.kind}:${f.token}`),
      });
      if (dropUnsupportedBodies) continue;
    }
    // Transience gate: a freeze or temporary hold is a passing state, not a durable
    // convention (see EPHEMERAL_* above). The quote goes in too, since the
    // paraphrase is where occasion-scope gets laundered out. The model's whole
    // quote is used, not the kept piece: "for now" in a cut piece must still hold
    // the atom.
    if (isEphemeralDirective(atom.body, proposed.sourceQuote)) {
      transienceDrops += 1;
      logger.debug('[distill] rejected candidate (transient directive)', {
        workspaceId: event.workspaceId,
        connectorId: source.connectorId,
      });
      continue;
    }
    // Release-note gate. On a merged PR or MR, an atom whose body reads "X now does
    // Y" is only true because this change merged. It is dropped here, before the
    // gate stages a chunk or pays for a reality check, and before `capFanOut`, so a
    // real rule from the same PR gets the slot.
    if (source.armReportsChanges && isChangeNote(atom.body)) {
      changeNoteDrops += 1;
      logger.info('[distill] dropped candidate (release note)', {
        workspaceId: event.workspaceId,
        connectorId: source.connectorId,
      });
      continue;
    }
    // When the quoted message was written, which is what the ladder's
    // recency rung and the citation read. Not `capturedAt`: on a 12-month
    // import that is the same afternoon for a decision and its reversal.
    const validAt = sourceTime(
      datedHomes,
      atom.sourceQuote,
      event.occurredAt,
      now
    );
    // Date a durable-but-bounded fact only when the horizon appears verbatim in
    // the source and resolves to an explicit date after the message; otherwise the
    // atom is kept undated. The parse is anchored on the message, not the read:
    // "until Q3" in a March message is that year's Q3.
    const expiresAt =
      atom.horizon && quoteMatches(scannedText, atom.horizon)
        ? resolveHorizon(atom.horizon, validAt ? new Date(validAt) : now)
        : undefined;
    // ...and a fact whose stated end passed before we read it is not one, so a
    // backfilled thread cannot turn "frozen until <past date>" into a standing rule.
    if (expiresAt && new Date(expiresAt).getTime() <= now.getTime()) {
      expiredDrops += 1;
      logger.debug('[distill] rejected candidate (already past its end)', {
        workspaceId: event.workspaceId,
        connectorId: source.connectorId,
      });
      continue;
    }
    const origin = source.resolveAtomOrigin(atom);
    candidates.push({
      proposedType: mapKind(atom.kind, source.factKind ?? 'fact'),
      body: atom.body,
      tags: atom.tags,
      confidenceSignals: origin.confidenceSignals,
      scope: source.scope,
      trust: 'suggest',
      // A property of the ARM, identical for every atom the item yields.
      atomIsAgentDirective: source.atomIsAgentDirective,
      // Likewise a property of the ARM.
      ...(source.holdForPerson ? { holdForPerson: true } : {}),
      // A property of the unit, identical for every atom of the item, read off the
      // event because the arm does not know which repo it is running against.
      // `=== true` because a stored ledger row may lack the field.
      unitIsClosed: event.unitIsClosed === true,
      provenance: {
        origin: 'connector',
        connectorId: source.connectorId,
        sourceUrl: origin.sourceUrl ?? event.sourceUrl,
        sourceQuote: atom.sourceQuote,
        capturedAt: now.toISOString(),
        ...(validAt ? { validAt } : {}),
        resolvedUserId: origin.resolvedUserId,
        ...(origin.identityId ? { identityId: origin.identityId } : {}),
        // Source-control pointer, only set by connectors that supply it.
        ...(origin.pr ? { pr: origin.pr } : {}),
        ...(origin.repo ? { repo: origin.repo } : {}),
        ...(origin.sha ? { sha: origin.sha } : {}),
        // A property of the item, like `unitIsClosed`, so it is copied from the event
        // onto every atom rather than resolved per quote. The ingestion gate reads
        // `fromReview` off this copy.
        ...(event.agentPr ? { agentPr: event.agentPr } : {}),
      },
      dedupSuffix: dedupSuffix(event, atom.body),
      // Carry the FACT category hint to the gate (ignored for other kinds).
      memoryType: atom.memoryType ? FactType[atom.memoryType] : undefined,
      ...(expiresAt ? { expiresAt } : {}),
    });
  }
  // Both remaining ways to reach `no_signal` after paying for L3, kept apart
  // because they call for opposite responses: `l3` means the prompt's bar is where
  // the item died, `guard` means the model proposed atoms and every one was thrown
  // away.
  if (candidates.length === 0) {
    ctx.onDistillVerdict?.(
      l3.data.atoms.length === 0
        ? // These reasons show on the Sources ledger, so they
          // are written for the person reading it (items, suggesting).
          { stage: 'l3', reason: 'Nothing in it was worth suggesting.' }
        : {
            stage: 'guard',
            // The five tallies sum to the atom count because each atom is counted by the
            // guard that ended it. The watching figure rides outside that sum: those atoms
            // were not dropped here.
            reason:
              `All ${l3.data.atoms.length} suggested item(s) were dropped: ${quoteDrops} quote not found in the source, ${transienceDrops} short-lived instruction, ${changeNoteDrops} release note, ${expiredDrops} past its stated end, ${bodyFactDrops} fact not found in the source` +
              (dropUnsupportedBodies
                ? ''
                : ` (the fact check is only watching: ${bodyFactWatched} would have been dropped)`),
          }
    );
  }
  return capFanOut(candidates, source.maxAtomsPerItem ?? MAX_ATOMS_PER_ITEM);
}
