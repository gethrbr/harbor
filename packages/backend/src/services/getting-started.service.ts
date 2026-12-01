/**
 * Getting Started - is this workspace set up, and how far along?
 *
 * Two parts, and only the first one is counted. "Get Harbor working" is the
 * three things that make Harbor work for this person: the CLI signed in on
 * their machine, one agent session, one learning saved. "Go further" is
 * everything else (a written rule, an approval, more
 * repos). `doneCount` / `total` cover part one only, and that is the sidebar's
 * `n/3`.
 *
 * One endpoint rather than several composed client queries: several of these
 * signals have no frontend reader at all (`ContextEvent APPROVE`,
 * `SessionCitation`, `Machine`), and the result is read by the sidebar on every
 * route to render a badge.
 *
 * Every predicate is an existence check on an already-indexed column. Nothing
 * here counts, because nothing needs a number, and a `count` over
 * `ContextEvent` on a busy workspace is a table scan to answer a boolean.
 *
 * A mistake this file avoids:
 *
 *  1. A minted MCP token is not a connected agent. `McpConnection.lastActiveAt`
 *     is seeded at mint, so `lastActiveAt != null` is true for a token nobody
 *     ever used. `injectionCount` is incremented per call by `touchLastActive`,
 *     so it is the only field that separates "I clicked Generate" from "an
 *     agent read our knowledge".
 */

import {
  ConflictResolution,
  ContextAction,
  ConventionSource,
  ConventionStatus,
  RecommendationSourceType,
  RecommendationStatus,
} from '@prisma/client';

import { RETIRED_RECOMMENDATION_TYPES } from '@/lib/retired-recommendation-types';
import { REAL_REPO_BINDINGS } from '@/utils/origin-url';

import { BaseService } from './base.service';
import { serviceRegistry } from './service-registry';

/**
 * The steps, in the order they are rendered: part one in the order they unblock
 * each other, then part two. The edition can add steps after these anchors.
 *
 * Spaces come first, before the command: `harbor init` asks which Space a repo
 * belongs to when there are several, so a person who sets them up first lands
 * their first repo in the right one.
 *
 * `first_session` (a served MCP connection) and `install_cli` (a `Machine` row)
 * are separate steps. Completion is not stored by step id
 * (`User.preferences.gettingStarted` holds only timestamps).
 */
type CoreGettingStartedStepId =
  | 'set_up_spaces'
  | 'install_cli'
  | 'first_session'
  | 'first_learning'
  | 'bind_repo'
  | 'write_rule'
  | 'approve_learning';

export type GettingStartedStepId = CoreGettingStartedStepId;

/**
 * `working` is *Get Harbor working*, the part that is counted. `further` is
 * *Go further*, which is listed and never counted, so it never nags.
 */
export type GettingStartedPart = 'working' | 'further';

const PART_ONE: ReadonlySet<GettingStartedStepId> = new Set([
  'set_up_spaces',
  'install_cli',
  'first_session',
  'first_learning',
]);

/**
 * Three states, not two, and the third is the honest one.
 *
 * `waiting` means the step's PRECONDITION is unmet - not that the user has been
 * slow. `approve_learning` cannot complete until an agent session produces a
 * proposal, so rendering it as an outstanding to-do would blame a person for a
 * queue that is empty by construction. This is the no-made-up-numbers rule applied to a
 * checklist: a dash says we did not count this; a zero says we counted and
 * nobody used it.
 */
export type GettingStartedStepState = 'done' | 'todo' | 'waiting';

export interface GettingStartedStep {
  id: GettingStartedStepId;
  part: GettingStartedPart;
  state: GettingStartedStepState;
  /**
   * When the step completed, ISO-8601, or `null`.
   *
   * `null` on a `done` step is not a bug - it means the predicate is a
   * derived AND across rows with no single moment (`connect_source`), and the rule
   * forbids manufacturing a date we cannot stand behind. A renderer must treat
   * `null` as *"no date"*, never as *"epoch"*.
   */
  doneAt: string | null;
}

