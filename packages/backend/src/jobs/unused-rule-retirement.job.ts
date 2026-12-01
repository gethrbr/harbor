/**
 * The weekly sweep that retires unused rules, for workspaces that turned the
 * setting on. All decisions live in `services/unused-rule-retirement.service.ts`
 * (which the settings preview also calls, so the preview and the sweep agree)
 * and `lib/kg/unused-rule-policy.ts`. This file loops and logs.
 *
 * It visits only workspaces with `unusedRuleRetireDays` set: the query is what
 * keeps every other workspace's rules untouched.
 *
 * Runs Sunday 05:10, after the nightly serve roll-up that advances
 * `coveredThrough`; the policy refuses to act on coverage older than two days.
 */

import { isUnusedRetireDays } from '@/lib/kg/unused-rule-policy';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { counter } from '@/lib/utils/metrics.util';
import {
  unusedRuleRetirementService,
  type UnusedSweepResult,
} from '@/services/unused-rule-retirement.service';

interface UnusedRetirementRunOptions {
  /** One clock for the whole run, so the cutoff cannot move between workspaces. */
  readonly now?: Date;
  /** Rehearse everything, write nothing, anywhere. */
  readonly dryRun?: boolean;
  /** One workspace, for the dev harness and the proof script. */
  readonly workspaceId?: string;
}

interface UnusedRetirementRunSummary {
  readonly runStart: Date;
  readonly dryRun: boolean;
  /** Workspaces with the setting on. Never the whole fleet. */
  readonly workspacesOptedIn: number;
  readonly processed: number;
  readonly failed: number;
  /**
   * Workspaces whose window is not one of the supported values. Only a direct
   * database write can cause it, so it is counted and skipped, not rounded.
   */
  readonly skippedBadWindow: number;
  readonly retired: number;
  readonly held: number;
  readonly spikeHolds: number;
  readonly notMeasured: number;
  readonly results: readonly UnusedSweepResult[];
  readonly durationMs: number;
}

export async function runUnusedRuleRetirementJob(
  opts: UnusedRetirementRunOptions = {}
): Promise<UnusedRetirementRunSummary> {
  const runStart = opts.now ?? new Date();
  const dryRun = opts.dryRun ?? false;
  const startedMs = Date.now();

  const optedIn = await prisma.workspaceAgentSettings.findMany({
    where: {
      unusedRuleRetireDays: { not: null },
      ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
    },
    select: { workspaceId: true, unusedRuleRetireDays: true },
  });

  logger.info('[UnusedRetire] Starting weekly unused-rule sweep', {
    workspacesOptedIn: optedIn.length,
    dryRun,
  });

  const results: UnusedSweepResult[] = [];
  let processed = 0;
  let failed = 0;
  let skippedBadWindow = 0;

  for (const row of optedIn) {
    const days = row.unusedRuleRetireDays;
    if (!isUnusedRetireDays(days)) {
      skippedBadWindow += 1;
      counter('kg.unused_retire.bad_window', {
        workspaceId: row.workspaceId,
        days: String(days),
      });
      logger.error('[UnusedRetire] Unsupported window in settings; skipped', {
        workspaceId: row.workspaceId,
        days,
      });
      continue;
    }

    // Per-workspace isolation: one tenant's bad data must not stop the fleet.
    try {
      const result = await unusedRuleRetirementService.sweepWorkspace(
        row.workspaceId,
        days,
        { now: runStart, dryRun }
      );
      results.push(result);
      processed += 1;
    } catch (error) {
      failed += 1;
      counter('kg.unused_retire.errors', {
        workspaceId: row.workspaceId,
        errorCode: 'job-level',
      });
      logger.error('[UnusedRetire] Per-workspace sweep failed', {
        workspaceId: row.workspaceId,
        days,
        error: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  const summary: UnusedRetirementRunSummary = {
    runStart,
    dryRun,
    workspacesOptedIn: optedIn.length,
    processed,
    failed,
    skippedBadWindow,
    retired: results.reduce((sum, r) => sum + r.retired, 0),
    held: results.reduce((sum, r) => sum + r.held, 0),
    spikeHolds: results.filter((r) => r.outcome === 'spike-hold').length,
    notMeasured: results.filter((r) => r.outcome === 'not-measured').length,
    results,
    durationMs: Date.now() - startedMs,
  };

  logger.info('[UnusedRetire] Complete', {
    ...summary,
    // The per-workspace rows are for the caller (the dev harness prints them);
    // the log line wants the totals.
    results: undefined,
  });

  // A spike hold means a workspace was not swept this week because far more
  // rules than usual qualified, which usually means something upstream broke.
  for (const result of summary.results) {
    if (result.outcome !== 'spike-hold') continue;
    logger.warn('[UnusedRetire] spike hold', {
      workspaceId: result.workspaceId,
      eligible: result.eligible,
      previousEligible: result.previousEligible,
    });
  }

  return summary;
}
