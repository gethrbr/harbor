/**
 * `setupCronJobs`: every schedule is a valid cron expression, each handler
 * runs its job (through the leader lock where the source says so), and a job
 * that throws is logged rather than escaping into node-cron.
 */
import cron from 'node-cron';

interface Scheduled {
  expression: string;
  handler: () => Promise<void>;
  options: { scheduled: boolean; timezone: string };
}

const scheduled: Scheduled[] = [];
const stopTask = jest.fn();

jest.mock('node-cron', () => {
  const actual = jest.requireActual<typeof import('node-cron')>('node-cron');
  return {
    __esModule: true,
    default: {
      validate: actual.validate,
      schedule: jest.fn(
        (
          expression: string,
          handler: () => Promise<void>,
          options: Scheduled['options']
        ) => {
          scheduled.push({ expression, handler, options });
          return { stop: stopTask };
        }
      ),
      getTasks: jest.fn(
        () =>
          new Map([
            ['a', { stop: stopTask }],
            ['b', { stop: stopTask }],
          ])
      ),
    },
  };
});

const leaderKeys: string[] = [];
jest.mock('@/lib/cron/leader-lock', () => ({
  withLeaderLock: jest.fn(
    async (key: string, _ttl: number, fn: () => Promise<void>) => {
      leaderKeys.push(key);
      await fn();
    }
  ),
}));

jest.mock('@/lib/utils/db', () => ({ prisma: { marker: 'prisma' } }));

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('@/lib/utils/logger', () => ({ __esModule: true, default: logger }));

const jobs = {
  runKnowledgeReconciliationJob: jest.fn(),
  runStagingCorroborationJob: jest.fn(),
  runContextOutboxRequeueJob: jest.fn(),
  runContextAtomReconciliationJob: jest.fn(),
  runKgPgReconcileJob: jest.fn(),
  runRecommendationDedupJob: jest.fn(),
  runCitationObservationJob: jest.fn(),
  archiveRetrievalQuerySamples: jest.fn(),
  pruneRetrievalQuerySamples: jest.fn(),
  runServeLedgerRollupJob: jest.fn(),
  pruneStaleSessionRetrievals: jest.fn(),
  runSettleConflictsJob: jest.fn(),
  runKnowledgeSourceRetryJob: jest.fn(),
  runKnowledgeSiteRecheckJob: jest.fn(),
  purgeOldHandoffs: jest.fn(),
  runKnowledgeDecayJob: jest.fn(),
  runProvisionalDecayJob: jest.fn(),
  runUnusedRuleRetirementJob: jest.fn(),
  runKgPathAnchorSweepJob: jest.fn(),
  runKgHelpKindSweepJob: jest.fn(),
  runKgRuleCardSweepJob: jest.fn(),
  runKgActionGuardSweepJob: jest.fn(),
};

jest.mock('@/jobs/knowledge-reconciliation.job', () => ({
  runKnowledgeReconciliationJob: jobs.runKnowledgeReconciliationJob,
}));
jest.mock('@/jobs/staging-corroboration.job', () => ({
  runStagingCorroborationJob: jobs.runStagingCorroborationJob,
}));
jest.mock('@/jobs/context-outbox-requeue.job', () => ({
  runContextOutboxRequeueJob: jobs.runContextOutboxRequeueJob,
}));
jest.mock('@/jobs/context-atom-reconciliation.job', () => ({
  runContextAtomReconciliationJob: jobs.runContextAtomReconciliationJob,
}));
jest.mock('@/jobs/kg-pg-reconcile.job', () => ({
  runKgPgReconcileJob: jobs.runKgPgReconcileJob,
}));
jest.mock('@/jobs/recommendation-dedup.job', () => ({
  runRecommendationDedupJob: jobs.runRecommendationDedupJob,
}));
jest.mock('@/jobs/citation-observation.job', () => ({
  runCitationObservationJob: jobs.runCitationObservationJob,
}));
jest.mock('@/services/retrieval-query-sample.service', () => ({
  archiveRetrievalQuerySamples: jobs.archiveRetrievalQuerySamples,
  pruneRetrievalQuerySamples: jobs.pruneRetrievalQuerySamples,
}));
jest.mock('@/jobs/serve-ledger-rollup.job', () => ({
  runServeLedgerRollupJob: jobs.runServeLedgerRollupJob,
}));
jest.mock('@/services/session-retrieval-log.service', () => ({
  pruneStaleSessionRetrievals: jobs.pruneStaleSessionRetrievals,
}));
jest.mock('@/jobs/settle-conflicts.job', () => ({
  runSettleConflictsJob: jobs.runSettleConflictsJob,
}));
jest.mock('@/jobs/knowledge-source-retry.job', () => ({
  runKnowledgeSourceRetryJob: jobs.runKnowledgeSourceRetryJob,
}));
jest.mock('@/jobs/knowledge-site-recheck.job', () => ({
  runKnowledgeSiteRecheckJob: jobs.runKnowledgeSiteRecheckJob,
}));
jest.mock('@/services/handoff.service', () => ({
  purgeOldHandoffs: jobs.purgeOldHandoffs,
}));
jest.mock('@/jobs/knowledge-decay.job', () => ({
  runKnowledgeDecayJob: jobs.runKnowledgeDecayJob,
}));
jest.mock('@/jobs/knowledge-provisional-decay.job', () => ({
  runProvisionalDecayJob: jobs.runProvisionalDecayJob,
}));
jest.mock('@/jobs/unused-rule-retirement.job', () => ({
  runUnusedRuleRetirementJob: jobs.runUnusedRuleRetirementJob,
}));
jest.mock('@/jobs/kg-path-anchor-sweep.job', () => ({
  runKgPathAnchorSweepJob: jobs.runKgPathAnchorSweepJob,
}));
jest.mock('@/jobs/kg-help-kind-sweep.job', () => ({
  runKgHelpKindSweepJob: jobs.runKgHelpKindSweepJob,
}));
jest.mock('@/jobs/kg-rule-card-sweep.job', () => ({
  runKgRuleCardSweepJob: jobs.runKgRuleCardSweepJob,
}));
jest.mock('@/jobs/kg-action-guard-sweep.job', () => ({
  runKgActionGuardSweepJob: jobs.runKgActionGuardSweepJob,
}));

