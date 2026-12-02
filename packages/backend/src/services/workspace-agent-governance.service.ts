import { type PrismaClient, WorkspaceAgentSettings } from '@prisma/client';

import {
  MALFORMED_MODE_FALLBACK,
  isKgAutoMode,
  KgAutoMode,
} from '@/lib/kg/qualify-learning';
import {
  UNUSED_RETIRE_DAY_OPTIONS,
  isUnusedRetireDays,
} from '@/lib/kg/unused-rule-policy';
import { isUniqueViolation } from '@/lib/utils/prisma-error.util';
import { AppError } from '@/middleware/error-handler';

import { BaseService } from './base.service';

/**
 * The settings row plus the one thing on it that is an id rather than a fact a
 * person can read.
 *
 * Whoever turns on the statistical retirement kind does it with their name on
 * it, so the governance tab shows who set the policy, as the receipt on every
 * archived rule does.
 */
interface AgentSettingsWithAuthor extends WorkspaceAgentSettings {
  /** Display name, or the email, or null when the account is gone. */
  unusedRuleRetireSetByName: string | null;
}

export class WorkspaceAgentGovernanceService extends BaseService {
  /**
   * Get or create workspace agent settings (lazy init with upsert).
   *
   * The row, with nothing resolved on top of it. Its caller,
   * `getCaptureSettings`, runs on every capture and wants no display name. See
   * {@link readSettings}.
   */
  async getOrCreateSettings(
    workspaceId: string
  ): Promise<WorkspaceAgentSettings> {
    try {
      return await this.prisma.workspaceAgentSettings.upsert({
        where: { workspaceId },
        create: { workspaceId },
        update: {},
      });
    } catch (err) {
      // Two first reads at once (a rules import captures in parallel on a new
      // workspace) both try the create, and the loser hits the unique key. The
      // row it wanted now exists, so read it.
      if (!isUniqueViolation(err)) throw err;
      return this.prisma.workspaceAgentSettings.findUniqueOrThrow({
        where: { workspaceId },
      });
    }
  }

  /**
   * The same row, plus the policy author's name, for the one surface that
   * renders it. Separate from {@link getOrCreateSettings} so the extra
   * `user.findUnique` stays off the agent-dispatch path.
   */
  async readSettings(workspaceId: string): Promise<AgentSettingsWithAuthor> {
    const settings = await this.getOrCreateSettings(workspaceId);
    return {
      ...settings,
      unusedRuleRetireSetByName: await this.retirePolicyAuthorName(
        settings.unusedRuleRetireSetById
      ),
    };
  }

  /**
   * Who set the retirement policy, as a person rather than an id.
   *
   * No FK on the column, deliberately: a deleted user must not cascade a
   * workspace's governance setting away. So this lookup can legitimately miss,
   * and it returns `null` rather than inventing a name, exactly as the
   * receipt's own attribution clause does when the same lookup misses.
   */
  private async retirePolicyAuthorName(
    userId: string | null
  ): Promise<string | null> {
    if (!userId) return null;
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { name: true, email: true },
    });
    return user?.name ?? user?.email ?? null;
  }

  /**
   * Update workspace agent settings.
   */
  async updateSettings(
    workspaceId: string,
    data: Partial<
      Pick<
        WorkspaceAgentSettings,
        | 'reviewPolicy'
        | 'kgAutoMode'
        | 'learnFromCorrections'
        | 'unusedRuleRetireDays'
        | 'unusedRuleRetireExemptKinds'
      >
    >,
    // Who is asking. Optional so a signature change does not break callers;
    // the retirement policy is the one field that needs a name.
    actorUserId?: string
  ): Promise<AgentSettingsWithAuthor> {
    /*
     * One transaction, because the stamp is a read-compare-write: two people
     * saving at once could both read "Never" and the receipt would credit
     * whoever's request landed last, or leave a live policy attributed to nobody.
     */
    const saved = await this.prisma.$transaction(async (tx) => {
      const write = await this.withRetirePolicyStamp(
        workspaceId,
        data,
        actorUserId,
        tx
      );

      return tx.workspaceAgentSettings.upsert({
        where: { workspaceId },
        create: { workspaceId, ...write },
        update: write,
      });
    });

    /*
     * The same shape `readSettings` returns, because the client types the
     * response as that shape. Resolved after the transaction, so the name is read
     * from what was committed: this save can change who the author is.
     */
    return {
      ...saved,
      unusedRuleRetireSetByName: await this.retirePolicyAuthorName(
        saved.unusedRuleRetireSetById
      ),
    };
  }

  /**
   * Stamp `unusedRuleRetireSetById` / `SetAt` only when the retirement policy
   * actually moves. The actor and timestamp are written in the same update that
   * changes the setting, and cleared together when it returns to its inert
   * state, so a workspace back on "Never" keeps no name on a policy that is off.
   *
   * A no-op save must not re-stamp: every Save sends the whole form, so without
   * the equality check the receipt would name whoever last opened Settings.
   */
  private async withRetirePolicyStamp(
    workspaceId: string,
    data: Partial<WorkspaceAgentSettings>,
    actorUserId: string | undefined,
    tx: Pick<PrismaClient, 'workspaceAgentSettings'>
  ): Promise<Partial<WorkspaceAgentSettings>> {
    if (!('unusedRuleRetireDays' in data)) return data;

    const next = data.unusedRuleRetireDays ?? null;
    if (next !== null && !isUnusedRetireDays(next)) {
      // The request schema already refuses this. The guard is here because the
      // sweep reads the column and archives rules on it, so a value nobody
      // designed a window for must not reach the table by any route.
      throw new AppError(
        `Unsupported retirement window: ${next}. Allowed: ${UNUSED_RETIRE_DAY_OPTIONS.join(', ')}.`,
        400
      );
    }

    /*
     * Turning it on without a name is refused rather than stored as NULL: a live
     * archiving policy nobody is on the hook for is what the receipt's
     * attribution forbids. Turning it off clears both columns, so an anonymous
     * caller may always switch it off.
     */
    if (next !== null && !actorUserId) {
      throw new AppError(
        'Turning on unused-rule retirement requires an actor: the receipt names who set the policy.',
        400
      );
    }

    const current = await tx.workspaceAgentSettings.findUnique({
      where: { workspaceId },
      select: { unusedRuleRetireDays: true },
    });

    if ((current?.unusedRuleRetireDays ?? null) === next) return data;

    return {
      ...data,
      unusedRuleRetireSetById: next === null ? null : actorUserId,
      unusedRuleRetireSetAt: next === null ? null : new Date(),
    };
  }

  /**
   * What the capture paths read: the workspace's review policy and capture
   * mode. There is no per-person `kgAutoMode`: the workspace's
   * `kgAutoModeCeiling` is the only mode that decides anything.
   */
  async getCaptureSettings(workspaceId: string): Promise<{
    reviewPolicy: string;
    kgAutoModeCeiling: KgAutoMode;
  }> {
    const settings = await this.getOrCreateSettings(workspaceId);
    return {
      reviewPolicy: settings.reviewPolicy,
      // The workspace mode. Authoritative for every tier (see
      // `decideAutoInsert`).
      kgAutoModeCeiling: isKgAutoMode(settings.kgAutoMode)
        ? settings.kgAutoMode
        : MALFORMED_MODE_FALLBACK,
    };
  }
}
