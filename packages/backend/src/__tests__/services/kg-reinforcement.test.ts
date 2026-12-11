/**
 * What use does to an atom: completion credit and decay, the outcome ledger,
 * the positive-only bumps, the retrieval touch, review catches, and the live
 * atom reads. Runs on a real folder store and a real Postgres workspace.
 */

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { ContextOutboxKind, KGEventType } from '@prisma/client';

import { prisma } from '@/lib/utils/db';

import {
  addRule,
  addRun,
  makeKgHarness,
  spaceAtom,
  wsAtom,
  type KgHarness,
} from './kg-test-harness';

let h: KgHarness;

beforeEach(async () => {
  h = await makeKgHarness('reinforce');
});

afterEach(async () => {
  await h.cleanup();
});

async function contentTags(id: string): Promise<string[]> {
  const atom = await wsAtom(h, id);
  return ((atom?.tags as string[]) ?? []).filter(
    (tag) => !tag.startsWith('scope:')
  );
}

describe('reinforceFromCompletion', () => {
  it('does nothing with no injected atoms or no usable tags', async () => {
    const id = await addRule(
      h,
      'c1',
      'Use zod schemas to validate request bodies'
    );
    const before = await wsAtom(h, id);
    await h.kg.reinforceFromCompletion({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      injectedAtomIds: [],
      completionTags: ['zod'],
    });
    await h.kg.reinforceFromCompletion({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      injectedAtomIds: [id],
      completionTags: ['!!!', ''],
    });
    expect((await wsAtom(h, id))?.confidence).toBe(before?.confidence);
  });

  it('credits an overlapping rule, decays an unrelated one, links the task and graduates a provisional rule', async () => {
    const used = await addRule(
      h,
      'used',
      'Validate request bodies with zod schemas',
      {
        autoProvisional: true,
      }
    );
    const ignored = await addRule(
      h,
      'ignored',
      'Prefer tabs over spaces in makefiles',
      { category: 'SECURITY' }
    );
    const tags = await contentTags(used);
    const runId = await addRun(h, 'r1', 'Added zod validation', [
      'src/api/body.ts',
    ]);

    const usedBefore = (await wsAtom(h, used))?.confidence as number;
    const ignoredBefore = (await wsAtom(h, ignored))?.confidence as number;
    const runBefore = (await spaceAtom(h, runId))?.confidence as number;

    await h.kg.reinforceFromCompletion({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      injectedAtomIds: [used, ignored, runId, 'ka_conv_unknown'],
      completionTags: tags,
      taskAtomId: runId,
      prisma,
    });

    const usedAfter = await wsAtom(h, used);
    expect(usedAfter?.confidence).toBeCloseTo(
      Math.min(0.95, usedBefore + 0.05)
    );
    expect(usedAfter?.autoProvisional).toBe(false);
    expect(usedAfter?.lastReinforcedAt).toEqual(expect.any(String));
    expect(usedAfter?.edges).toEqual([
      expect.objectContaining({ type: 'applied-to', targetId: runId }),
    ]);
    expect((await wsAtom(h, ignored))?.confidence).toBeCloseTo(
      Math.max(0.3, ignoredBefore - 0.02)
    );

    // The run names zod too, so it is credited and linked to the rules it used.
    const runAfter = await spaceAtom(h, runId);
    expect(runAfter?.confidence).toBeCloseTo(runBefore + 0.05);
    expect(runAfter?.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'applied-in', targetId: used }),
      ])
    );

    const outbox = await prisma.contextOutboxEvent.findMany({
      where: {
        workspaceId: h.workspaceId,
        kind: ContextOutboxKind.CONVENTION_GRADUATE,
      },
    });
    expect(outbox.map((row) => row.payload)).toEqual([
      { conventionId: 'used', workspaceId: h.workspaceId },
    ]);
    const events = await prisma.kGEvent.findMany({
      where: {
        workspaceId: h.workspaceId,
        type: { in: [KGEventType.INJECTION, KGEventType.REINFORCEMENT] },
      },
    });
    expect(
      events.map((event) => `${event.type}:${event.atomId}`).sort()
    ).toEqual(
      [
        `INJECTION:${ignored}`,
        `INJECTION:${used}`,
        `REINFORCEMENT:${used}`,
      ].sort()
    );
  });

  it('adds applied-in edges on a run that matches the completion', async () => {
    const rule = await addRule(
      h,
      'r',
      'Run the migrations before seeding data'
    );
    const runId = await addRun(h, 'run2', 'Seeded billing data', [
      'db/seed.ts',
    ]);
    const runTags = ((await spaceAtom(h, runId))?.tags as string[]) ?? [];
    const strayId = await addRun(h, 'stray', 'Tuned kafka consumers', [
      'infra/queue.yaml',
    ]);
    const strayBefore = (await spaceAtom(h, strayId))?.confidence as number;
    await h.kg.reinforceFromCompletion({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      injectedAtomIds: [rule, runId, strayId],
      completionTags: runTags,
    });
    const run = await spaceAtom(h, runId);
    const stray = await spaceAtom(h, strayId);
    expect(stray?.confidence).toBeCloseTo(Math.max(0.3, strayBefore - 0.02));
    expect(run?.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'applied-in', targetId: rule }),
      ])
    );
    expect(run?.lastReinforcedAt).toEqual(expect.any(String));
  });
});

