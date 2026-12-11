/**
 * The sweeps the cron runs, on fakes of the database and the services: which
 * workspaces or Spaces each one visits, what it adds up, and that one failing
 * workspace never stops the rest.
 */
const queryRaw = jest.fn();
const findManySettings = jest.fn();
const findManySpaces = jest.fn();
const updateManySources = jest.fn();
const prismaFake = {
  $queryRaw: (...a: unknown[]) => queryRaw(...a),
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      $queryRaw: (...a: unknown[]) => queryRaw(...a),
      knowledgeSource: {
        updateMany: (...a: unknown[]) => updateManySources(...a),
      },
    }),
  workspaceAgentSettings: {
    findMany: (...a: unknown[]) => findManySettings(...a),
  },
  space: { findMany: (...a: unknown[]) => findManySpaces(...a) },
};
jest.mock('@/lib/utils/db', () => ({ prisma: prismaFake }));

const kg = {
  labelWorkspacePathAnchors: jest.fn(),
  labelWorkspaceActionGuards: jest.fn(),
  runDecayForSpace: jest.fn(),
};
const sources = { triggerExtraction: jest.fn() };
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getKnowledgeGraphService: () => kg,
    getKnowledgeSourceService: () => sources,
  },
}));

const sweepWorkspace = jest.fn();
jest.mock('@/services/unused-rule-retirement.service', () => ({
  unusedRuleRetirementService: {
    sweepWorkspace: (...a: unknown[]) => sweepWorkspace(...a),
  },
}));

const rollUpServeLedger = jest.fn();
jest.mock('@/services/serve-ledger.service', () => ({
  rollUpServeLedger: (...a: unknown[]) => rollUpServeLedger(...a),
}));

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.mock('@/lib/utils/logger', () => ({ __esModule: true, default: logger }));

import { runKgActionGuardSweepJob } from '@/jobs/kg-action-guard-sweep.job';
import { runKgPathAnchorSweepJob } from '@/jobs/kg-path-anchor-sweep.job';
import { runKnowledgeDecayJob } from '@/jobs/knowledge-decay.job';
import { runKnowledgeSourceRetryJob } from '@/jobs/knowledge-source-retry.job';
import { runServeLedgerRollupJob } from '@/jobs/serve-ledger-rollup.job';
import { runUnusedRuleRetirementJob } from '@/jobs/unused-rule-retirement.job';

beforeEach(() => {
  jest.clearAllMocks();
});

describe('runKgPathAnchorSweepJob', () => {
  it('labels each workspace with unanchored rules and adds up the counts', async () => {
    queryRaw.mockResolvedValue([
      { workspaceId: 'w1' },
      { workspaceId: 'w2' },
      { workspaceId: 'w3' },
    ]);
    kg.labelWorkspacePathAnchors
      .mockResolvedValueOnce({ anchored: 4, withPaths: 2 })
      .mockRejectedValueOnce(new Error('store down'))
      .mockResolvedValueOnce({ anchored: 1, withPaths: 1 });

    const summary = await runKgPathAnchorSweepJob();

    expect(summary).toMatchObject({
      workspacesWithWork: 3,
      workspacesFailed: 1,
      totalAnchored: 5,
      totalWithPaths: 3,
    });
    expect(
      kg.labelWorkspacePathAnchors.mock.calls.map((c: [string]) => c[0])
    ).toEqual(['w1', 'w2', 'w3']);
  });

  it('logs nothing when no workspace needs work', async () => {
    queryRaw.mockResolvedValue([]);

    const summary = await runKgPathAnchorSweepJob();

    expect(summary.workspacesWithWork).toBe(0);
    expect(logger.info).not.toHaveBeenCalled();
  });
});

describe('runKgActionGuardSweepJob', () => {
  it('labels each workspace and counts a failure without stopping', async () => {
    queryRaw.mockResolvedValue([{ workspaceId: 'w1' }, { workspaceId: 'w2' }]);
    kg.labelWorkspaceActionGuards
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ labelled: 6 });

    const summary = await runKgActionGuardSweepJob();

    expect(summary).toMatchObject({
      workspacesWithWork: 2,
      workspacesFailed: 1,
      totalLabelled: 6,
    });
  });
});

describe('runKnowledgeDecayJob', () => {
  it('decays every Space and adds up what it decayed and pruned', async () => {
    findManySpaces.mockResolvedValue([
      { id: 's1', workspaceId: 'w1' },
      { id: 's2', workspaceId: 'w1' },
      { id: 's3', workspaceId: 'w2' },
    ]);
    kg.runDecayForSpace
      .mockResolvedValueOnce({ decayed: 3, pruned: 1 })
      .mockRejectedValueOnce(new Error('lock lost'))
      .mockResolvedValueOnce({ decayed: 2, pruned: 0 });

    const result = await runKnowledgeDecayJob();

    expect(result).toEqual({
      spacesProcessed: 2,
      spacesSkipped: 1,
      totalDecayed: 5,
      totalPruned: 1,
    });
    expect(kg.runDecayForSpace).toHaveBeenCalledWith({
      workspaceId: 'w2',
      spaceId: 's3',
    });
  });
});

