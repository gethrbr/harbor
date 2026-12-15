import { createHash } from 'node:crypto';

import {
  ConventionStatus,
  GuardrailMode,
  GuardrailOrigin,
  ContextScopeLevel,
  Prisma,
} from '@prisma/client';

import { visibleScopeArms } from '@/lib/authz/knowledge-scope';
import {
  draftGuardrailMatcher,
  MAX_GUARDRAIL_TITLE,
} from '@/lib/kg/guardrail-drafter';
import {
  draftGuardrailsFromIntent,
  type GuardrailIntentDraft,
  type GuardrailIntentRefine,
} from '@/lib/kg/guardrail-intent-drafter';
import { workspacePii } from '@/lib/kg/workspace-people';
import { resolveWorkspaceUsageActor } from '@/lib/utils/usage-actor';
import {
  type DraftedCommandMatcher,
  matcherIsBounded,
} from '@/lib/validations/guardrail.validation';
import { AppError } from '@/middleware/error-handler';
import { normalizeOriginUrl } from '@/utils/origin-url';

import { BaseService } from './base.service';

/** What `POST /draft` answers: the guardrail form's starting point. */
interface GuardrailDraftResponse {
  outcome: 'matcher' | 'unbindable' | 'failed';
  conventionId: string;
  /** Present only when `outcome` is `matcher`. */
  matcher: DraftedCommandMatcher | null;
  /** The form's title box. Always set, so a failed draft still opens filled. */
  title: string;
  /** What the matcher catches, or why the rule has none. */
  reason: string | null;
  /**
   * The Spaces the rule is filed in, named, in the rule's own order. Empty for
   * a workspace-wide rule. The form saves the guardrail into one of them, so a
   * Space's rule is enforced only in repos bound to that Space.
   */
  spaces: GuardrailDraftSpace[];
}

interface GuardrailDraftSpace {
  id: string;
  name: string;
}

/**
 * A repo this person's machine may enforce Space guardrails in: its origin, as
 * `normalizeOriginUrl` stores it, and the Space it is bound to.
 */
export interface RepoSpace {
  originUrl: string;
  spaceId: string;
}

function collapse(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/** Whether the whole rule, whitespace collapsed, fits `Guardrail.title`. */
export function ruleFitsAsTitle(body: string): boolean {
  return collapse(body).length <= MAX_GUARDRAIL_TITLE;
}

/**
 * The rule's text as a guardrail title, when the model gave none: the whole
 * rule if it fits `Guardrail.title`, else its first sentence, else a clip.
 */
export function titleFromRule(body: string): string {
  const text = collapse(body);
  if (text.length <= MAX_GUARDRAIL_TITLE) return text;
  const sentence = text.match(/^.+?[.!?](?=\s|$)/)?.[0];
  if (sentence && sentence.length <= MAX_GUARDRAIL_TITLE) return sentence;
  return `${text.slice(0, MAX_GUARDRAIL_TITLE - 1).trimEnd()}…`;
}

/**
 * `Guardrail` carries a single `spaceId`, not the `spaceIds[]` array
 * `Convention` and `Skill` use, so the multi-target arm would match nothing.
 */
const MULTI_TARGET = { multiTarget: false } as const;

/** How far back `localOverrideCounts` looks for a person's newest fire. */
const LOCAL_OVERRIDE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How many real invocations a rule's evidence actually claims.
 *
 * It is a reading, not a gate: it decides only whether `promote` has to go ask
 * the ledger what this workspace has seen. Nothing refuses on it.
 *
 * A row carrying `{ fires: 0 }` is not a row that fired: it is a claim that
 * nothing happened, so zero has to read as zero.
 *
 * Absent, malformed and zero all read as zero, deliberately. `evidence`
 * is `Json?`, so nothing in the type system keeps a hand-written or imported
 * row to `evidenceSchema`, and a shape this cannot parse has not proven a fire
 * any more than an absent one has.
 */
function firesIn(evidence: Prisma.JsonValue | null | undefined): number {
  if (
    evidence === null ||
    typeof evidence !== 'object' ||
    Array.isArray(evidence)
  ) {
    return 0;
  }
  const fires = (evidence as Prisma.JsonObject).fires;
  return typeof fires === 'number' && Number.isFinite(fires) && fires > 0
    ? fires
    : 0;
}

/**
 * The candidate key a rule is known by on a machine: `matcher.id`, not the cuid.
 *
 * The ledger is keyed by this string and not by the foreign key, which is
 * the whole reason a rule can inherit fires it did not have to be present for.
 * A machine files `rm-recursive` from the day the hook ships; the row somebody
 * authors a week later carries the same key, and `ingestFires` back-fills
 * `guardrailId` only for fires that arrive after it exists. Counting the FK
 * would read zero for exactly the rules the drafter generates out of history.
 */
function matcherKey(matcher: unknown): string {
  if (
    matcher === null ||
    typeof matcher !== 'object' ||
    Array.isArray(matcher)
  ) {
    return '';
  }
  const id = (matcher as Record<string, unknown>).id;
  return typeof id === 'string' ? id : '';
}

/** What a promotion stamps onto a rule that earned its rung by being watched. */
interface ObservedEvidence extends Prisma.JsonObject {
  fires: number;
  sessions: number;
  window: string;
  sampledAt: string;
}

/**
 * A key-order-independent rendering of a JSON value, to decide whether an
 * incoming matcher is actually different from the stored one.
 *
 * Postgres hands `jsonb` back in its own key order, so `JSON.stringify` on the
 * two sides disagrees for equal values, and that decides whether a rule's
 * evidence is thrown away.
 *
 * Array order stays significant. `argv` is positional, and treating a
 * reordering of `flags` as a change is the conservative direction: it costs a
 * re-promotion, where the other direction keeps a count that measures a
 * predicate the rule does not have.
 */
function canonicalJson(value: unknown): string {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === 'object') {
      return Object.fromEntries(
        Object.entries(node as Record<string, unknown>)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, walk(v)])
      );
    }
    return node;
  };
  return JSON.stringify(walk(value));
}

interface ListGuardrailsOptions {
  mode?: GuardrailMode;
  spaceId?: string;
  conventionId?: string;
  readableSpaceIds: string[];
}