describe('applyOutcomeLedger', () => {
  afterEach(() => {
    delete process.env.KG_OUTCOME_LEDGER_ENABLED;
  });

  it('records the outcome on workspace and space atoms', async () => {
    const rule = await addRule(
      h,
      'led',
      'Keep handlers thin and push logic down'
    );
    const runId = await addRun(h, 'lr', 'Moved logic out of handlers', [
      'src/h.ts',
    ]);
    await h.kg.applyOutcomeLedger({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      injectedAtomIds: [rule, runId],
      polarity: 'win',
      taskClass: 'refactor',
    });
    expect((await wsAtom(h, rule))?.ledger).toBeDefined();
    expect((await spaceAtom(h, runId))?.ledger).toBeDefined();
  });

  it('is off when the flag says false, and a no-op with no atoms', async () => {
    const rule = await addRule(
      h,
      'off',
      'Keep handlers thin and push logic down'
    );
    process.env.KG_OUTCOME_LEDGER_ENABLED = 'false';
    await h.kg.applyOutcomeLedger({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      injectedAtomIds: [rule],
      polarity: 'win',
      taskClass: 'refactor',
    });
    expect((await wsAtom(h, rule))?.ledger).toBeUndefined();
    delete process.env.KG_OUTCOME_LEDGER_ENABLED;
    await h.kg.applyOutcomeLedger({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      injectedAtomIds: [],
      polarity: 'win',
      taskClass: 'refactor',
    });
    expect((await wsAtom(h, rule))?.ledger).toBeUndefined();
  });
});

describe('positive reinforcement', () => {
  afterEach(() => {
    delete process.env.KG_SESSION_CAPTURE_ENABLED;
  });

  it('bumps used atoms in both scopes and leaves always-on rules alone', async () => {
    const rule = await addRule(h, 'pos', 'Name branches after the ticket id');
    const always = await addRule(h, 'always', 'Never force push to master', {
      alwaysInject: true,
    });
    const runId = await addRun(h, 'pr', 'Renamed branches', ['scripts/b.sh']);
    const before = (await wsAtom(h, rule))?.confidence as number;
    const alwaysBefore = await wsAtom(h, always);
    const runBefore = (await spaceAtom(h, runId))?.confidence as number;

    await h.kg.reinforceFromSessionUsage({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      atomIds: [rule, always, runId],
    });

    expect((await wsAtom(h, rule))?.confidence).toBeGreaterThan(before);
    expect((await wsAtom(h, always))?.confidence).toBe(
      alwaysBefore?.confidence
    );
    expect((await spaceAtom(h, runId))?.confidence).toBeGreaterThan(runBefore);
  });

  it('is off when the session flag says false', async () => {
    const rule = await addRule(h, 'flag', 'Name branches after the ticket id');
    const before = (await wsAtom(h, rule))?.confidence;
    process.env.KG_SESSION_CAPTURE_ENABLED = 'false';
    await h.kg.reinforceFromSessionUsage({
      workspaceId: h.workspaceId,
      atomIds: [rule],
    });
    expect((await wsAtom(h, rule))?.confidence).toBe(before);
  });

  it('reinforces a restated rule from a capture, workspace only without a space', async () => {
    const rule = await addRule(h, 'dedupe', 'Squash commits before merging');
    const before = (await wsAtom(h, rule))?.confidence as number;
    await h.kg.reinforceFromCaptureDedupe({
      workspaceId: h.workspaceId,
      atomIds: [rule],
    });
    expect((await wsAtom(h, rule))?.confidence).toBeGreaterThan(before);
    await h.kg.reinforceFromCaptureDedupe({
      workspaceId: h.workspaceId,
      atomIds: [],
    });
  });
});