type GettingStartedRow = Omit<GettingStartedStep, 'part'>;

export interface GettingStartedState {
  steps: GettingStartedStep[];
  /** Part one only: the sidebar's `n/4`, and what latches the surface done. */
  doneCount: number;
  /** Part one only. */
  total: number;
  /**
   * The hostname of the machine this person signed in on most recently, or
   * `null` before one reported in. `install_cli` shows it when done ("Signed in
   * on <hostname>"), so the person can see WHICH laptop counted.
   */
  hostname: string | null;
}

/** ISO or null, without an `as` cast at every call site. */
function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

/**
 * When this person chose "General is enough for now" in this workspace, or
 * `null`. Read off `User.preferences.gettingStarted.spacesAcknowledged`, a map
 * keyed by workspace id, because a person in two workspaces answers the Spaces
 * question once for each.
 *
 * In the preference, not a column (no schema change). It is safe beside
 * the client's own whole-object writes of `gettingStarted`: the PATCH reaches
 * `UserService.updateUser`, which deep-merges, so a client that never heard of
 * this key cannot drop it.
 */
function spacesAcknowledgedAt(
  preferences: unknown,
  workspaceId: string
): Date | null {
  if (!isRecord(preferences)) return null;
  const gettingStarted = preferences.gettingStarted;
  if (!isRecord(gettingStarted)) return null;
  const acknowledged = gettingStarted.spacesAcknowledged;
  if (!isRecord(acknowledged)) return null;
  const value = acknowledged[workspaceId];
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The earlier of two optional dates, or `null` when neither is set. */
function earliest(
  a: Date | null | undefined,
  b: Date | null | undefined
): Date | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a < b ? a : b;
}

