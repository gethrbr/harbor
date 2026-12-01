// The corpus ledger: the two events that record an atom entering or
// leaving recall.
//
// The other event types record how an atom is used (`INJECTION`, `RETRIEVAL`,
// `REVIEW_CATCH`, `REINFORCEMENT`). Net corpus growth needs events for arrival
// and departure, so no query over the usage events could produce it.
//
// ## Three rules this module holds
//
// 1. The unit is `live -> not live`, never `present -> absent`. Retention, the
//    atom cap and the decay prune do not splice an atom out of the manifest;
//    they flip `reverted: true` in place and keep it there. A ledger built on
//    the manifest's presence delta would miss every automatic pass. The caller
//    computes the delta over live atoms; see `diffLiveMembership`.
// 2. It counts effects, not attempts. `revokeConventionAtom` returns `noChange`
//    when the atom is not in the manifest, and a ledger fed by call sites would
//    report retirements that never happened. The only input here is a set
//    difference taken across the write that actually landed.
// 3. A cause is never guessed. The writer type gives most retirements a cause
//    they can support alone (`cap`, `retention`, `decay`, `mirror-heal`,
//    `reconcile`); the acts that share the `*-revoke` outbox kinds (a human
//    archive, the connector expiry sweep, `archiveContradicting`, the nightly
//    reconcile) carry theirs explicitly in the payload. Absent that, the cause is
//    `unspecified`, never `human`: a machine act labelled as a person's is a
//    lie in a column somebody will trust.

import type { Prisma, PrismaClient } from '@prisma/client';

import { relationalIdsFromAtomKey } from '@/lib/kg/atom-keys';
import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';

import { STORED_MIRROR_HEAL_WRITER } from './stored-values';

/**
 * Why an atom entered or left recall.
 *
 * A string union in `metadata` rather than a Postgres enum: an enum value cannot
 * be dropped once a row references it, and this vocabulary is expected to grow.
 */
const KG_LEDGER_CAUSES = [
  // ── admissions ──
  /** A human authored or approved it, or an entity write projected it in. */
  'authored',
  /** A bidirectional pass put it back: the cap or retention window widened. */
  'restored',
  // ── retirements ──
  /** A person archived/revoked it from a surface. */
  'human',
  /** An `expiresAt` passed, or the connector expiry sweep archived the source. */
  'expiry',
  /** A newer approved fact replaced it. */
  'supersession',
  /** The workspace's atom cap evicted the least-recently-used. */
  'cap',
  /** Episodic retention: the atom aged past the retention window. */
  'retention',
  /** Confidence eroded past the prune floor and the atom aged out. */
  'decay',
  /**
   * No agent received it inside a window the workspace chose, over a serve
   * record long enough to say so.
   *
   * Its own cause, not `decay`. `decay` is a rule that was never proven; this is
   * a rule that may well be true and that nothing asked for. They are recovered
   * differently (Restore versus re-capture), they are exempt differently (a
   * pinned rule is exempt here), and only this one is a policy someone with manage rights opted
   * into by name, which the receipt has to be able to say.
   */
  'unused',
  /** An issue/run transition unvalidated the atom that came from it. */
  'revert',
  /** The mirror heal: `live atom ⟺ ACTIVE row`, either direction. */
  'mirror-heal',
  /** The nightly atom-status reconcile caught a row/atom disagreement. */
  'reconcile',
  /** Subject death: the atom's subject is gone at `HEAD`. */
  'subject-death',
  /**
   * The atom's type left the graph, so every atom of it goes at once,
   * regardless of what its row says.
   *
   * Its own cause so a product decision never reads as a failed writer.
   * Written when atoms of a type in `RETIRED_ATOM_TYPES` are removed.
   * `subject-death` is its sibling: there the subject is gone, here the
   * category is gone.
   */
  'type-retired',
  /**
   * The act is real and its reason did not reach here.
   *
   * A first-class value rather than defaulted away: an honest `unspecified` is a
   * gap you can measure and close; one defaulted to `human` reads as an answer.
   */
  'unspecified',
] as const;