describe('recordSuccessfulInjection', () => {
  it('stamps the serve clock once per window in each scope', async () => {
    const rule = await addRule(h, 'inj', 'Document every public endpoint');
    const runId = await addRun(h, 'ir', 'Documented endpoints', [
      'docs/api.md',
    ]);
    await h.kg.recordSuccessfulInjection({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      atomIds: [rule, runId],
    });
    const first = await wsAtom(h, rule);
    expect(first?.lastServedAt).toEqual(expect.any(String));
    expect((await spaceAtom(h, runId))?.lastServedAt).toEqual(
      expect.any(String)
    );

    // A second serve inside the window writes nothing new.
    await h.kg.recordSuccessfulInjection({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      atomIds: [rule],
    });
    expect((await wsAtom(h, rule))?.lastServedAt).toBe(first?.lastServedAt);
    await h.kg.recordSuccessfulInjection({
      workspaceId: h.workspaceId,
      atomIds: [],
    });
  });

  it('touches confidence when the last touch is outside the window', () => {
    const now = Date.now();
    const old = new Date(now - 60 * 60 * 1000).toISOString();
    const touched = h.kg.retrievalTouch(
      { lastAccessedAt: old, confidence: 0.5 },
      now,
      new Date(now).toISOString()
    );
    expect(touched?.confidence).toBeGreaterThan(0.5);
    const fresh = new Date(now).toISOString();
    expect(
      h.kg.retrievalTouch(
        { lastAccessedAt: fresh, lastServedAt: fresh, confidence: 0.5 },
        now,
        fresh
      )
    ).toBeNull();
    expect(
      h.kg.retrievalTouch(
        { lastAccessedAt: fresh, confidence: 0.5 },
        now,
        fresh
      )
    ).toEqual({ lastAccessedAt: fresh, lastServedAt: fresh, confidence: 0.5 });
    expect(
      h.kg.retrievalTouch(
        { lastAccessedAt: old, confidence: 0.5 },
        now,
        fresh,
        true
      )
    ).toEqual({ lastAccessedAt: old, lastServedAt: fresh, confidence: 0.5 });
  });
});

describe('splitServedAtomsByScope under Postgres truth', () => {
  afterEach(() => {
    process.env.KG_PG_SOURCE_OF_TRUTH = 'false';
  });

  it('reads the scope of each live atom from kg_atoms', async () => {
    await prisma.kgAtom.createMany({
      data: [
        {
          id: 'ka_conv_split_ws',
          workspaceId: h.workspaceId,
          spaceId: null,
          type: 'convention',
          body: {},
        },
        {
          id: 'ka_run_split_space',
          workspaceId: h.workspaceId,
          spaceId: h.spaceId,
          type: 'run-outcome',
          body: {},
        },
        {
          id: 'ka_run_split_other',
          workspaceId: h.workspaceId,
          spaceId: h.otherSpaceId,
          type: 'run-outcome',
          body: {},
        },
      ],
    });
    process.env.KG_PG_SOURCE_OF_TRUTH = 'true';
    const split = await h.kg.splitServedAtomsByScope({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      atomIds: ['ka_conv_split_ws', 'ka_run_split_space', 'ka_run_split_other'],
    });
    expect([...split.wsAtomIds]).toEqual(['ka_conv_split_ws']);
    expect([...split.projAtomIds]).toEqual(['ka_run_split_space']);
  });
});