describe('runUnusedRuleRetirementJob', () => {
  it('sweeps only opted-in workspaces with a supported window, and totals the outcomes', async () => {
    findManySettings.mockResolvedValue([
      { workspaceId: 'w60', unusedRuleRetireDays: 60 },
      { workspaceId: 'wBad', unusedRuleRetireDays: 45 },
      { workspaceId: 'w90', unusedRuleRetireDays: 90 },
      { workspaceId: 'wFail', unusedRuleRetireDays: 180 },
    ]);
    sweepWorkspace.mockImplementation(async (workspaceId: string) => {
      if (workspaceId === 'wFail') throw new Error('sweep failed');
      if (workspaceId === 'w60')
        return {
          workspaceId,
          retired: 3,
          held: 1,
          outcome: 'retired',
          eligible: 4,
        };
      return {
        workspaceId,
        retired: 0,
        held: 0,
        outcome: 'spike-hold',
        eligible: 40,
        previousEligible: 2,
      };
    });
    const now = new Date('2026-12-13T05:10:00Z');

    const summary = await runUnusedRuleRetirementJob({ now, dryRun: true });

    expect(summary).toMatchObject({
      dryRun: true,
      workspacesOptedIn: 4,
      processed: 2,
      failed: 1,
      skippedBadWindow: 1,
      retired: 3,
      held: 1,
      spikeHolds: 1,
      notMeasured: 0,
    });
    expect(sweepWorkspace).toHaveBeenCalledWith('w60', 60, {
      now,
      dryRun: true,
    });
    expect(sweepWorkspace).not.toHaveBeenCalledWith(
      'wBad',
      expect.anything(),
      expect.anything()
    );
    expect(logger.warn).toHaveBeenCalledWith('[UnusedRetire] spike hold', {
      workspaceId: 'w90',
      eligible: 40,
      previousEligible: 2,
    });
  });

  it('narrows to one workspace when asked', async () => {
    findManySettings.mockResolvedValue([]);

    const summary = await runUnusedRuleRetirementJob({ workspaceId: 'w-only' });

    expect(findManySettings).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ workspaceId: 'w-only' }),
      })
    );
    expect(summary.dryRun).toBe(false);
  });
});

describe('runKnowledgeSourceRetryJob', () => {
  it('claims due sources with a lease, retries each, and counts the outcomes', async () => {
    queryRaw.mockResolvedValue([
      { id: 'src-1', workspaceId: 'w1' },
      { id: 'src-2', workspaceId: 'w1' },
    ]);
    sources.triggerExtraction
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('model down'));
    const now = new Date('2026-12-11T10:00:00Z');

    const summary = await runKnowledgeSourceRetryJob(now);

    expect(summary).toMatchObject({
      claimed: 2,
      succeeded: 1,
      failedAgain: 1,
      deferred: 0,
    });
    const update = updateManySources.mock.calls[0][0] as {
      where: unknown;
      data: { nextRetryAt: Date };
    };
    expect(update.where).toEqual({ id: { in: ['src-1', 'src-2'] } });
    expect(update.data.nextRetryAt.getTime()).toBeGreaterThan(now.getTime());
  });

  it('does nothing when no source is due', async () => {
    queryRaw.mockResolvedValue([]);

    const summary = await runKnowledgeSourceRetryJob();

    expect(summary.claimed).toBe(0);
    expect(updateManySources).not.toHaveBeenCalled();
    expect(sources.triggerExtraction).not.toHaveBeenCalled();
  });
});

describe('runServeLedgerRollupJob', () => {
  it('logs the clocks it advanced and each workspace not yet steady', async () => {
    rollUpServeLedger.mockResolvedValue({
      captureOff: false,
      conventionsAdvanced: 4,
      memoriesAdvanced: 2,
      spacesAdvanced: 1,
      processed: 2,
      failed: 1,
      results: [
        {
          workspaceId: 'w1',
          state: 'steady',
          trackingSince: new Date('2026-01-01T00:00:00Z'),
        },
        {
          workspaceId: 'w2',
          state: 'warming',
          trackingSince: new Date('2026-12-01T00:00:00Z'),
        },
      ],
    });

    const summary = await runServeLedgerRollupJob();

    expect(summary?.processed).toBe(2);
    expect(logger.info).toHaveBeenCalledWith(
      '[ServeLedger] 4 rule(s), 2 memory clock(s) and 1 Space clock(s) advanced across 2 workspace(s), 1 failed'
    );
    expect(logger.info).toHaveBeenCalledWith(
      '[ServeLedger] w2: warming, tracking from 2026-12-01T00:00:00.000Z'
    );
  });

  it('returns quietly when capture is off', async () => {
    rollUpServeLedger.mockResolvedValue({ captureOff: true, results: [] });

    const summary = await runServeLedgerRollupJob({});

    expect(summary).toEqual({ captureOff: true, results: [] });
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('answers null and logs when the roll-up throws', async () => {
    rollUpServeLedger.mockRejectedValue(new Error('db gone'));

    expect(await runServeLedgerRollupJob()).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      '[ServeLedger] roll-up failed:',
      expect.any(Error)
    );
  });
});