export type KgLedgerCause = (typeof KG_LEDGER_CAUSES)[number];

/**
 * The causes a machine caller of `archive()` may assert about its own act.
 *
 * This type enforces rule 3 in the type system rather than only in prose.
 * `ConventionService.archive` and its `Fact` counterpart derive their cause from
 * the row so a machine caller cannot label its act as a person's by forgetting
 * to pass one. Some callers know better than the row (the row says nothing about
 * a file being deleted), so they pass a cause, and the narrow type keeps
 * `'human'` out of reach.
 *
 * Add to it only for an automatic retirement, never for a cause a person
 * could be the author of.
 */
export type MachineArchiveCause = Extract<
  KgLedgerCause,
  'subject-death' | 'supersession' | 'unused' | 'expiry'
>;

/**
 * Coerce an unvalidated cause to a known one.
 *
 * The outbox drain spreads a stored JSON payload straight into the revoke
 * methods, so `cause` arrives having been through Postgres `Json` with no schema
 * between. An unknown string becomes `unspecified` rather than landing in the
 * ledger as a cause nothing can query: the by-cause split has to add up to the
 * total.
 */
export function normalizeLedgerCause(value: unknown): KgLedgerCause {
  return (KG_LEDGER_CAUSES as readonly string[]).includes(value as string)
    ? (value as KgLedgerCause)
    : 'unspecified';
}

/** What the funnel knows about the act, at the moment the write commits. */
export interface KgLedgerContext {
  /** The manifest writer, verbatim - the coarse, always-available fact. */
  readonly writerType: string;
  /**
   * The cause, when the caller can support one the writer type cannot. Omitted
   * so derived from `writerType` (see `causeForWriterType`).
   */
  readonly cause?: KgLedgerCause;
  /**
   * Which signal fired: the evidence handle a receipt reads, such as a PR number,
   * a connector item id or a session id. An empty one is stored as absent rather
   * than as `''`.
   */
  readonly signal?: string | null;
  readonly sessionId?: string | null;
  readonly prNumber?: number | null;
}

/** The two id sets a write moved, in the unit that counts (rule 1). */
export interface AtomMembershipDelta {
  /** Not live before, live after. */
  readonly admittedIds: readonly string[];
  /** Live before, not live after. */
  readonly retiredIds: readonly string[];
}

/** An atom as both stores hand it to us: an id and a revocation flag. */
interface LiveFlagged {
  readonly id: string;
  readonly reverted?: boolean;
}

/**
 * The delta over the live set (rule 1).
 *
 * `reverted` is read on both sides on purpose. When `prev` comes from a loader
 * that already filters `reverted: false` the flag is redundant, but a manifest
 * can carry reverted atoms (the cap sweep and retention put them there), and
 * reading only `next` would report every cap-archived atom as retired again on
 * the next unrelated write to the scope.
 */
export function diffLiveMembership(
  prevAtoms: readonly LiveFlagged[],
  nextAtoms: readonly LiveFlagged[]
): AtomMembershipDelta {
  const prevLive = new Set<string>();
  for (const atom of prevAtoms) if (!atom.reverted) prevLive.add(atom.id);

  const nextLive = new Set<string>();
  for (const atom of nextAtoms) if (!atom.reverted) nextLive.add(atom.id);

  const admittedIds: string[] = [];
  for (const id of nextLive) if (!prevLive.has(id)) admittedIds.push(id);

  const retiredIds: string[] = [];
  for (const id of prevLive) if (!nextLive.has(id)) retiredIds.push(id);

  return { admittedIds, retiredIds };
}

/**
 * The cause a writer type can support on its own, per direction.
 *
 * Everything that funnels through the `*-revoke` outbox kinds returns
 * `unspecified` here and is expected to pass an explicit cause. The map refuses
 * to invent one (rule 3).
 */