import { setupCronJobs, stopCronJobs } from '@/jobs/setup-cron';

const LEADER_LOCKED = [
  'kg:citation-observations',
  'kg:retrieval-query-sample',
  'kg:serve-ledger-rollup',
  'job:settle-conflicts',
  'knowledge:site-recheck',
  'kg:knowledge-decay',
  'kg:provisional-decay',
  'kg:unused-rule-retirement',
  'kg:path-anchor-sweep',
  'kg:help-kind-sweep',
  'kg:rule-card-sweep',
  'kg:action-guard-sweep',
];

async function runAll(): Promise<void> {
  for (const task of scheduled) await task.handler();
}

describe('setupCronJobs', () => {
  const savedTz = process.env.TZ;

  beforeEach(() => {
    scheduled.length = 0;
    leaderKeys.length = 0;
    jest.clearAllMocks();
    for (const job of Object.values(jobs)) job.mockResolvedValue(undefined);
    jobs.archiveRetrievalQuerySamples.mockResolvedValue({
      scanned: 4,
      archived: 3,
    });
    jobs.pruneRetrievalQuerySamples.mockResolvedValue(2);
    jobs.pruneStaleSessionRetrievals.mockResolvedValue(5);
    jobs.purgeOldHandoffs.mockResolvedValue(1);
    delete process.env.TZ;
  });

  afterAll(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it('registers 22 schedules, each a valid cron expression, in UTC by default', () => {
    setupCronJobs();

    expect(scheduled).toHaveLength(22);
    for (const task of scheduled) {
      expect(cron.validate(task.expression)).toBe(true);
      expect(task.options).toEqual({ scheduled: true, timezone: 'UTC' });
    }
  });

  it('uses TZ when it is set', () => {
    process.env.TZ = 'Asia/Jerusalem';

    setupCronJobs();

    expect(new Set(scheduled.map((t) => t.options.timezone))).toEqual(
      new Set(['Asia/Jerusalem'])
    );
  });

  it('every handler runs its job exactly once', async () => {
    setupCronJobs();
    await runAll();

    for (const [name, job] of Object.entries(jobs)) {
      const expected = name === 'runKgPgReconcileJob' ? 2 : 1;
      expect({ name, calls: job.mock.calls.length }).toEqual({
        name,
        calls: expected,
      });
    }
    expect(jobs.runKgPgReconcileJob.mock.calls).toEqual([
      ['rolling'],
      ['full'],
    ]);
    expect(jobs.archiveRetrievalQuerySamples).toHaveBeenCalledWith({
      marker: 'prisma',
    });
    expect(logger.info).toHaveBeenCalledWith(
      '[CronSetup] Retrieval query sample: scanned 4, archived 3, pruned 2'
    );
    expect(logger.info).toHaveBeenCalledWith(
      '[CronSetup] Pruned 5 stale session-retrieval row(s)'
    );
    expect(logger.info).toHaveBeenCalledWith('[handoff-purge] complete', {
      deleted: 1,
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('runs the multi-pod jobs under their leader lock, each once', async () => {
    setupCronJobs();
    await runAll();

    expect([...leaderKeys].sort()).toEqual([...LEADER_LOCKED].sort());
  });

  it('logs nothing about a prune that deleted no rows', async () => {
    jobs.pruneStaleSessionRetrievals.mockResolvedValue(0);
    setupCronJobs();
    await runAll();

    const lines = logger.info.mock.calls.map((call: unknown[]) =>
      String(call[0])
    );
    expect(
      lines.some((line) => line.includes('stale session-retrieval row'))
    ).toBe(false);
  });

  it('a job that throws is logged and never escapes the handler', async () => {
    const boom = new Error('boom');
    for (const job of Object.values(jobs)) job.mockRejectedValue(boom);
    setupCronJobs();

    for (const task of scheduled) {
      await expect(task.handler()).resolves.toBeUndefined();
    }
    expect(logger.error).toHaveBeenCalledTimes(22);
    expect(logger.error).toHaveBeenCalledWith(
      '[CronSetup] Handoff purge failed:',
      { error: boom }
    );
    expect(logger.error).toHaveBeenCalledWith(
      '[CronSetup] KG PG reconcile (full) failed:',
      boom
    );
  });
});

describe('stopCronJobs', () => {
  it('stops every registered task', () => {
    stopCronJobs();

    expect(stopTask).toHaveBeenCalledTimes(2);
  });
});