interface ListFiresOptions {
  candidateKey?: string;
  since?: Date;
  limit?: number;
  readableSpaceIds: string[];
}

/**
 * One fire as a machine reports it. Deliberately carries no path: the CLI
 * ledger never stores the raw command, and `argv` is reduced to a
 * `targetClass` bucket and an arity before it leaves the laptop.
 */
export interface IncomingFire {
  candidateKey: string;
  mode: GuardrailMode;
  program: string;
  via: string;
  targetClass?: string | null;
  operandCount?: number;
  sessionId?: string | null;
  fireId?: string;
  firedAt: Date;
  /** The machine's own weaker mode for this rule, when its rule file set one. */
  localMode?: GuardrailMode;
  /** The reason a person typed for `harbor allow-once`, on that call's fire. */
  exceptionReason?: string;
  /** Harbor Guard Part 3: the host the hook ran under, when the CLI sent it. */
  agent?:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'gemini'
    | 'opencode'
    | 'antigravity';
  /** Harbor Guard Part 3: `machine.json`'s opaque id, the key of a `Machine` row. */
  machineKey?: string;
}

/** Which rule a dispute or a dry run is about, as a machine names it. */
interface RuleRef {
  candidateKey: string;
  guardrailId?: string;
}

/** One `harbor dispute`, as the machine sends it. No command field exists. */
export interface IncomingDispute extends RuleRef {
  reason: string;
  mode?: GuardrailMode;
  targetClass?: string;
  vendor?: string;
}

/** One `harbor guardrail test --share`. */
export interface IncomingDryRun extends RuleRef {
  days: number;
  matched: number;
  total: number;
}

/** What people did about one rule, read beside its fires. */
interface RuleFeedback {
  /** Calls a person let through with `harbor allow-once`, in the stats window. */
  exceptions: number;
  lastException: { reason: string; at: Date } | null;
  /** `harbor dispute` filings, all time: a dispute is open until the rule changes. */
  disputes: number;
  lastDispute: { reason: string; at: Date } | null;
  /** The newest dry run anyone shared. */
  dryRun: { matched: number; total: number; days: number; at: Date } | null;
}

const NO_FEEDBACK: RuleFeedback = {
  exceptions: 0,
  lastException: null,
  disputes: 0,
  lastDispute: null,
  dryRun: null,
};

/**
 * Which observation this payload describes, for `skipDuplicates` to collide on.
 *
 * Two populations, one column. A CLI that mints a `fireId` at fire time states
 * identity. An older CLI sends no such field, and the fallback is `md5` over
 * `sessionId`, `candidateKey` and `firedAt` (ISO spelling), the same triple the
 * `@@unique([sessionId, candidateKey, firedAt])` index used. Old rows and old
 * clients keep the idempotency they had.
 *
 * The fallback has a flaw: two fires of one candidate in the same millisecond
 * hash the same and the second is dropped. That is an undercount, so it can
 * only make a rung harder to earn than the evidence warrants, never easier.
 */
export function fireIdentity(fire: IncomingFire): string {
  if (fire.fireId) return fire.fireId;
  return createHash('md5')
    .update(
      `${fire.sessionId ?? ''}:${fire.candidateKey}:${fire.firedAt.toISOString()}`
    )
    .digest('hex');
}

export class GuardrailService extends BaseService {
  /**
   * Space-isolated: a person is never listed a guardrail filed in a Space they
   * are not in.
   */
  async list(workspaceId: string, options: ListGuardrailsOptions) {
    const { mode, spaceId, conventionId, readableSpaceIds } = options;

    const rows = await this.prisma.guardrail.findMany({
      where: {
        workspaceId,
        ...(mode ? { mode } : {}),
        ...(spaceId ? { spaceId } : {}),
        ...(conventionId ? { conventionId } : {}),
        OR: visibleScopeArms(readableSpaceIds, MULTI_TARGET),
      },
      include: {
        convention: { select: { id: true, body: true, status: true } },
        // The row says which Space a Space guardrail applies in.
        space: { select: { id: true, name: true } },
        _count: { select: { fires: true } },
      },
      orderBy: [{ mode: 'desc' }, { updatedAt: 'desc' }],
    });
    // `syncSet` sends no machine a file rule stored under the old
    // wildcard cap. The page lists it anyway, so each row says whether machines
    // receive it, by the same predicate.
    return rows.map((row) => ({
      ...row,
      servedToMachines: matcherIsBounded(row.matcher),
    }));
  }

  async getById(guardrailId: string, workspaceId: string) {
    const guardrail = await this.prisma.guardrail.findFirst({
      where: { id: guardrailId, workspaceId },
      include: {
        convention: { select: { id: true, body: true, status: true } },
        // The row says which Space a Space guardrail applies in.
        space: { select: { id: true, name: true } },
        _count: { select: { fires: true } },
      },
    });

    if (!guardrail) {
      throw new AppError('Guardrail not found', 404);
    }

    return guardrail;
  }