export function causeForWriterType(
  writerType: string,
  direction: 'admit' | 'retire'
): KgLedgerCause {
  if (direction === 'admit') {
    switch (writerType) {
      // Both bidirectional sweeps put atoms back; on the admit side that is the
      // only thing they can be doing.
      case 'cap-sweep':
      case 'retention-sweep':
        return 'restored';
      case STORED_MIRROR_HEAL_WRITER:
        return 'mirror-heal';
      case 'reconcile':
        return 'reconcile';
      default:
        // Every remaining writer that grows the live set is an entity/ingest write:
        // a convention, skill, `Fact` row, memory chunk, doc, run outcome or
        // task landing in the graph because somebody (or something they ran)
        // produced it.
        return 'authored';
    }
  }

  switch (writerType) {
    case 'cap-sweep':
      return 'cap';
    case 'retention-sweep':
      return 'retention';
    case 'decay':
      return 'decay';
    case 'revert':
      return 'revert';
    case STORED_MIRROR_HEAL_WRITER:
      return 'mirror-heal';
    case 'reconcile':
      return 'reconcile';
    default:
      return 'unspecified';
  }
}

/**
 * The causes that already have a richer receipt writer of their own.
 *
 * The chokepoint stands down for these. Subject death names the file that
 * disappeared; supersession names the rule that displaced the incumbent and how
 * to undo it. A generic "the corpus ledger observed this leave recall" row beside
 * either would be a second, worse answer to the same question, and because
 * `AtomRetirement` is unique on `(workspaceId, atomId, signalKind)` it would sit
 * there as a separate row. For `supersession` it stands down only where that
 * receipt exists, see `withoutRicherReceipt`.
 */
const CAUSES_WITH_THEIR_OWN_RECEIPT: ReadonlySet<KgLedgerCause> = new Set([
  'subject-death',
  'supersession',
  // The sweep's receipt names the window, the date of the last serve, the
  // setting and the person who set it. The generic sentence below can name none
  // of those.
  'unused',
]);

/**
 * What we can honestly say about a retirement knowing only its cause.
 *
 * Every sentence here is bounded by what the chokepoint actually sees. It has
 * the cause and the writer; it does not have the file that vanished, the rule
 * that replaced this one, or the confidence the atom fell to. A changelog that
 * invents its evidence loses the reader's trust.
 *
 * `unspecified` says the reason did not reach here, which is true and does not
 * guess.
 */
const EVIDENCE_FOR_CAUSE: Readonly<Record<KgLedgerCause, string>> = {
  authored: 'This atom entered recall.',
  restored: 'A bidirectional sweep put this atom back into recall.',
  human: 'A person archived or revoked this rule from a surface.',
  expiry:
    'The expiry horizon on this rule passed, or the connector expiry sweep archived its source.',
  supersession: 'A newer approved fact replaced this rule.',
  cap: "The plan's atom cap evicted this atom as least-recently-used. It returns if the cap widens.",
  retention:
    "Episodic retention: the atom aged past the plan's window. It returns if the window widens.",
  decay:
    'Confidence eroded past the prune floor and the atom aged out without reinforcement.',
  // Unreachable through the chokepoint: `unused` is in
  // `CAUSES_WITH_THEIR_OWN_RECEIPT`, so `recordRetirementReceipts` never writes
  // this sentence. The `Record` requires it. It is vague about the window
  // because the window is per-workspace and this map has only the cause.
  unused:
    'No agent received this rule inside the window this workspace set for retiring unused rules.',
  revert:
    'The run or transition this atom was derived from was unvalidated, so the atom went with it.',
  'mirror-heal':
    'Mirror heal: the backing row was not ACTIVE, so the live atom was a leak.',
  reconcile:
    'The nightly reconcile found the atom and its row disagreed, and made the row authoritative.',
  'subject-death': 'The subject this rule refers to no longer exists at HEAD.',
  'type-retired':
    'Harbor no longer keeps this kind of entry, so the atom was removed with its kind.',
  unspecified:
    'This atom left recall. The reason did not reach the ledger, so no cause can be shown for it.',
};