describe('recordReviewCatch', () => {
  afterEach(() => {
    delete process.env.KG_REVIEW_CATCH_ENABLED;
  });

  it('records a REVIEW_CATCH event, unless turned off', async () => {
    await h.kg.recordReviewCatch({
      workspaceId: h.workspaceId,
      atomId: 'ka_conv_x',
      reason: 'revoke',
      metadata: { by: 'person' },
    });
    process.env.KG_REVIEW_CATCH_ENABLED = 'false';
    await h.kg.recordReviewCatch({
      workspaceId: h.workspaceId,
      atomId: 'ka_conv_y',
      reason: 'contradiction-archive',
    });
    const events = await prisma.kGEvent.findMany({
      where: { workspaceId: h.workspaceId, type: KGEventType.REVIEW_CATCH },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      atomId: 'ka_conv_x',
      spaceId: null,
      metadata: { reason: 'revoke', by: 'person' },
    });
  });

  it('swallows a failed insert', async () => {
    await expect(
      h.kg.recordReviewCatch({
        workspaceId: 'no-such-workspace',
        atomId: 'ka_conv_z',
        reason: 'revoke',
      })
    ).resolves.toBeUndefined();
  });
});

describe('live atom reads', () => {
  it('lists live knowledge atoms and counts recall after approve', async () => {
    await prisma.kgAtom.createMany({
      data: [
        {
          id: 'ka_conv_live',
          workspaceId: h.workspaceId,
          type: 'convention',
          body: { id: 'ka_conv_live', body: 'Prefer small pull requests' },
          atomCreatedAt: new Date(Date.now() - 10_000),
        },
        {
          id: 'ka_conv_empty',
          workspaceId: h.workspaceId,
          type: 'convention',
          body: { id: 'ka_conv_empty' },
        },
        {
          id: 'ka_conv_gone',
          workspaceId: h.workspaceId,
          type: 'convention',
          reverted: true,
          body: { id: 'ka_conv_gone', body: 'Old rule' },
        },
      ],
    });
    const live = await h.kg.listLiveKnowledgeAtomsForWorkspace(h.workspaceId);
    expect(live).toEqual([
      {
        id: 'ka_conv_live',
        body: 'Prefer small pull requests',
        type: 'convention',
        spaceId: null,
      },
    ]);

    const empty = await h.kg.getRecallAfterApproveStats({
      workspaceId: h.workspaceId,
      windowMs: 1,
      now: new Date(Date.now() + 60_000),
    });
    expect(empty).toEqual({ approvedAtoms: 0, recalledAtoms: 0, rate: null });

    await prisma.spawnInjectionLog.create({
      data: {
        workspaceId: h.workspaceId,
        sessionId: 's1',
        surface: 'CHAT',
        bundleHash: 'h',
        atomIds: ['ka_conv_live', 'ka_conv_elsewhere'],
        atomCount: 2,
        scopeChain: {},
        mcpClaims: {},
        outcome: 'OK',
      },
    });
    const stats = await h.kg.getRecallAfterApproveStats({
      workspaceId: h.workspaceId,
    });
    // The live rule was injected after it went live; the empty one never was.
    expect(stats).toEqual({ approvedAtoms: 2, recalledAtoms: 1, rate: 0.5 });
  });
});

describe('getTopAtomsByConfidence', () => {
  it('ranks atoms by confidence within the char budget and skips excluded types', async () => {
    await addRule(h, 'top1', 'Always write a failing test first');
    await addRule(h, 'top2', 'Keep commit messages in the imperative mood');
    await addRun(h, 'top3', 'Wrote tests for the parser', ['src/parser.ts']);
    const result = await h.kg.getTopAtomsByConfidence({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      charBudget: 4000,
    });
    expect(result.atomIds).toEqual(
      expect.arrayContaining(['ka_conv_top1', 'ka_conv_top2'])
    );
    expect(result.block.length).toBe(result.chars);

    const noRuns = await h.kg.getTopAtomsByConfidence({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      charBudget: 4000,
      excludeTypes: ['run-outcome'],
    });
    expect(noRuns.atomIds).not.toContain('ka_run_top3');

    const tiny = await h.kg.getTopAtomsByConfidence({
      workspaceId: h.workspaceId,
      charBudget: 10,
    });
    expect(tiny.atomIds).toEqual([]);
  });
});