  async create(
    workspaceId: string,
    createdById: string,
    input: {
      title: string;
      matcher: Prisma.InputJsonValue;
      origin: GuardrailOrigin;
      scopeLevel?: ContextScopeLevel;
      spaceId?: string | null;
      conventionId?: string | null;
      evidence?: Prisma.InputJsonValue | null;
      remedy?: Prisma.InputJsonValue | null;
      /** Set only by an accepted suggestion: where it came from. */
      suggestedFrom?: Prisma.InputJsonValue | null;
    }
  ) {
    /**
     * `conventionId` is checked for TENANCY, not just shape.
     *
     * The Zod schema checks that it is a cuid; the Prisma FK checks that the
     * row EXISTS. Neither asks whose it is. Both `list` and `getById`
     * `include: { convention: { select: { id, body, status } } }`, so a curator
     * in workspace A could cite a convention id from workspace B and read that
     * convention's BODY back out of their own guardrail list. Shape plus
     * existence is not tenancy, and a foreign key is a referential guarantee
     * rather than an authorization one.
     */
    if (input.conventionId) {
      const cited = await this.prisma.convention.findFirst({
        where: { id: input.conventionId, workspaceId },
        select: { id: true },
      });
      if (!cited) {
        // 404, not 403: confirming that the id names a real row in some other
        // workspace is the leak in miniature.
        throw new AppError('Convention not found', 404);
      }
    }

    /**
     * One id, one rule, because the machine merges by that string.
     *
     * `matcher.id` is the candidate key: the hook merges the rules it carries by
     * it, field by field (`allRules`, `_guardrail.mjs`), and the fire ledger
     * counts under it. Two rows sharing one arrive on a laptop as a single rule,
     * and the merge can leave a flag refused by nothing or demand two flags at
     * once.
     *
     * Checked here and not in the database. `matcher` is `jsonb`, so the
     * constraint this deserves is a unique index over
     * `(workspaceId, (matcher->>'id'))`, which Prisma cannot express in the
     * schema. This is a read-then-write, so two simultaneous creates can both
     * pass it.
     *
     * Workspace-wide, not Space-wide. `syncSet` serves every rule the reader can
     * see, so two rules sharing an id in two different Spaces still meet on one
     * machine.
     */
    const candidateKey = matcherKey(input.matcher);
    if (candidateKey !== '') {
      const clash = await this.prisma.guardrail.findFirst({
        where: { workspaceId, matcher: { path: ['id'], equals: candidateKey } },
        select: { id: true, title: true },
      });
      if (clash) {
        throw new AppError(
          `This workspace already has a rule filed under "${candidateKey}" (${clash.title}). Machines merge rules by that key and the ledger counts fires under it, so a second one would arrive as a single rule with a single count. Edit that rule, or change what this one matches so it is filed under its own key.`,
          409
        );
      }
    }

    /**
     * A Space only at PROJECT level, the rule `readScopeTargets` reads.
     * The controller checks the caller may curate in the scope that function
     * derives, and a body naming a `spaceId` with no `scopeLevel` derives
     * WORKSPACE. Writing that `spaceId` anyway stored a row every list arm
     * shows workspace-wide (`scopeLevel: WORKSPACE`) while a machine filtered
     * it to one Space's repos: two answers to who a rule reaches, and a Space
     * nobody's permission was checked for.
     */
    const scopeLevel = input.scopeLevel ?? ContextScopeLevel.WORKSPACE;
    const spaceId =
      scopeLevel === ContextScopeLevel.PROJECT ? (input.spaceId ?? null) : null;

    // Born in OBSERVE, always. A rule reaches an enforcing mode through
    // `promote`, which is the one place the evidence and remedy gates are
    // checked. Accepting `mode` here would be a second door onto the ladder.
    return this.prisma.guardrail.create({
      data: {
        workspaceId,
        createdById,
        title: input.title,
        matcher: input.matcher,
        origin: input.origin,
        mode: GuardrailMode.OBSERVE,
        scopeLevel,
        spaceId,
        conventionId: input.conventionId ?? null,
        ...(input.evidence !== undefined && input.evidence !== null
          ? { evidence: input.evidence }
          : {}),
        ...(input.remedy !== undefined && input.remedy !== null
          ? { remedy: input.remedy }
          : {}),
        ...(input.suggestedFrom !== undefined && input.suggestedFrom !== null
          ? { suggestedFrom: input.suggestedFrom }
          : {}),
      },
    });
  }

  /**
   * "Enforce this": draft the guardrail one rule describes, for the curator to
   * edit and save through `create`. `lib/kg/guardrail-drafter.ts`.
   *
   * Writes nothing. It is one model call per click.
   *
   * Rejects only when the question itself is wrong: a rule the caller cannot
   * read (404) or one that is not active
   * (409, a guardrail citing an archived rule cites nothing anyone is served).
   */
  async draftFromConvention(args: {
    workspaceId: string;
    userId: string;
    conventionId: string;
  }): Promise<GuardrailDraftResponse> {
    const { workspaceId, conventionId } = args;

    const convention = await this.prisma.convention.findFirst({
      where: { id: conventionId, workspaceId },
      select: {
        body: true,
        status: true,
        scopeLevel: true,
        spaceId: true,
        spaceIds: true,
      },
    });
    if (!convention) throw new AppError('Convention not found', 404);
    if (convention.status !== ConventionStatus.ACTIVE) {
      throw new AppError('This rule is no longer active', 409);
    }

    const spaces = await this.ruleSpaces(workspaceId, convention);

    // Workspace-level spend, attributed to the owner, as the merge draft's is.
    const actorUserId = await resolveWorkspaceUsageActor(workspaceId);
    const draft = await draftGuardrailMatcher({
      ruleBody: convention.body,
      meter: actorUserId
        ? { workspaceId, userId: actorUserId, feature: 'guardrail_draft' }
        : undefined,
      // The rule goes out and its words come back as the title, which is
      // stored: a person named in it is masked outbound and restored after.
      pii: await workspacePii(workspaceId),
    });

    // The rule's own text whenever it fits: it already says why, and the
    // agent being refused knows what it typed. The model's sentence is for a
    // rule too long to be a title.
    const ruleTitle = titleFromRule(convention.body);
    if (draft.outcome === 'matcher') {
      return {
        outcome: 'matcher',
        conventionId,
        matcher: draft.matcher,
        title: ruleFitsAsTitle(convention.body)
          ? ruleTitle
          : (draft.title ?? ruleTitle),
        reason: draft.reason,
        spaces,
      };
    }
    return {
      outcome: draft.outcome,
      conventionId,
      matcher: null,
      title: ruleTitle,
      reason: draft.outcome === 'unbindable' ? draft.reason : null,
      spaces,
    };
  }

  /**
   * Guard rules from a sentence: the guardrails one plain sentence asks for.
   * `lib/kg/guardrail-intent-drafter.ts`.
   *
   * Writes nothing, like `draftFromConvention`: the curator ticks the rules they
   * keep and saves each through `create`, where it starts OBSERVING. One model
   * call per click, attributed to the workspace owner.
   */
  async draftFromIntent(args: {
    workspaceId: string;
    intent: string;
    refine?: GuardrailIntentRefine;
  }): Promise<GuardrailIntentDraft> {
    const { workspaceId, intent, refine } = args;
    const actorUserId = await resolveWorkspaceUsageActor(workspaceId);
    return draftGuardrailsFromIntent({
      intent,
      refine,
      meter: actorUserId
        ? { workspaceId, userId: actorUserId, feature: 'guardrail_draft' }
        : undefined,
      // The sentence goes out and its words come back as titles, which are
      // stored: a person named in it is masked outbound and restored after.
      pii: await workspacePii(workspaceId),
    });
  }