/**
 * The receipt class for a rule a person's own correction replaced at capture,
 * with no reviewer between. Its own kind so the Knowledge page can say
 * "Replaced by a correction" instead of "Archived automatically", and so
 * insights can count them.
 */
export const PERSON_CORRECTION_SIGNAL_KIND = 'person_correction';

/**
 * The receipt class for a rule a newer rule replaced under Harbor's own policy,
 * with no reviewer and no person's words between. Its own kind so the Knowledge
 * page can say "Replaced by a newer rule" rather than "Archived automatically",
 * and never that a reviewer chose it.
 */
export const NEWEST_WINS_SIGNAL_KIND = 'newest_rule';

/**
 * Append the retirement to its history, beside the projection.
 *
 * One writer for every call site: this function is called from the chokepoint
 * below and from the sites that own their own receipts (subject-death and the
 * two supersession arms), so the history has one row shape.
 *
 * Best-effort, in its own try, and never inside the caller's transaction error
 * path: the story failing must not cost the count.
 *
 * @param db the client or the transaction the caller is already inside. The
 *   supersession arms pass `tx` on purpose: their receipt lands in the archive's
 *   transaction, and a history that could disagree with the receipt beside it
 *   would be worse.
 */
export async function appendRetirementEvent(args: {
  db: Pick<PrismaClient, 'atomRetirementEvent'>;
  workspaceId: string;
  atomId: string;
  conventionId?: string | null;
  factId?: string | null;
  outcome: string;
  cause: string;
  evidence: string;
  signalKind: string;
  signalRef?: string | null;
}): Promise<void> {
  try {
    await args.db.atomRetirementEvent.create({
      data: {
        workspaceId: args.workspaceId,
        atomId: args.atomId,
        conventionId: args.conventionId ?? null,
        factId: args.factId ?? null,
        outcome: args.outcome,
        cause: args.cause,
        evidence: args.evidence,
        signalKind: args.signalKind,
        signalRef: args.signalRef ?? null,
      },
    });
  } catch (error) {
    logger.warn('[corpus-ledger] retirement history append failed', {
      workspaceId: args.workspaceId,
      atomId: args.atomId,
      cause: args.cause,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * A receipt for every retirement, written at the ledger's chokepoint.
 *
 * Every cause gets a receipt with a sentence a person can read, so a retirement
 * is never just a cause string. This is the one place that already sees every
 * `live -> not live` transition (rule 1) and derives the cause from the writer
 * rather than trusting the caller (rule 3). Separate receipt writers would drift
 * into separate shapes.
 *
 * `AtomRetirement` is a projection, not a series: unique on `(workspace, atom,
 * signalKind)`, so an atom cap-evicted, restored and cap-evicted again keeps only
 * the latest receipt. That keeps it O(atoms x signal kinds) rather than growing
 * with sweep volume.
 *
 * The series is `atom_retirement_events`, appended by
 * {@link appendRetirementEvent}. The projection answers "why is this rule gone
 * right now"; the history answers "has this happened before, and did it come
 * back". The projection is a cache, the series is the record.
 */
/** A settled conflict writes its receipt before the revoke is drained. */
const RICHER_RECEIPT_WITHIN_MS = 60 * 60 * 1000;

/**
 * Only settling a conflict writes a supersession receipt. A near-duplicate
 * archived when a rule goes live (`archiveContradicting`) and a rule replaced by
 * an approval write none, so standing down for the whole cause would leave them
 * with no receipt and no history. So it stands down atom by atom.
 * Only a recent receipt counts, because a rule restored and later replaced again
 * has an old receipt that says nothing about this time.
 */
async function withoutRicherReceipt(
  db: PrismaClient,
  workspaceId: string,
  atomIds: readonly string[],
  cause: KgLedgerCause
): Promise<readonly string[]> {
  const richer = await db.atomRetirement.findMany({
    where: {
      workspaceId,
      atomId: { in: [...atomIds] },
      cause,
      decidedAt: { gte: new Date(Date.now() - RICHER_RECEIPT_WITHIN_MS) },
    },
    select: { atomId: true },
  });
  const covered = new Set(richer.map((row) => row.atomId));
  return atomIds.filter((atomId) => !covered.has(atomId));
}

async function recordRetirementReceipts(args: {
  db: PrismaClient;
  workspaceId: string;
  retiredIds: readonly string[];
  cause: KgLedgerCause;
  ledger: KgLedgerContext;
}): Promise<number> {
  const { db, workspaceId, cause, ledger } = args;
  if (args.retiredIds.length === 0) return 0;
  if (cause !== 'supersession' && CAUSES_WITH_THEIR_OWN_RECEIPT.has(cause)) {
    return 0;
  }
  const retiredIds =
    cause === 'supersession'
      ? await withoutRicherReceipt(db, workspaceId, args.retiredIds, cause)
      : args.retiredIds;

  const evidence = EVIDENCE_FOR_CAUSE[cause];
  let written = 0;

  // Chunked rather than one `Promise.all` over the whole set: a cap sweep can
  // retire many atoms at once, and an unbounded fan-out of upserts against one
  // pool would hurt the database. `createMany` cannot upsert, and
  // `skipDuplicates` would keep a stale receipt over the retirement that just
  // happened.
  const CHUNK = 25;
  for (let i = 0; i < retiredIds.length; i += CHUNK) {
    const chunk = retiredIds.slice(i, i + CHUNK);
    const results = await Promise.allSettled(
      chunk.map((atomId) => {
        const { conventionId, factId } = relationalIdsFromAtomKey(atomId);
        const data = {
          conventionId,
          factId,
          // The chokepoint counts effects (rule 2): by the time it runs, the
          // atom is already out of recall. There is no `proposed` here; that
          // is a subject-death verdict about an act not yet taken.
          outcome: 'retired',
          cause,
          undecidableReason: null,
          evidence,
          signalKind: RECEIPT_SIGNAL_KIND,
          signalRef: ledger.signal ?? ledger.sessionId ?? null,
          reposInScope: 0,
          citationCount: null,
          decidedAt: new Date(),
        };
        // The projection and the history. The upsert decides the result of this
        // chunk (a failed history append must not count as a failed receipt), so
        // the append is awaited after it and swallows its own errors.
        return db.atomRetirement
          .upsert({
            where: {
              workspaceId_atomId_signalKind: {
                workspaceId,
                atomId,
                signalKind: RECEIPT_SIGNAL_KIND,
              },
            },
            create: { workspaceId, atomId, ...data },
            update: data,
          })
          .then(async (row) => {
            await appendRetirementEvent({
              db,
              workspaceId,
              atomId,
              conventionId,
              factId,
              outcome: data.outcome,
              cause,
              evidence,
              signalKind: RECEIPT_SIGNAL_KIND,
              signalRef: data.signalRef,
            });
            return row;
          });
      })
    );
    written += results.filter((r) => r.status === 'fulfilled').length;
    const rejected = results.find((r) => r.status === 'rejected');
    if (rejected) {
      logger.warn('[kg] retirement receipts rejected', {
        workspaceId,
        cause,
        rejected: results.filter((r) => r.status === 'rejected').length,
        error:
          rejected.reason instanceof Error
            ? rejected.reason.message
            : String(rejected.reason),
      });
    }
  }

  return written;
}

/** The signal kind the chokepoint's own receipts carry. */
const RECEIPT_SIGNAL_KIND = 'corpus_ledger';

/**
 * Write the ledger for one committed manifest write.
 *
 * Called after the authoritative transaction commits, never inside it. This
 * function writes the ledger events plus `recordRetirementReceipts`, which
 * upserts one receipt per retired atom (chunked) and appends the history row. Run
 * inside the corpus write's transaction, that would be an O(retired atoms) write
 * fan-out holding locks on `atom_retirements` and `kg_events` for the length of
 * a sweep.
 *
 * The price is that a crash between commit and this insert loses rows. It is not
 * silent: `admitted - retired` is a flow and `liveAtoms` is a stock read
 * independently at snapshot time, so a lost row makes the two disagree. Two
 * measurements that can contradict each other beat one that cannot.
 */
export async function recordCorpusLedger(args: {
  db: PrismaClient;
  workspaceId: string;
  spaceId: string | null;
  delta: AtomMembershipDelta;
  ledger: KgLedgerContext;
}): Promise<number> {
  const { db, workspaceId, spaceId, delta, ledger } = args;
  const { admittedIds, retiredIds } = delta;
  if (admittedIds.length === 0 && retiredIds.length === 0) return 0;

  const base = {
    workspaceId,
    spaceId,
    ...(ledger.sessionId ? { sessionId: ledger.sessionId } : {}),
    ...(typeof ledger.prNumber === 'number'
      ? { prNumber: ledger.prNumber }
      : {}),
  };
  const metadata = (cause: KgLedgerCause): Prisma.InputJsonValue => ({
    cause,
    writerType: ledger.writerType,
    ...(ledger.signal ? { signal: ledger.signal } : {}),
  });

  const admitCause = ledger.cause
    ? normalizeLedgerCause(ledger.cause)
    : causeForWriterType(ledger.writerType, 'admit');
  const retireCause = ledger.cause
    ? normalizeLedgerCause(ledger.cause)
    : causeForWriterType(ledger.writerType, 'retire');

  const rows: Prisma.KGEventCreateManyInput[] = [
    ...admittedIds.map((atomId) => ({
      ...base,
      type: 'ADMITTED' as const,
      atomId,
      metadata: metadata(admitCause),
    })),
    ...retiredIds.map((atomId) => ({
      ...base,
      type: 'RETIRED' as const,
      atomId,
      metadata: metadata(retireCause),
    })),
  ];

  // The receipt rides in its own try, after the ledger's. The ledger row is the
  // count; the receipt is the story. If the story cannot be written we still
  // want the count, so a receipt failure must not be able to take the ledger
  // write with it. The ledger write going first makes that structural.
  const writeReceipts = async (): Promise<void> => {
    try {
      const written = await recordRetirementReceipts({
        db,
        workspaceId,
        retiredIds,
        cause: retireCause,
        ledger,
      });
      if (written > 0) {
        counter('kg.retirement_receipts.rows', {
          workspaceId,
          cause: retireCause,
          written: String(written),
        });
      }
    } catch (error) {
      counter('kg.retirement_receipts.write_failed', {
        workspaceId,
        cause: retireCause,
      });
      logger.warn(
        '[kg] retirement receipts failed (ledger row already written)',
        {
          workspaceId,
          cause: retireCause,
          retired: retiredIds.length,
          error: error instanceof Error ? error.message : 'unknown',
        }
      );
    }
  };

  // Outside the ledger's try, so a failed count does not take the receipts with
  // it and leave a rule with no record.
  let count = 0;
  try {
    ({ count } = await db.kGEvent.createMany({ data: rows }));
    counter('kg.ledger.rows', {
      workspaceId,
      writerType: ledger.writerType,
      admitted: String(admittedIds.length),
      retired: String(retiredIds.length),
    });
  } catch (error) {
    // Loud enough to find, quiet enough not to take the corpus write with it.
    counter('kg.ledger.write_failed', {
      workspaceId,
      writerType: ledger.writerType,
    });
    logger.error(
      '[kg] corpus ledger write failed (atom write already committed)',
      {
        workspaceId,
        spaceId,
        writerType: ledger.writerType,
        admitted: admittedIds.length,
        retired: retiredIds.length,
        error: error instanceof Error ? error.message : 'unknown',
      }
    );
  }
  await writeReceipts();
  return count;
}