export class GettingStartedService extends BaseService {
  /**
   * `userId` because part one is this person's, not the workspace's. A
   * `Machine` row is keyed `(workspaceId, userId, machineKey)` and written for
   * the authenticated caller (`machine-report.controller.ts`), so "a different person's
   * laptop reported in" must not tick "Install Harbor in your repo" for the
   * person reading the list. The session and the learning follow it:
   * a different person's agent working is not this person's Harbor working. Spaces and
   * everything in Go further stay workspace-wide.
   */
  async getSteps(
    workspaceId: string,
    userId: string
  ): Promise<GettingStartedState> {
    const [
      spaces,
      reader,
      firstMachine,
      latestMachine,
      agentConnection,
      agentRule,
      agentMemory,
      ownPreference,
      boundRepos,
      approval,
      manualRule,
    ] = await Promise.all([
      // ① A second Space is the step done by building one. `Space` has no
      // archived state (a deleted Space is gone), so two rows are two Spaces.
      this.prisma.space.findMany({
        where: { workspaceId },
        select: { createdAt: true },
        orderBy: { createdAt: 'asc' },
        take: 2,
      }),
      // ① The other way to finish it: "General is enough for now", kept in
      // this person's preferences. See `spacesAcknowledgedAt`.
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { preferences: true },
      }),
      // ② The CLI signed in on this person's machine. `harbor init` posts the
      // machine report as it finishes, so this ticks minutes before the first
      // session.
      this.prisma.machine.findFirst({
        where: { workspaceId, userId },
        select: { createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      // ② The hostname the done row names. The most recent, not the first: a
      // person who moved to a new laptop should read the one in front of them.
      this.prisma.machine.findFirst({
        where: { workspaceId, userId },
        select: { hostname: true },
        orderBy: { lastSeenAt: 'desc' },
      }),
      // ③ See mistake (1) above: `injectionCount`, never `lastActiveAt`. It is
      // bumped on every authenticated proxy call and `harbor init` makes none
      // with the agent's token, so above zero is, in practice, a session's
      // recall. `harbor doctor`'s loop-metrics read is such a call but is marked
      // `countsAsUse: false`. This person's connections only (`touchLastActive`
      // bumps the caller's own row).
      this.prisma.mcpConnection.findFirst({
        where: {
          workspaceId,
          userId,
          revokedAt: null,
          injectionCount: { gt: 0 },
        },
        select: { createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      // ④ A learning this person's AGENT saved, live in Knowledge. Every kind
      // `harbor_record_learning` takes, traced through the capture path:
      //  - CONVENTION, PATTERN and GOTCHA stage a chunk, fan out to a
      //    Recommendation stamped `sourceType: CHAT` (`capture-origin.ts`) with
      //    the capturer as `originatorId`, and the approve core, auto or
      //    human, writes a `Convention` carrying that `recommendationId`.
      //  - FACT takes the same road to a `Fact` instead
      //    (`autoPromoteLearning` → `approveFact`).
      //  - PREFERENCE never stages: it is kept straight into this person's
      //    `PersonalPreference` (`staging.controller.ts` `keepPreferenceFor`),
      //    and Knowledge lists it under Your preferences.
      // The atom's own `source` cannot say "agent": every approved proposal,
      // a connector's too, is `CORRECTION`. `ASK` (the in-app agent) and
      // `SLACK` proposals are deliberately not counted.
      this.prisma.convention.findFirst({
        where: {
          workspaceId,
          status: { not: ConventionStatus.ARCHIVED },
          recommendation: {
            is: {
              sourceType: RecommendationSourceType.CHAT,
              originatorId: userId,
            },
          },
        },
        select: { createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.fact.findFirst({
        where: {
          workspaceId,
          status: { not: ConventionStatus.ARCHIVED },
          recommendation: {
            is: {
              sourceType: RecommendationSourceType.CHAT,
              originatorId: userId,
            },
          },
        },
        select: { createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      // The table has no origin column, so a preference the in-app agent
      // kept (`agent.service.ts`) counts too. It is still this person's agent
      // saving what it learned, which is the sentence the step says.
      this.prisma.personalPreference.findFirst({
        where: { workspaceId, userId },
        select: { createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
      // ⑥ "Your OTHER repos": the SECOND binding is the step. `harbor init`
      // binds the repo it runs in, so the first binding is part one's work and
      // ticking this on it would say "done" to someone with one repo on. Any
      // binding counts, Space or not: a bound repo is on either way. The
      // reserved "work outside a repo" row does not: it is a setting, not a repo.
      this.prisma.repoBinding.findMany({
        where: { workspaceId, ...REAL_REPO_BINDINGS },
        select: { createdAt: true },
        orderBy: { createdAt: 'asc' },
        take: 2,
      }),
      // ⑩ The audit row, not the entity. `ContextEvent APPROVE` is appended
      // inside the approve TRANSACTION (`recommendation.service.ts`), so it
      // cannot under-count. Its `CREATE` sibling is fire-and-forget and can,
      // which is why ⑧ below queries the entity instead.
      this.prisma.contextEvent.findFirst({
        where: { workspaceId, action: ContextAction.APPROVE },
        select: { occurredAt: true },
        orderBy: { occurredAt: 'asc' },
      }),
      // ⑧ A rule a human typed. `MANUAL` is what the hand-authoring path sets;
      // everything the pipeline produces is EXTRACTED / CORRECTION / IMPORTED.
      this.prisma.convention.findFirst({
        where: {
          workspaceId,
          source: ConventionSource.MANUAL,
          status: { not: ConventionStatus.ARCHIVED },
        },
        select: { createdAt: true },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    const spacesDoneAt = earliest(
      spaces[1]?.createdAt,
      spacesAcknowledgedAt(reader?.preferences, workspaceId)
    );
    const learningDoneAt = earliest(
      earliest(agentRule?.createdAt, agentMemory?.createdAt),
      ownPreference?.createdAt
    );
    const secondRepo = boundRepos[1];
    const rows: Array<GettingStartedRow & { id: CoreGettingStartedStepId }> = [
      {
        id: 'set_up_spaces',
        state: spacesDoneAt ? 'done' : 'todo',
        doneAt: iso(spacesDoneAt),
      },
      {
        id: 'install_cli',
        state: firstMachine ? 'done' : 'todo',
        doneAt: iso(firstMachine?.createdAt),
      },
      {
        id: 'first_session',
        state: agentConnection ? 'done' : 'todo',
        doneAt: iso(agentConnection?.createdAt),
      },
      {
        id: 'first_learning',
        state: learningDoneAt ? 'done' : 'todo',
        doneAt: iso(learningDoneAt),
      },
      {
        id: 'bind_repo',
        state: secondRepo ? 'done' : 'todo',
        doneAt: iso(secondRepo?.createdAt),
      },
      {
        id: 'write_rule',
        state: manualRule ? 'done' : 'todo',
        doneAt: iso(manualRule?.createdAt),
      },
      {
        id: 'approve_learning',
        state: approval ? 'done' : 'todo',
        doneAt: iso(approval?.occurredAt),
      },
    ];
    const steps = rows.map(
      (row): GettingStartedStep => ({
        ...row,
        part: PART_ONE.has(row.id) ? 'working' : 'further',
      })
    );

    // ⑩'s `waiting` arm costs five more lookups, so it is only asked when the
    // step is still open: an established workspace pays nothing for a question
    // it has already answered. Same shape as `first-run.ts`'s `looksCold` gate.
    if (!approval) {
      const hasQueue = await this.hasSomethingToReview(workspaceId);
      if (!hasQueue) {
        const step = steps.find((s) => s.id === 'approve_learning');
        if (step) step.state = 'waiting';
      }
    }

    const partOne = steps.filter((step) => step.part === 'working');
    return {
      steps,
      doneCount: partOne.filter((step) => step.state === 'done').length,
      total: partOne.length,
      hostname: latestMachine?.hostname ?? null,
    };
  }

  /**
   * "General is enough for now": this person's answer to the Spaces step, in
   * this workspace. Returns the checklist as it reads after the write, so the
   * page can show the tick without a second round trip.
   *
   * Through `UserService.updateUser`, whose preferences write is a deep
   * merge: only this one key is sent, and `firstSeenAt`, `completedIn` and
   * every other workspace's answer are left as they are.
   */
  async acknowledgeSpaces(
    workspaceId: string,
    userId: string
  ): Promise<GettingStartedState> {
    await serviceRegistry.getUserService().updateUser(userId, {
      preferences: {
        gettingStarted: {
          spacesAcknowledged: { [workspaceId]: new Date().toISOString() },
        },
      },
    });
    return this.getSteps(workspaceId, userId);
  }

  /**
   * Is anything waiting for a human call in `/review`?
   *
   * All five queues, matching `lib/api/context-inbox-count.ts`. Under-counting
   * would show "nothing has arrived yet" over a queue that has something in it,
   * telling the user to wait when the product is asking them to act. Over-counting
   * merely shows a to-do a click early.
   *
   * Unlike the badge this does not subtract the reviewer's deferred decisions:
   * the question is "has anything ever been proposed", and a 10-second undo
   * window cannot change that answer.
   */
  private async hasSomethingToReview(workspaceId: string): Promise<boolean> {
    const [rec, convention, memory, conflict] = await Promise.all([
      this.prisma.recommendation.findFirst({
        where: {
          workspaceId,
          status: RecommendationStatus.PENDING,
          type: { notIn: RETIRED_RECOMMENDATION_TYPES },
        },
        select: { id: true },
      }),
      this.prisma.convention.findFirst({
        where: { workspaceId, status: ConventionStatus.DRAFT },
        select: { id: true },
      }),
      this.prisma.fact.findFirst({
        where: { workspaceId, status: ConventionStatus.DRAFT },
        select: { id: true },
      }),
      this.prisma.atomConflict.findFirst({
        where: { workspaceId, resolution: ConflictResolution.ROUTED },
        select: { id: true },
      }),
    ]);

    return !!(rec || convention || memory || conflict);
  }
}