  /**
   * The Spaces a rule is filed in, by name, for the form's "Applies in" line.
   *
   * `spaceIds` is the source of truth with `spaceId` mirroring its first
   * entry, but rows written before multi-target scope carry the column and an empty
   * array (`visibleScopeArms`), so both are read. A Space that has
   * been deleted is left out rather than named.
   */
  private async ruleSpaces(
    workspaceId: string,
    rule: {
      scopeLevel: ContextScopeLevel;
      spaceId: string | null;
      spaceIds: string[];
    }
  ): Promise<GuardrailDraftSpace[]> {
    if (rule.scopeLevel !== ContextScopeLevel.PROJECT) return [];
    const ids =
      rule.spaceIds.length > 0
        ? rule.spaceIds
        : rule.spaceId
          ? [rule.spaceId]
          : [];
    if (ids.length === 0) return [];
    const found = await this.prisma.space.findMany({
      where: { id: { in: ids }, workspaceId },
      select: { id: true, name: true },
    });
    const nameOf = new Map(found.map((p) => [p.id, p.name]));
    return ids.flatMap((id) => {
      const name = nameOf.get(id);
      return name === undefined ? [] : [{ id, name }];
    });
  }

  /**
   * The ladder, and the door is open.
   *
   * No rule is refused an enforcing rung for lacking a remedy or evidence of a
   * real fire: "has it fired" cannot answer "is this matcher correct" for a rule
   * created a minute ago.
   *
   * What a caller can still be refused: `WARN`, below, because it is not a rung
   * any machine implements. Anything a person wants to refuse in their own
   * workspace, they may refuse.
   *
   * The ledger is read only to record. A rule authored in the browser has no
   * replay behind it, so `evidence` is stamped from what the machines have
   * drained, and the row remembers what was known at the moment somebody armed
   * it. It never overwrites what is already there: a replay's 37 is not replaced
   * by this workspace's live 3. The ledger is consulted only where the row
   * claims nothing.
   */
  async promote(
    guardrailId: string,
    workspaceId: string,
    promotedById: string,
    mode: GuardrailMode,
    /**
     * The Spaces this promoter can read. **Filtered for the same reason
     * `stats` and `listFires` are**: the count that unlocks the rung has to be
     * the count under the rule on their page. A promoter who cannot see a Space
     * must not have its fires argued at them, or the button unlocks on evidence
     * they are not allowed to look at.
     */
    readableSpaceIds: string[] = []
  ) {
    /**
     * WARN is not a rung. It would render as a third state and do nothing: the
     * hook's `modeOf` answers block or observe. Refused here as well as at the
     * route, because a rule that reached WARN would be enforcing by this
     * service's own reckoning and yet excluded from `syncSet`: armed in the
     * database, absent from every machine.
     */
    if (mode === GuardrailMode.WARN) {
      throw new AppError(
        'Warning is not a mode a rule can be moved to. It was never implemented on the machine, and a rule set to it refused nothing. Use observe, hold or block.',
        422
      );
    }

    const guardrail = await this.getById(guardrailId, workspaceId);

    /** Filled only when the ROW claims nothing and the LEDGER does. */
    let observed: ObservedEvidence | null = null;

    if (mode !== GuardrailMode.OBSERVE) {
      /**
       * Nothing here refuses: no evidence, evidence claiming zero fires and no
       * remedy are all allowed. A matcher that is too narrow is harmless (it
       * catches nothing), while one that is too broad refuses ordinary work and
       * banks its evidence quickly precisely because it is too broad, so an
       * evidence gate would block the wrong mistake.
       *
       * The evidence lookup decides nothing. It records what this workspace had
       * actually seen at the moment somebody armed the rule, alongside
       * `promotedAt` and `promotedById`, so the row says what was known.
       *
       * Consulted only where the row claims nothing: a replay's 37 is not
       * overwritten by this workspace's live 3.
       */
      if (firesIn(guardrail.evidence) < 1) {
        observed = await this.observedEvidence(
          matcherKey(guardrail.matcher),
          workspaceId,
          readableSpaceIds,
          guardrail.matcherChangedAt
        );
      }
    }

    /**
     * Armed only if the matcher is still the one
     * the evidence above was counted under. An edit that lands in between
     * clears `evidence` and moves `matcherChangedAt`; writing over it would arm
     * the new pattern on fires only the old one ever caught, which is the
     * re-arm `update()` exists to prevent. Zero rows means the rule changed
     * under the promoter, who should look at it again.
     */
    const armed = await this.prisma.guardrail.updateMany({
      where: {
        id: guardrailId,
        workspaceId,
        matcherChangedAt: guardrail.matcherChangedAt,
      },
      data: {
        mode,
        /**
         * Stamped in the same update that arms the rule, not before it.
         * A two-step "record the evidence, then promote" leaves a rule carrying
         * evidence for an arming that never happened when the second step
         * fails. One statement, one outcome: "here is what we knew when this
         * was armed".
         */
        ...(observed === null ? {} : { evidence: observed }),
        // Cleared on the way back down, so "who decided this may refuse
        // commands" never points at someone who since revoked that decision.
        promotedById: mode === GuardrailMode.OBSERVE ? null : promotedById,
        promotedAt: mode === GuardrailMode.OBSERVE ? null : new Date(),
      },
    });
    if (armed.count === 0) {
      throw new AppError(
        "This rule's pattern was changed while you were setting its mode. Check the new pattern, then set the mode again.",
        409
      );
    }
    return this.getById(guardrailId, workspaceId);
  }

