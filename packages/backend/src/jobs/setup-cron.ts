import cron from 'node-cron';

import { withLeaderLock } from '@/lib/cron/leader-lock';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';

/**
 * Sets up and starts all cron jobs. Call it once when the application starts.
 *
 * Every handler below iterates every workspace (`findMany` with no tenant
 * filter). That suits a maintenance sweep, so a new registration here must be
 * safe to run against all workspaces, not just one.
 */
export function setupCronJobs(): void {
  logger.info('[CronSetup] Initializing cron jobs...');

  // Knowledge-graph nightly reconciliation - every night at 04:15 UTC.
  // concurrency: idempotent - converges the graph toward a target state, so a
  // concurrent second run repeats work rather than corrupting any.
  cron.schedule(
    '15 4 * * *',
    async () => {
      try {
        const { runKnowledgeReconciliationJob } =
          await import('./knowledge-reconciliation.job');
        await runKnowledgeReconciliationJob();
      } catch (error) {
        logger.error('[CronSetup] Knowledge reconciliation job failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Knowledge reconciliation job scheduled: 15 4 * * * (nightly 04:15, ${process.env.TZ || 'UTC'})`
  );

  // Chat-staging corroboration + 30-day sweep, daily at 04:30 UTC. Runs
  // after the knowledge-graph reconciliation (04:15) so it sees the latest
  // atom set.
  // concurrency: idempotent; re-corroborates from current state and converges.
  cron.schedule(
    '30 4 * * *',
    async () => {
      try {
        const { runStagingCorroborationJob } =
          await import('./staging-corroboration.job');
        await runStagingCorroborationJob();
      } catch (error) {
        logger.error('[CronSetup] Staging corroboration job failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Staging corroboration cron scheduled: 30 4 * * * (daily 04:30, ${process.env.TZ || 'UTC'})`
  );

  // Outbox dead-letter requeue + unembedded-atom sweep - nightly at 04:40 UTC.
  // The 04:45 reconciliation below cannot cover this: its not-exists check reads a
  // revoke row's kind and not its status, so a failed revoke reads to it as
  // "already enqueued" and is never re-enqueued. This is the only job that
  // moves a failed row.
  // concurrency: idempotent - the requeue re-checks FAILED in its predicate,
  // the sweep re-checks under the manifest CAS.
  cron.schedule(
    '40 4 * * *',
    async () => {
      try {
        const { runContextOutboxRequeueJob } =
          await import('./context-outbox-requeue.job');
        await runContextOutboxRequeueJob();
      } catch (error) {
        logger.error('[CronSetup] Context outbox requeue job failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Context outbox requeue scheduled: 40 4 * * * (nightly 04:40, ${process.env.TZ || 'UTC'})`
  );

  // Context-atom status reconciliation - nightly at 04:45 UTC. Belt-and-
  // suspenders for the durable outbox: enqueues REVOKE rows for any ARCHIVED
  // Convention / Skill / Fact whose KG hook never reached the queue.
  // concurrency: idempotent - converges context atoms toward current state.
  cron.schedule(
    '45 4 * * *',
    async () => {
      try {
        const { runContextAtomReconciliationJob } =
          await import('./context-atom-reconciliation.job');
        await runContextAtomReconciliationJob();
      } catch (error) {
        logger.error(
          '[CronSetup] Context atom reconciliation job failed:',
          error
        );
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Context atom reconciliation scheduled: 45 4 * * * (nightly 04:45, ${process.env.TZ || 'UTC'})`
  );

  // KG dual-write durability backstop: rolling store→kg_atoms reconcile,
  // hourly at :25. HEADs each workspace manifest and only re-spaces the ones
  // whose ETag moved (workspace-scope atoms), so a quiet fleet is one HEAD each.
  // concurrency: idempotent; upserts `kgReconcileState`, a repeat converges.
  cron.schedule(
    '25 * * * *',
    async () => {
      try {
        const { runKgPgReconcileJob } = await import('./kg-pg-reconcile.job');
        await runKgPgReconcileJob('rolling');
      } catch (error) {
        logger.error('[CronSetup] KG PG reconcile (rolling) failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] KG PG reconcile (rolling) scheduled: 25 * * * * (hourly, ${process.env.TZ || 'UTC'})`
  );

  // KG dual-write durability backstop: full nightly store→kg_atoms
  // reconcile at 05:05 (after the 04:15 to 04:55 KG hygiene jobs). Reconciles
  // every workspace including space manifests regardless of watermark: the
  // catch-all that restores an out-of-band-deleted row.
  // concurrency: idempotent; same full-sweep convergence as the rolling arm.
  cron.schedule(
    '5 5 * * *',
    async () => {
      try {
        const { runKgPgReconcileJob } = await import('./kg-pg-reconcile.job');
        await runKgPgReconcileJob('full');
      } catch (error) {
        logger.error('[CronSetup] KG PG reconcile (full) failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] KG PG reconcile (full) scheduled: 5 5 * * * (nightly 05:05, ${process.env.TZ || 'UTC'})`
  );

  // Recommendation emergence dedup - nightly at 04:50 UTC. Collapses
  // racing emergence-born duplicates per (workspace, type, bodyHash).
  // concurrency: row-claim - `collapseGroup` claims its group with a
  // `status: PENDING` predicate inside the transaction, which is what keeps the
  // non-idempotent `uniqueUserCount` increment from firing twice.
  cron.schedule(
    '50 4 * * *',
    async () => {
      try {
        const { runRecommendationDedupJob } =
          await import('./recommendation-dedup.job');
        await runRecommendationDedupJob();
      } catch (error) {
        logger.error('[CronSetup] Recommendation dedup job failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Recommendation dedup scheduled: 50 4 * * * (nightly 04:50, ${process.env.TZ || 'UTC'})`
  );

  // Join citations to the queries that produced them, nightly at 04:35 UTC.
  // Must run before the 04:55 prune below, the only deleter of
  // `session_retrieval_logs`: a row pruned before the join is lost.
  cron.schedule(
    '35 4 * * *',
    async () => {
      try {
        await withLeaderLock(
          'kg:citation-observations',
          10 * 60 * 1000,
          async () => {
            const { runCitationObservationJob } =
              await import('./citation-observation.job');
            await runCitationObservationJob();
          }
        );
      } catch (error) {
        logger.error('[CronSetup] Citation observation job failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Citation observation join scheduled: 35 4 * * * (nightly 04:35, before the 04:55 prune, ${process.env.TZ || 'UTC'})`
  );

  // Archive the retrieval query sample nightly at 04:50 UTC.
  //
  // It must run before the 04:55 prune below, which is the only deleter of
  // `session_retrieval_logs`; this job is the only thing that copies a row out
  // before it goes.
  //
  // It runs daily against a 7-day lookback: the copy is idempotent on the
  // source row's id, so a missed night is picked up by the next run.
  //
  // Leader-locked: identical idempotent writes on every instance.
  cron.schedule(
    '50 4 * * *',
    async () => {
      try {
        await withLeaderLock(
          'kg:retrieval-query-sample',
          10 * 60 * 1000,
          async () => {
            const { archiveRetrievalQuerySamples, pruneRetrievalQuerySamples } =
              await import('@/services/retrieval-query-sample.service');
            const { scanned, archived } =
              await archiveRetrievalQuerySamples(prisma);
            // The sample has its own retention, separate from the source's. A
            // durable copy with no expiry would bypass the source's retention.
            const pruned = await pruneRetrievalQuerySamples(prisma);
            logger.info(
              `[CronSetup] Retrieval query sample: scanned ${scanned}, archived ${archived}, pruned ${pruned}`
            );
          }
        );
      } catch (error) {
        logger.error('[CronSetup] Retrieval query sample job failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Retrieval query sample scheduled: 50 4 * * * (nightly 04:50, before the 04:55 prune, ${process.env.TZ || 'UTC'})`
  );

  // Roll the night's serves up into the per-rule clocks at 04:52 UTC.
  //
  // It runs after the 04:50 archive above, because it reads that archive for
  // anything older than the live table's 7 days. It runs before the 04:55
  // prune below, which is the live table's only cleanup, so the two do not
  // contend for the same rows.
  //
  // Leader-locked: the writes are an idempotent monotone max, so a second
  // instance would be harmless, but the reads are not free.
  cron.schedule(
    '52 4 * * *',
    async () => {
      try {
        await withLeaderLock(
          'kg:serve-ledger-rollup',
          15 * 60 * 1000,
          async () => {
            const { runServeLedgerRollupJob } =
              await import('./serve-ledger-rollup.job');
            await runServeLedgerRollupJob();
          }
        );
      } catch (error) {
        logger.error('[CronSetup] Serve ledger roll-up failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Serve ledger roll-up scheduled: 52 4 * * * (nightly 04:52, after the 04:50 archive and before the 04:55 prune, ${process.env.TZ || 'UTC'})`
  );

  // Prune session-retrieval-log rows nightly at 04:55 UTC.
  //
  // Closing a session stamps `drainedAt` rather than deleting its rows: they
  // are the session's numbering ledger and citation index, and deleting them
  // mid-life would re-issue `#1` for a second atom. So this job is the only
  // thing that deletes them. The 7-day floor is far past any live session.
  // concurrency: idempotent - `deleteMany` by predicate; a repeat deletes nothing.
  cron.schedule(
    '55 4 * * *',
    async () => {
      try {
        const { pruneStaleSessionRetrievals } =
          await import('@/services/session-retrieval-log.service');
        const deleted = await pruneStaleSessionRetrievals(prisma);
        if (deleted > 0) {
          logger.info(
            `[CronSetup] Pruned ${deleted} stale session-retrieval row(s)`
          );
        }
      } catch (error) {
        logger.error('[CronSetup] Session-retrieval prune failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Session-retrieval prune scheduled: 55 4 * * * (nightly 04:55, ${process.env.TZ || 'UTC'})`
  );

  // Conflicts settle themselves: hourly at :15, leader-locked, the newer rule
  // wins with Restore and its holds re-read. Runs ahead of the 14:00 nudge, so
  // the nudge sees fewer rows.
  cron.schedule(
    '15 * * * *',
    async () => {
      try {
        await withLeaderLock(
          'job:settle-conflicts',
          10 * 60 * 1000,
          async () => {
            const { runSettleConflictsJob } =
              await import('./settle-conflicts.job');
            await runSettleConflictsJob();
          }
        );
      } catch (error) {
        logger.error('[CronSetup] Settle-conflicts job failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    '[CronSetup] Settle-conflicts scheduled: 15 * * * * (hourly at :15)'
  );

  // Knowledge-source extraction retry sweep - every minute. Re-runs sources
  // whose extraction failed and whose backoff has elapsed; once a source
  // exhausts its retry budget the owner is notified and auto-retry stops.
  // The query is indexed (status, nextRetryAt) and returns zero rows on the
  // common path, so a 1-minute cadence is cheap and matches the 1-minute floor
  // of the backoff schedule.
  // concurrency: row-claim - the sweep claims rows `FOR UPDATE SKIP LOCKED`, so
  // multi-pod overlap never double-processes a source.
  cron.schedule(
    '* * * * *',
    async () => {
      try {
        const { runKnowledgeSourceRetryJob } =
          await import('./knowledge-source-retry.job');
        await runKnowledgeSourceRetryJob();
      } catch (error) {
        logger.error('[CronSetup] Knowledge-source retry sweep failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Knowledge-source retry sweep scheduled: * * * * * (every minute, ${process.env.TZ || 'UTC'})`
  );

  // Imported-site re-check, daily at 03:35 UTC.
  // Every site added with "Every page under this address" is read
  // again; unchanged pages cost no model call, changed ones are re-synced, new
  // ones under the address are added. Leader-locked: two instances would both
  // add a site's new pages. The lease covers a slow day of many sites.
  cron.schedule(
    '35 3 * * *',
    async () => {
      try {
        await withLeaderLock(
          'knowledge:site-recheck',
          60 * 60 * 1000,
          async () => {
            const { runKnowledgeSiteRecheckJob } =
              await import('./knowledge-site-recheck.job');
            await runKnowledgeSiteRecheckJob();
          }
        );
      } catch (error) {
        logger.error('[CronSetup] Knowledge site re-check failed:', { error });
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Knowledge site re-check scheduled: 35 3 * * * (leader-locked, ${process.env.TZ || 'UTC'})`
  );

  // Harbor Handoffs purge, nightly at 05:20 UTC. Deletes handoffs 90 days
  // after they were written, picked or not: a note about half-done work is status, and status
  // that old is only somebody's unfinished thinking kept for no one.
  // concurrency: idempotent - `deleteMany` by age; a second run matches nothing.
  cron.schedule(
    '20 5 * * *',
    async () => {
      try {
        const { purgeOldHandoffs } = await import('@/services/handoff.service');
        const deleted = await purgeOldHandoffs();
        logger.info('[handoff-purge] complete', { deleted });
      } catch (error) {
        logger.error('[CronSetup] Handoff purge failed:', { error });
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Handoff purge scheduled: 20 5 * * * (nightly 05:20, ${process.env.TZ || 'UTC'})`
  );

  // Knowledge-graph confidence decay - weekly, Sunday 03:45 UTC.
  // Leader-locked so a multi-pod deploy runs the pass once per week, not
  // once per pod (concurrent runs widen every KG-mutation race window).
  cron.schedule(
    '45 3 * * 0',
    async () => {
      try {
        await withLeaderLock('kg:knowledge-decay', 30 * 60 * 1000, async () => {
          const { runKnowledgeDecayJob } =
            await import('./knowledge-decay.job');
          await runKnowledgeDecayJob();
        });
      } catch (error) {
        logger.error('[CronSetup] Knowledge decay job failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Knowledge decay job scheduled: 45 3 * * 0 (weekly Sun 03:45, ${process.env.TZ || 'UTC'})`
  );

  // Provisional-decay for unproven auto-inserted shared conventions (Tier B/C).
  // Weekly, Sunday 04:00 UTC, staggered 15m after the confidence-decay pass
  // above so the two weekly KG passes don't overlap.
  // Off unless `KG_PROVISIONAL_DECAY=on`: the job says why.
  // Leader-locked (multi-pod safe): one weekly pass, not one per pod. The
  // per-workspace archive is self-guarding regardless, but a single runner keeps
  // the drift-guard window from being reopened concurrently on every pod.
  cron.schedule(
    '0 4 * * 0',
    async () => {
      try {
        await withLeaderLock(
          'kg:provisional-decay',
          30 * 60 * 1000,
          async () => {
            const { runProvisionalDecayJob } =
              await import('./knowledge-provisional-decay.job');
            await runProvisionalDecayJob();
          }
        );
      } catch (error) {
        logger.error('[CronSetup] Provisional decay job failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Provisional decay job scheduled: 0 4 * * 0 (weekly Sun 04:00, ${process.env.TZ || 'UTC'})`
  );

  // Retire rules no agent received, weekly on Sunday at 05:10 UTC, only in
  // workspaces that turned the setting on. Other workspaces are not
  // iterated at all.
  //
  // The slot follows the nightly chain (04:50 archive, 04:52 serve-ledger
  // roll-up, 04:55 prune). The roll-up advances `coveredThrough`, and this sweep
  // refuses to act on a window older than 2 days, so running after it means it
  // reads a fresh coverage claim.
  //
  // Leader-locked for correctness, not just efficiency. The per-row archive is
  // a conditional write, so a second pod cannot double-archive a rule, but the
  // per-run cap is counted per process: two pods sweeping at once would retire
  // up to twice the cap.
  cron.schedule(
    '10 5 * * 0',
    async () => {
      try {
        await withLeaderLock(
          'kg:unused-rule-retirement',
          30 * 60 * 1000,
          async () => {
            const { runUnusedRuleRetirementJob } =
              await import('./unused-rule-retirement.job');
            await runUnusedRuleRetirementJob();
          }
        );
      } catch (error) {
        logger.error('[CronSetup] Unused-rule retirement job failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] Unused-rule retirement scheduled: 10 5 * * 0 (weekly Sun 05:10, after the nightly serve roll-up, ${process.env.TZ || 'UTC'})`
  );

  // KG path-anchor sweep, hourly at :40. Derives the
  // file patterns a rule's text names, so the pull hook can hand the rule to an
  // agent the moment it touches such a file. No model call; a fully anchored
  // workspace costs one indexed query.
  cron.schedule(
    '40 * * * *',
    async () => {
      try {
        await withLeaderLock(
          'kg:path-anchor-sweep',
          30 * 60 * 1000,
          async () => {
            const { runKgPathAnchorSweepJob } =
              await import('./kg-path-anchor-sweep.job');
            await runKgPathAnchorSweepJob();
          }
        );
      } catch (error) {
        logger.error('[CronSetup] KG path-anchor sweep failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );
  logger.info(
    `[CronSetup] KG path-anchor sweep scheduled: 40 * * * * (hourly, leader-locked, ${process.env.TZ || 'UTC'})`
  );

  // KG help-kind sweep, hourly at :25. Labels live rules
  // and facts with no help kind yet, so the hook can keep process advice and
  // style out of its ranked slots. A labelled workspace costs one indexed
  // query; a backlog drains `HELP_KIND_SWEEP_LIMIT` atoms per workspace a run.
  cron.schedule(
    '25 * * * *',
    async () => {
      try {
        await withLeaderLock('kg:help-kind-sweep', 30 * 60 * 1000, async () => {
          const { runKgHelpKindSweepJob } =
            await import('./kg-help-kind-sweep.job');
          await runKgHelpKindSweepJob();
        });
      } catch (error) {
        logger.error('[CronSetup] KG help-kind sweep failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] KG help-kind sweep scheduled: 25 * * * * (hourly, leader-locked, ${process.env.TZ || 'UTC'})`
  );

  // KG rule-card sweep, hourly at :35. Writes
  // each live rule a card saying when it applies, which the reader reads
  // before the body. A carded workspace
  // costs one indexed query; a backlog drains `RULE_CARD_SWEEP_LIMIT` rules
  // per workspace a run.
  cron.schedule(
    '35 * * * *',
    async () => {
      try {
        await withLeaderLock('kg:rule-card-sweep', 30 * 60 * 1000, async () => {
          const { runKgRuleCardSweepJob } =
            await import('./kg-rule-card-sweep.job');
          await runKgRuleCardSweepJob();
        });
      } catch (error) {
        logger.error('[CronSetup] KG rule-card sweep failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] KG rule-card sweep scheduled: 35 * * * * (hourly, leader-locked, ${process.env.TZ || 'UTC'})`
  );

  // KG action-guard sweep, hourly at :45.
  // Labels each live rule with the agent actions it governs, which
  // `GET /context/action-rules` serves at the command that takes the action. A
  // labelled workspace costs one indexed query; a backlog drains
  // `ACTION_GUARD_SWEEP_LIMIT` rules per workspace a run.
  cron.schedule(
    '45 * * * *',
    async () => {
      try {
        await withLeaderLock(
          'kg:action-guard-sweep',
          30 * 60 * 1000,
          async () => {
            const { runKgActionGuardSweepJob } =
              await import('./kg-action-guard-sweep.job');
            await runKgActionGuardSweepJob();
          }
        );
      } catch (error) {
        logger.error('[CronSetup] KG action-guard sweep failed:', error);
      }
    },
    {
      scheduled: true,
      timezone: process.env.TZ || 'UTC',
    }
  );

  logger.info(
    `[CronSetup] KG action-guard sweep scheduled: 45 * * * * (hourly, leader-locked, ${process.env.TZ || 'UTC'})`
  );
}

/**
 * Graceful shutdown handler
 */
export function stopCronJobs(): void {
  logger.info('[CronSetup] Stopping cron jobs...');
  cron.getTasks().forEach((task) => task.stop());
  logger.info('[CronSetup] All cron jobs stopped');
}