  /**
   * What this workspace has actually watched a candidate do.
   *
   * Keyed by `matcher.id`, the same string `stats()` groups by, so the number
   * that unlocks the rung and the number rendered under the rule cannot
   * disagree.
   *
   * `sessions` is a distinct count and it earns the extra query. Thirty fires
   * from one runaway loop and thirty fires across thirty developers are the same
   * number and not the same evidence.
   *
   * Returns `null` for nothing seen
   */
  private async observedEvidence(
    candidateKey: string,
    workspaceId: string,
    readableSpaceIds: string[],
    /**
     * The watermark. Editing a matcher nulls the evidence, but the ledger is
     * keyed by `matcher.id` and that string survives an edit, so counting from
     * zero would re-arm a rule instantly on fires recorded under the pattern it
     * replaced. `null` means never edited, which counts everything.
     */
    matcherChangedAt: Date | null = null
  ): Promise<ObservedEvidence | null> {
    if (candidateKey === '') return null;

    const where = {
      workspaceId,
      candidateKey,
      // A fire filed against no Space is workspace-wide; one filed into a Space
      // follows that Space's reach. Identical to `listFires` and `stats`.
      OR: [{ spaceId: null }, { spaceId: { in: readableSpaceIds } }],
      ...(matcherChangedAt ? { firedAt: { gte: matcherChangedAt } } : {}),
    };

    const [fires, sessions, earliest] = await Promise.all([
      this.prisma.guardrailFire.count({ where }),
      this.prisma.guardrailFire.findMany({
        where,
        select: { sessionId: true },
        distinct: ['sessionId'],
      }),
      this.prisma.guardrailFire.findFirst({
        where,
        orderBy: { firedAt: 'asc' },
        select: { firedAt: true },
      }),
    ]);

    if (fires < 1) return null;

    return {
      fires,
      sessions: sessions.length,
      // Says where the number came from, since `evidence` can also be a replay
      // over transcripts.
      window: earliest
        ? `observed since ${earliest.firedAt.toISOString().slice(0, 10)}`
        : 'observed',
      sampledAt: new Date().toISOString(),
    };
  }

  /**
   * The set a machine has to carry. This is the enforcing set's payload and it is
   * the reason `@@index([workspaceId, mode])` exists.
   *
   * OBSERVE rules ship too. A rule's fires are the evidence that promotes it, so
   * a rule that never reaches a machine never fires, never accumulates evidence,
   * and can never leave observe.
   *
   * Not every mode: WARN is excluded by name rather than by an inequality,
   * because a rung this machine cannot act on must never arrive.
   *
   * Space rows go only to a machine that said it can scope them (`spaces`, the
   * `?spaces=1` a 0.5.12 CLI sends). An older machine drops `spaceId` on the
   * way to disk and applies every rule in every repo, so a Space's rule sent to
   * it would refuse the command in another Space's repos. It gets the workspace
   * rows alone: refusing less on an old machine beats refusing in the wrong repo.
   *
   * A Space's rows go only to the people who can read that Space, the reach
   * /guardrails has. A person who joins a workspace is in no Space, General
   * included, so a Space's guardrail reaches them only once someone adds them to
   * that Space.
   *
   * `spaceId` is sent only for a PROJECT-level row, so the machine and the
   * list arms read one answer to who a rule reaches (`create`).
   */
  async syncSet(
    workspaceId: string,
    readableSpaceIds: string[],
    options: { spaces?: boolean } = {}
  ) {
    const rows = await this.prisma.guardrail.findMany({
      where: {
        workspaceId,
        // A CLI that predates HOLD drops a HOLD row (`toMachineRules`), so it
        // refuses less, never more.
        mode: {
          in: [GuardrailMode.BLOCK, GuardrailMode.HOLD, GuardrailMode.OBSERVE],
        },
        ...(options.spaces
          ? { OR: visibleScopeArms(readableSpaceIds, MULTI_TARGET) }
          : { scopeLevel: ContextScopeLevel.WORKSPACE }),
      },
      select: {
        id: true,
        title: true,
        matcher: true,
        mode: true,
        remedy: true,
        scopeLevel: true,
        spaceId: true,
        // The count travels with the rule rather than being re-derived on the
        // machine, which has no ledger for sessions on other machines. It is the
        // workspace's fires, not this repo's, so the refusal names the rule and
        // claims no count. Evidence is optional at every rung: `reasonFor` on the
        // machine treats `seen` as nullable and drops the count, not the
        // sentence.
        evidence: true,
      },
    });
    // A file rule stored under the old wildcard cap of ten can take an
    // older machine's hook past its time limit, which drops every block rule's
    // decision with it. Such a row stays on the page and goes to no machine.
    return rows
      .filter((row) => matcherIsBounded(row.matcher))
      .map(({ scopeLevel, spaceId, ...row }) => ({
        ...row,
        spaceId: scopeLevel === ContextScopeLevel.PROJECT ? spaceId : null,
      }));
  }

  /**
   * Which Space each repo this person can reach is bound to, for a machine to
   * decide on its own which Space rules apply in the repo a command runs in.
   *
   * Shipped with the rules rather than looked up at hook time, for the
   * reason `syncSet` is a file: the hook may not put the network in front of a
   * Bash call. A repo absent from this list (unbound, bound workspace-wide, or
   * bound to a Space this person cannot read) runs no Space rule at all.
   *
   * Only bindings to readable Spaces, so the list names no repo of a Space
   * this person is not in. `originUrl` is stored normalised; the machine
   * normalises its own origin with the port of the same function.
   */
  async repoSpaces(
    workspaceId: string,
    readableSpaceIds: string[]
  ): Promise<RepoSpace[]> {
    const bindings = await this.prisma.repoBinding.findMany({
      where: { workspaceId, spaceId: { in: readableSpaceIds } },
      select: { originUrl: true, spaceId: true },
    });
    return bindings.flatMap((b) =>
      b.spaceId === null
        ? []
        : [
            {
              originUrl: normalizeOriginUrl(b.originUrl),
              spaceId: b.spaceId,
            },
          ]
    );
  }

  async listFires(workspaceId: string, options: ListFiresOptions) {
    const { candidateKey, since, limit = 200, readableSpaceIds } = options;

    return this.prisma.guardrailFire.findMany({
      where: {
        workspaceId,
        ...(candidateKey ? { candidateKey } : {}),
        ...(since ? { firedAt: { gte: since } } : {}),
        // A fire filed against no Space is workspace-wide and readable; one
        // filed into a Space follows that Space's reach.
        OR: [{ spaceId: null }, { spaceId: { in: readableSpaceIds } }],
      },
      orderBy: { firedAt: 'desc' },
      take: Math.min(limit, 1000),
    });
  }

  /**
   * What the page actually reads. Per-rule counts, split by the
   * bucket, because a raw fire count is the number that made `rm-recursive`
   * look like the worst rule on the list when 88% of it was scratch and build
   * output.
   *
   * Every number out of here is a FLOOR. Fires queue on disk and drain
   * later, so a machine that is offline is silent rather than zero.
   */
  async stats(workspaceId: string, readableSpaceIds: string[], since?: Date) {
    const grouped = await this.prisma.guardrailFire.groupBy({
      by: ['candidateKey', 'targetClass', 'mode'],
      where: {
        workspaceId,
        ...(since ? { firedAt: { gte: since } } : {}),
        OR: [{ spaceId: null }, { spaceId: { in: readableSpaceIds } }],
      },
      _count: { _all: true },
      /**
       * The newest fire, because a matcher edit resets what the count
       * means. The ledger is keyed by `matcher.id` and that string survives an
       * edit, so a rule's raw total can include matches its current pattern
       * never made, and the row would caption it with somebody else's evidence.
       * *Is there a fire after the edit* is
       * exactly *is `lastFiredAt` later than `matcherChangedAt`*, so this is the
       * whole answer and not a heuristic for it.
       *
       * Free: same `groupBy`, one more aggregate, no extra round trip.
       */
      _max: { firedAt: true },
    });

    const switchedOff = await this.localOverrideCounts(
      workspaceId,
      readableSpaceIds
    );
    const feedback = await this.ruleFeedback(
      workspaceId,
      readableSpaceIds,
      since
    );

    const byCandidate = new Map<
      string,
      {
        candidateKey: string;
        fires: number;
        lastFiredAt: Date | null;
        byTargetClass: Record<string, number>;
        switchedOffLocally: number;
      } & RuleFeedback
    >();

    const blank = (candidateKey: string) => ({
      candidateKey,
      fires: 0,
      lastFiredAt: null as Date | null,
      byTargetClass: {} as Record<string, number>,
      switchedOffLocally: switchedOff.get(candidateKey) ?? 0,
      ...(feedback.get(candidateKey) ?? NO_FEEDBACK),
    });

    for (const row of grouped) {
      const entry =
        byCandidate.get(row.candidateKey) ?? blank(row.candidateKey);
      entry.fires += row._count._all;
      // The groupBy splits one candidate across buckets and modes, so the
      // candidate's newest fire is the newest of its groups.
      const groupMax = row._max.firedAt;
      if (groupMax && (!entry.lastFiredAt || groupMax > entry.lastFiredAt)) {
        entry.lastFiredAt = groupMax;
      }
      const bucket = row.targetClass ?? 'unclassified';
      entry.byTargetClass[bucket] =
        (entry.byTargetClass[bucket] ?? 0) + row._count._all;
      byCandidate.set(row.candidateKey, entry);
    }
    // A rule can be disputed or dry-run before it ever fires, and the page joins
    // stats to rows by key, so those rules need a row here too.
    for (const key of feedback.keys()) {
      if (!byCandidate.has(key)) byCandidate.set(key, blank(key));
    }

    return [...byCandidate.values()].sort((a, b) => b.fires - a.fires);
  }

  /**
   * Round 6: per rule, what people did about it, keyed like `stats` by the
   * machine's name for the rule.
   *
   * Exceptions are fires and follow the fires' window and Space filter;
   * disputes and dry runs attach to a rule row, so they follow the rule's own
   * Space: a person who cannot read the rule does not see what was said about it.
   */
  private async ruleFeedback(
    workspaceId: string,
    readableSpaceIds: string[],
    since?: Date
  ): Promise<Map<string, RuleFeedback>> {
    const fireScope = {
      workspaceId,
      exceptionReason: { not: null },
      ...(since ? { firedAt: { gte: since } } : {}),
      OR: [{ spaceId: null }, { spaceId: { in: readableSpaceIds } }],
    };
    const [exceptionCounts, lastExceptions] = await Promise.all([
      this.prisma.guardrailFire.groupBy({
        by: ['candidateKey'],
        where: fireScope,
        _count: { _all: true },
      }),
      this.prisma.guardrailFire.findMany({
        where: fireScope,
        orderBy: { firedAt: 'desc' },
        distinct: ['candidateKey'],
        select: { candidateKey: true, exceptionReason: true, firedAt: true },
      }),
    ]);

    const ruleScope = {
      workspaceId,
      guardrail: { OR: visibleScopeArms(readableSpaceIds, MULTI_TARGET) },
    };
    const [disputeCounts, lastDisputes, lastDryRuns] = await Promise.all([
      this.prisma.guardrailDispute.groupBy({
        by: ['guardrailId'],
        where: ruleScope,
        _count: { _all: true },
      }),
      this.prisma.guardrailDispute.findMany({
        where: ruleScope,
        orderBy: { createdAt: 'desc' },
        distinct: ['guardrailId'],
        select: { guardrailId: true, reason: true, createdAt: true },
      }),
      this.prisma.guardrailDryRun.findMany({
        where: ruleScope,
        orderBy: { createdAt: 'desc' },
        distinct: ['guardrailId'],
        select: {
          guardrailId: true,
          matched: true,
          total: true,
          days: true,
          createdAt: true,
        },
      }),
    ]);

    // Disputes and dry runs name a row; the page keys by the machine's name.
    const ruleIds = new Set([
      ...disputeCounts.map((d) => d.guardrailId),
      ...lastDryRuns.map((d) => d.guardrailId),
    ]);
    const keyById = new Map<string, string>();
    if (ruleIds.size > 0) {
      const rules = await this.prisma.guardrail.findMany({
        where: { workspaceId, id: { in: [...ruleIds] } },
        select: { id: true, matcher: true },
      });
      for (const rule of rules) {
        const key = matcherKey(rule.matcher);
        if (key !== '') keyById.set(rule.id, key);
      }
    }

    const out = new Map<string, RuleFeedback>();
    const entry = (key: string): RuleFeedback => {
      let found = out.get(key);
      if (!found) {
        found = { ...NO_FEEDBACK };
        out.set(key, found);
      }
      return found;
    };
    for (const row of exceptionCounts) {
      entry(row.candidateKey).exceptions = row._count._all;
    }
    for (const row of lastExceptions) {
      if (row.exceptionReason === null) continue;
      entry(row.candidateKey).lastException = {
        reason: row.exceptionReason,
        at: row.firedAt,
      };
    }
    for (const row of disputeCounts) {
      const key = keyById.get(row.guardrailId);
      if (key) entry(key).disputes = row._count._all;
    }
    for (const row of lastDisputes) {
      const key = keyById.get(row.guardrailId);
      if (key)
        entry(key).lastDispute = { reason: row.reason, at: row.createdAt };
    }
    for (const row of lastDryRuns) {
      const key = keyById.get(row.guardrailId);
      if (key) {
        entry(key).dryRun = {
          matched: row.matched,
          total: row.total,
          days: row.days,
          at: row.createdAt,
        };
      }
    }
    return out;
  }

  /**
   * The rule a machine names, if this person can read it.
   *
   * **By row id when the machine has one, by key otherwise, and both must
   * agree.** A synced rule carries its row id; a rule armed only by a built-in's
   * key does not. A row id whose key is a different rule is a stale machine, not
   * a dispute about either rule, so it is refused rather than guessed at.
   *
   * A rule in a Space the person cannot read answers 404, exactly like a rule
   * that does not exist: the route must not confirm what it will not show.
   */
  private async ruleFor(
    workspaceId: string,
    readableSpaceIds: string[],
    ref: RuleRef
  ) {
    const rows = await this.prisma.guardrail.findMany({
      where: {
        workspaceId,
        ...(ref.guardrailId ? { id: ref.guardrailId } : {}),
        OR: visibleScopeArms(readableSpaceIds, MULTI_TARGET),
      },
      select: {
        id: true,
        title: true,
        matcher: true,
        scopeLevel: true,
        spaceId: true,
        createdById: true,
      },
    });
    const rule = rows.find(
      (row) => matcherKey(row.matcher) === ref.candidateKey
    );
    if (!rule) {
      throw new AppError('Guardrail not found', 404);
    }
    return rule;
  }

  /**
   * File one dispute and say who should hear about it. The caller
   * sends the notice, so this service stays free of the dispatcher.
   *
   * The person disputing is never told about their own dispute.
   */
  async createDispute(
    workspaceId: string,
    userId: string,
    readableSpaceIds: string[],
    input: IncomingDispute
  ) {
    const rule = await this.ruleFor(workspaceId, readableSpaceIds, input);
    const dispute = await this.prisma.guardrailDispute.create({
      data: {
        workspaceId,
        guardrailId: rule.id,
        userId,
        reason: collapse(input.reason).slice(0, 500),
        mode: input.mode ?? null,
        targetClass: input.targetClass ?? null,
        vendor: input.vendor ?? null,
      },
      select: { id: true, createdAt: true },
    });
    const recipients: string[] = [];
    return { dispute, rule, recipients };
  }

  /** Keep one shared dry run. Two integers and a window. */
  async shareDryRun(
    workspaceId: string,
    userId: string,
    readableSpaceIds: string[],
    input: IncomingDryRun
  ) {
    const rule = await this.ruleFor(workspaceId, readableSpaceIds, input);
    return this.prisma.guardrailDryRun.create({
      data: {
        workspaceId,
        guardrailId: rule.id,
        userId,
        days: input.days,
        matched: input.matched,
        total: input.total,
      },
      select: { id: true, createdAt: true },
    });
  }

  /**
   * Per rule, how many people's NEWEST fire in the
   * last 30 days ran under a weaker mode their own rule file set.
   *
   * Their newest, so switching it back on is seen too. A fire carries
   * `localMode` only while the override stands, so a person who removed theirs
   * stops counting at their next fire instead of for a month.
   *
   * People, not machines. A fire names its person and no machine, so two
   * laptops of one person count once. A count and never a name: the override is
   * legal, and the page exists to say a rule is not blocking everywhere.
   */
  private async localOverrideCounts(
    workspaceId: string,
    readableSpaceIds: string[]
  ): Promise<Map<string, number>> {
    const newest = await this.prisma.guardrailFire.findMany({
      where: {
        workspaceId,
        userId: { not: null },
        firedAt: { gte: new Date(Date.now() - LOCAL_OVERRIDE_WINDOW_MS) },
        OR: [{ spaceId: null }, { spaceId: { in: readableSpaceIds } }],
      },
      orderBy: { firedAt: 'desc' },
      distinct: ['candidateKey', 'userId'],
      select: { candidateKey: true, localMode: true },
    });
    const counts = new Map<string, number>();
    for (const row of newest) {
      if (row.localMode === null) continue;
      counts.set(row.candidateKey, (counts.get(row.candidateKey) ?? 0) + 1);
    }
    return counts;
  }

  /**
   * At-least-once, and therefore idempotent. The drain is a disk queue
   * flushed over a network that fails, so the same batch will arrive twice.
   * `skipDuplicates` against `@@unique([sessionId, candidateKey, firedAt])`
   * makes a retry a no-op instead of double-counting the evidence a promotion
   * decision gets argued from.
   */
  /**
   * The Space is resolved here, never passed in.
   *
   * `GuardrailFire.spaceId` is the workspace's decision, so a client-supplied
   * value would let anyone in the workspace holding `knowledge.capture` file fires into a
   * Space they do not reach, or into `null` to make them workspace-visible, in
   * the table every rule's evidence is argued from.
   *
   * `originUrl` to `RepoBinding` to `spaceId` is a different question. The
   * machine is entitled to say which repo it is (a wrong origin files fires
   * against a repo the workspace can see). It is not entitled to say which Space
   * that repo belongs to: that changes when somebody re-scopes the repo, and the
   * binding is where it lives.
   *
   * An unbound or unknown origin resolves to `null` (workspace-scoped), the
   * honest answer for a repo nobody has filed anywhere.
   */
  async ingestFires(
    workspaceId: string,
    userId: string | null,
    originUrl: string | null,
    fires: IncomingFire[]
  ): Promise<{ received: number; stored: number }> {
    if (fires.length === 0) return { received: 0, stored: 0 };

    const binding = originUrl
      ? await this.prisma.repoBinding.findUnique({
          where: {
            workspaceId_originUrl: {
              workspaceId,
              originUrl: normalizeOriginUrl(originUrl),
            },
          },
          select: { spaceId: true },
        })
      : null;
    const spaceId = binding?.spaceId ?? null;

    // Back-fill the FK where a server rule describes this candidate, so the detail
    // view can join.
    const known = await this.prisma.guardrail.findMany({
      where: { workspaceId },
      select: { id: true, matcher: true },
    });
    const idByKey = new Map<string, string>();
    for (const rule of known) {
      const key =
        rule.matcher && typeof rule.matcher === 'object' && 'id' in rule.matcher
          ? String((rule.matcher as Record<string, unknown>).id)
          : null;
      if (key) idByKey.set(key, rule.id);
    }

    /**
     * A fire for a rule this workspace never made is dropped, not stored. Older
     * CLIs upload every match of a shipped candidate with the developer's
     * session id; this keeps those out.
     *
     * `received` still counts them. Any 2xx clears the machine's queue
     * (`guardrail-drain.ts` `postWith`), so a dropped fire is never retried.
     */
    const named = fires.filter((fire) => idByKey.has(fire.candidateKey));
    if (named.length === 0) return { received: fires.length, stored: 0 };

    const result = await this.prisma.guardrailFire.createMany({
      data: named.map((fire) => ({
        workspaceId,
        spaceId,
        userId,
        candidateKey: fire.candidateKey,
        guardrailId: idByKey.get(fire.candidateKey) ?? null,
        mode: fire.mode,
        program: fire.program,
        via: fire.via,
        targetClass: fire.targetClass ?? null,
        operandCount: fire.operandCount ?? 0,
        sessionId: fire.sessionId ?? null,
        fireId: fireIdentity(fire),
        firedAt: fire.firedAt,
        localMode: fire.localMode ?? null,
        exceptionReason: fire.exceptionReason ?? null,
        agent: fire.agent ?? null,
        machineKey: fire.machineKey ?? null,
      })),
      skipDuplicates: true,
    });

    return { received: fires.length, stored: result.count };
  }

  /**
   * Edit a rule in place.
   *
   * 1. It can change the matcher of an enforcing rule. A person could reach the
   *    same state by demoting, editing and re-arming, so refusing would be a
   *    detour, not a guard. The fact it would protect is said rather than
   *    enforced: a widened matcher reaches every machine on the next sync, and
   *    the dialog says so.
   * 2. It can clear the remedy of an enforcing rule. A rule may be armed with no
   *    remedy at all, so forbidding the removal of one would enforce a property
   *    nothing else upholds.
   * 3. Changing the matcher clears the evidence, even in observe, because the
   *    count described the old predicate. That sends the rule back to the bottom
   *    of the ladder, which is the honest outcome: a rule whose matcher changed
   *    has no replay behind it.
   *
   * Editing `matcher.id` also re-keys the ledger: fires are counted under that
   * string, so history stays under the old key and the page's count starts from
   * nothing.
   */
  async update(
    guardrailId: string,
    workspaceId: string,
    input: {
      title?: string;
      matcher?: Prisma.InputJsonValue;
      remedy?: Prisma.InputJsonValue | null;
      conventionId?: string | null;
    }
  ) {
    const existing = await this.getById(guardrailId, workspaceId);

    // Mirror the create path's tenancy check. `getById` includes the cited
    // convention's body/status, so repointing `conventionId` at a convention in
    // another workspace would leak that body back on the next GET. Shape plus FK
    // existence is not tenancy - only create validated this, update did not.
    // 404, not 403 - confirming the id names a real foreign row is the leak.
    if (input.conventionId) {
      const cited = await this.prisma.convention.findFirst({
        where: { id: input.conventionId, workspaceId },
        select: { id: true },
      });
      if (!cited) {
        throw new AppError('Convention not found', 404);
      }
    }

    // Compared CANONICALLY, not with a bare `JSON.stringify`. Postgres
    // returns `jsonb` with its own key order, so a client that echoes the
    // matcher back unchanged while renaming the title would otherwise read as a
    // matcher edit, and silently lose its evidence.
    const matcherChanged =
      input.matcher !== undefined &&
      canonicalJson(input.matcher) !== canonicalJson(existing.matcher);

    /**
     * Nothing refuses a matcher edit, and the rule's mode is not read here.
     * The evidence reset below turns on whether the matcher changed and never
     * on the mode.
     */
    return this.prisma.guardrail.update({
      where: { id: guardrailId },
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.matcher !== undefined ? { matcher: input.matcher } : {}),
        ...(input.remedy !== undefined
          ? { remedy: input.remedy === null ? Prisma.DbNull : input.remedy }
          : {}),
        ...(input.conventionId !== undefined
          ? { conventionId: input.conventionId }
          : {}),
        /**
         * Both are needed. Nulling `evidence` alone is not enough, because
         * `promote()` earns evidence from the fire ledger, which is keyed by
         * `matcher.id`, which this edit does not change: the count would refill
         * from fires recorded under the pattern being replaced. The watermark is
         * where the new pattern starts counting.
         */
        ...(matcherChanged
          ? { evidence: Prisma.DbNull, matcherChangedAt: new Date() }
          : {}),
      },
    });
  }

  /**
   * Delete a rule, in any mode.
   *
   * Not gated on the mode, because deleting fails the safe way. An armed rule that disappears refuses LESS on the next
   * sync; a widened one refuses more. The surface that can undo a bad promotion
   * has to stay reachable, or the only recovery from a rule nobody can work
   * around is for everybody to switch enforcement off wholesale.
   *
   * The fires survive. `GuardrailFire.guardrailId` is `SetNull` and the
   * ledger is keyed by `candidateKey`, so "we removed it because it was noisy"
   * stays a conclusion somebody can re-check against what it actually caught.
   */
  async remove(guardrailId: string, workspaceId: string) {
    // Scoped read first, so a guardrail in another workspace answers 404 rather
    // than being deleted by id alone.
    await this.getById(guardrailId, workspaceId);
    await this.prisma.guardrail.delete({ where: { id: guardrailId } });
  }
}
