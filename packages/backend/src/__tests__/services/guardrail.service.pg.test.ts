/**
 * Guardrails against a real Postgres: create with its tenancy and key checks,
 * list and the sync set with Space reach, the mode ladder and the evidence it
 * stamps, the fire ledger, stats with what people did about each rule,
 * disputes, dry runs, edits and removal.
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

const mockIntent = jest.fn();
jest.mock('@/lib/kg/guardrail-intent-drafter', () => ({
  ...jest.requireActual('@/lib/kg/guardrail-intent-drafter'),
  draftGuardrailsFromIntent: (...args: unknown[]) => mockIntent(...args),
}));

import {
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
  GuardrailMode,
  GuardrailOrigin,
} from '@prisma/client';

import { prisma } from '@/lib/utils/db';
import {
  fireIdentity,
  GuardrailService,
  type IncomingFire,
  ruleFitsAsTitle,
} from '@/services/guardrail.service';

const service = new GuardrailService();

let workspaceId: string;
let otherWorkspaceId: string;
let userId: string;
let spaceId: string;

const UNBOUNDED = '*a*b*c*d*e*f*g*h*i*j*k*l*m*n';

beforeEach(async () => {
  mockIntent.mockReset();
  const tag = Math.random().toString(36).slice(2);
  const user = await prisma.user.create({
    data: { email: `gr-${tag}@example.test`, name: 'Gil Rail' },
  });
  const ws = await prisma.workspace.create({
    data: { name: `gr-${tag}`, ownerId: user.id },
  });
  const other = await prisma.workspace.create({
    data: { name: `gr2-${tag}`, ownerId: user.id },
  });
  const space = await prisma.space.create({
    data: { name: 'infra', workspaceId: ws.id },
  });
  workspaceId = ws.id;
  otherWorkspaceId = other.id;
  userId = user.id;
  spaceId = space.id;
});

afterEach(async () => {
  await prisma.workspace.deleteMany({
    where: { id: { in: [workspaceId, otherWorkspaceId] } },
  });
  await prisma.user.deleteMany({ where: { id: userId } });
});

function rule(
  key: string,
  over: {
    scopeLevel?: ContextScopeLevel;
    spaceId?: string | null;
    evidence?: object;
    matcher?: object;
    conventionId?: string;
  } = {}
): ReturnType<GuardrailService['create']> {
  return service.create(workspaceId, userId, {
    title: `Rule ${key}`,
    matcher: over.matcher ?? { id: key, program: 'rm', flags: ['-rf'] },
    origin: GuardrailOrigin.AUTHORED,
    scopeLevel: over.scopeLevel,
    spaceId: over.spaceId,
    conventionId: over.conventionId,
    evidence: over.evidence,
    remedy: { say: 'Use trash instead.' },
    suggestedFrom: { kind: 'test' },
  });
}

function fire(key: string, over: Partial<IncomingFire> = {}): IncomingFire {
  return {
    candidateKey: key,
    mode: GuardrailMode.OBSERVE,
    program: 'rm',
    via: 'bash',
    firedAt: new Date(),
    sessionId: 's1',
    ...over,
  };
}

describe('the small helpers', () => {
  it('says whether a rule fits as a title', () => {
    expect(ruleFitsAsTitle('Short rule.')).toBe(true);
    expect(ruleFitsAsTitle('x'.repeat(1000))).toBe(false);
  });

  it('uses the fire id when there is one, else a stable hash', () => {
    const at = new Date('2026-01-01T00:00:00Z');
    expect(fireIdentity(fire('k', { fireId: 'f-1' }))).toBe('f-1');
    const a = fireIdentity(fire('k', { firedAt: at }));
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(fireIdentity(fire('k', { firedAt: at }))).toBe(a);
    expect(fireIdentity(fire('k', { firedAt: at, sessionId: null }))).not.toBe(
      a
    );
  });
});

describe('create', () => {
  it('is born observing, keeps a Space only at PROJECT level', async () => {
    const atRoot = await rule('rm-root', { spaceId });
    expect(atRoot).toMatchObject({
      mode: GuardrailMode.OBSERVE,
      scopeLevel: ContextScopeLevel.WORKSPACE,
      spaceId: null,
    });
    const inSpace = await rule('rm-space', {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId,
    });
    expect(inSpace.spaceId).toBe(spaceId);
  });

  it('refuses a convention of another workspace and a key already in use', async () => {
    const foreign = await prisma.convention.create({
      data: {
        body: 'Foreign rule.',
        category: ConventionCategory.WORKFLOW,
        workspaceId: otherWorkspaceId,
        createdById: userId,
      },
    });
    await expect(
      rule('rm-x', { conventionId: foreign.id })
    ).rejects.toMatchObject({ statusCode: 404 });
    await rule('rm-dup');
    await expect(rule('rm-dup')).rejects.toMatchObject({ statusCode: 409 });
  });

  it('cites a convention of its own workspace', async () => {
    const own = await prisma.convention.create({
      data: {
        body: 'Never rm -rf from a laptop.',
        category: ConventionCategory.WORKFLOW,
        status: ConventionStatus.ACTIVE,
        workspaceId,
        createdById: userId,
      },
    });
    const created = await rule('rm-cited', { conventionId: own.id });
    const read = await service.getById(created.id, workspaceId);
    expect(read.convention?.body).toBe('Never rm -rf from a laptop.');
  });
});

describe('list, getById and the sync set', () => {
  it('lists by reach and filters, and says which rows machines receive', async () => {
    await rule('root');
    await rule('space-only', {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId,
    });
    await rule('wide', { matcher: { id: 'wide', pathGlob: [UNBOUNDED] } });

    const outside = await service.list(workspaceId, { readableSpaceIds: [] });
    expect(outside.map((row) => row.title).sort()).toEqual([
      'Rule root',
      'Rule wide',
    ]);
    const all = await service.list(workspaceId, {
      readableSpaceIds: [spaceId],
    });
    expect(all).toHaveLength(3);
    expect(all.find((row) => row.title === 'Rule wide')?.servedToMachines).toBe(
      false
    );
    const filtered = await service.list(workspaceId, {
      readableSpaceIds: [spaceId],
      mode: GuardrailMode.OBSERVE,
      spaceId,
    });
    expect(filtered.map((row) => row.title)).toEqual(['Rule space-only']);
  });

  it('404s a guardrail from another workspace', async () => {
    const created = await rule('k');
    await expect(
      service.getById(created.id, otherWorkspaceId)
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('sends Space rows only to a machine that can scope them, and no unbounded rule', async () => {
    await rule('root');
    await rule('space-only', {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId,
    });
    await rule('wide', { matcher: { id: 'wide', pathGlob: [UNBOUNDED] } });
    const old = await service.syncSet(workspaceId, [spaceId]);
    expect(old.map((row) => row.title)).toEqual(['Rule root']);
    const scoped = await service.syncSet(workspaceId, [spaceId], {
      spaces: true,
    });
    expect(scoped.map((row) => [row.title, row.spaceId]).sort()).toEqual([
      ['Rule root', null],
      ['Rule space-only', spaceId],
    ]);
  });

  it('lists the repos bound to readable spaces, normalized', async () => {
    await prisma.repoBinding.create({
      data: {
        workspaceId,
        originUrl: 'https://github.com/acme/infra',
        spaceId,
        createdById: userId,
      },
    });
    await prisma.repoBinding.create({
      data: {
        workspaceId,
        originUrl: 'https://github.com/acme/unbound',
        createdById: userId,
      },
    });
    const repos = await service.repoSpaces(workspaceId, [spaceId]);
    expect(repos).toEqual([
      { originUrl: expect.stringContaining('github.com/acme/infra'), spaceId },
    ]);
    expect(await service.repoSpaces(workspaceId, [])).toEqual([]);
  });
});

describe('the mode ladder', () => {
  it('refuses WARN', async () => {
    const created = await rule('k');
    await expect(
      service.promote(created.id, workspaceId, userId, GuardrailMode.WARN)
    ).rejects.toMatchObject({ statusCode: 422 });
  });

  it('stamps what the ledger saw when arming a rule that claims nothing', async () => {
    const created = await rule('rm-rf');
    await service.ingestFires(workspaceId, userId, null, [
      fire('rm-rf', { sessionId: 'a', fireId: '1' }),
      fire('rm-rf', { sessionId: 'a', fireId: '2' }),
      fire('rm-rf', { sessionId: 'b', fireId: '3' }),
    ]);
    const armed = await service.promote(
      created.id,
      workspaceId,
      userId,
      GuardrailMode.BLOCK
    );
    expect(armed.mode).toBe(GuardrailMode.BLOCK);
    expect(armed.promotedById).toBe(userId);
    expect(armed.evidence).toMatchObject({
      fires: 3,
      sessions: 2,
      window: expect.stringMatching(/^observed since \d{4}-\d{2}-\d{2}$/),
    });

    const back = await service.promote(
      created.id,
      workspaceId,
      userId,
      GuardrailMode.OBSERVE
    );
    expect(back.promotedById).toBeNull();
    expect(back.promotedAt).toBeNull();
  });

  it('keeps a replay count and arms a rule nothing has seen', async () => {
    const replayed = await rule('replayed', { evidence: { fires: 37 } });
    const armed = await service.promote(
      replayed.id,
      workspaceId,
      userId,
      GuardrailMode.HOLD
    );
    expect(armed.evidence).toEqual({ fires: 37 });
    const unseen = await rule('unseen');
    expect(
      (
        await service.promote(
          unseen.id,
          workspaceId,
          userId,
          GuardrailMode.BLOCK
        )
      ).evidence
    ).toBeNull();
    const keyless = await rule('keyless', { matcher: { program: 'dd' } });
    expect(
      (
        await service.promote(
          keyless.id,
          workspaceId,
          userId,
          GuardrailMode.BLOCK
        )
      ).mode
    ).toBe(GuardrailMode.BLOCK);
  });

  it('counts only fires after the last matcher edit', async () => {
    const created = await rule('edited');
    await service.ingestFires(workspaceId, userId, null, [
      fire('edited', {
        fireId: 'old',
        firedAt: new Date(Date.now() - 60_000),
      }),
    ]);
    await service.update(created.id, workspaceId, {
      matcher: { id: 'edited', program: 'rm', flags: ['-r'] },
    });
    const armed = await service.promote(
      created.id,
      workspaceId,
      userId,
      GuardrailMode.BLOCK
    );
    expect(armed.evidence).toBeNull();
  });
});

describe('the fire ledger and stats', () => {
  it('files fires against the bound Space, drops unknown rules, and is idempotent', async () => {
    await rule('rm-rf');
    await prisma.repoBinding.create({
      data: {
        workspaceId,
        originUrl: 'https://github.com/acme/infra',
        spaceId,
        createdById: userId,
      },
    });
    expect(await service.ingestFires(workspaceId, userId, null, [])).toEqual({
      received: 0,
      stored: 0,
    });
    expect(
      await service.ingestFires(workspaceId, userId, null, [fire('not-ours')])
    ).toEqual({ received: 1, stored: 0 });

    const batch = [
      fire('rm-rf', {
        fireId: 'x1',
        targetClass: 'scratch',
        operandCount: 2,
        agent: 'claude',
        machineKey: 'm1',
      }),
      fire('not-ours', { fireId: 'x2' }),
    ];
    expect(
      await service.ingestFires(
        workspaceId,
        userId,
        'https://github.com/acme/infra',
        batch
      )
    ).toEqual({ received: 2, stored: 1 });
    expect(
      await service.ingestFires(
        workspaceId,
        userId,
        'https://github.com/acme/infra',
        batch
      )
    ).toEqual({ received: 2, stored: 0 });

    const visible = await service.listFires(workspaceId, {
      readableSpaceIds: [spaceId],
      candidateKey: 'rm-rf',
      since: new Date(Date.now() - 60_000),
      limit: 5000,
    });
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({
      spaceId,
      targetClass: 'scratch',
      guardrailId: expect.any(String),
    });
    expect(
      await service.listFires(workspaceId, { readableSpaceIds: [] })
    ).toEqual([]);
  });

  it('adds up fires per rule and bucket with exceptions, overrides, disputes and dry runs', async () => {
    const created = await rule('rm-rf');
    await rule('quiet');
    const now = Date.now();
    await service.ingestFires(workspaceId, userId, null, [
      fire('rm-rf', {
        fireId: '1',
        targetClass: 'build',
        firedAt: new Date(now - 3000),
      }),
      fire('rm-rf', {
        fireId: '2',
        firedAt: new Date(now - 2000),
        exceptionReason: 'cleaning dist',
      }),
      fire('rm-rf', {
        fireId: '3',
        firedAt: new Date(now - 1000),
        mode: GuardrailMode.BLOCK,
        localMode: GuardrailMode.OBSERVE,
      }),
    ]);
    const dispute = await service.createDispute(workspaceId, userId, [], {
      candidateKey: 'rm-rf',
      guardrailId: created.id,
      reason: '  too   noisy  ',
      mode: GuardrailMode.BLOCK,
      targetClass: 'build',
      vendor: 'claude',
    });
    expect(dispute.rule.id).toBe(created.id);
    expect(dispute.recipients).toEqual([]);
    await service.shareDryRun(workspaceId, userId, [], {
      candidateKey: 'quiet',
      days: 7,
      matched: 0,
      total: 120,
    });

    const stats = await service.stats(workspaceId, []);
    const byKey = new Map(stats.map((row) => [row.candidateKey, row]));
    expect(byKey.get('rm-rf')).toMatchObject({
      fires: 3,
      byTargetClass: { build: 1, unclassified: 2 },
      switchedOffLocally: 1,
      exceptions: 1,
      lastException: { reason: 'cleaning dist' },
      disputes: 1,
      lastDispute: { reason: 'too noisy' },
    });
    expect(byKey.get('rm-rf')?.lastFiredAt?.getTime()).toBe(now - 1000);
    expect(byKey.get('quiet')).toMatchObject({
      fires: 0,
      dryRun: { matched: 0, total: 120, days: 7 },
    });
    expect(stats[0].candidateKey).toBe('rm-rf');

    const recent = await service.stats(workspaceId, [], new Date(now - 1500));
    expect(recent.find((row) => row.candidateKey === 'rm-rf')?.fires).toBe(1);
  });

  it('refuses a dispute about a rule the machine names wrongly or cannot read', async () => {
    const created = await rule('in-space', {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId,
    });
    await expect(
      service.createDispute(workspaceId, userId, [], {
        candidateKey: 'in-space',
        reason: 'x',
      })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      service.shareDryRun(workspaceId, userId, [spaceId], {
        candidateKey: 'other-key',
        guardrailId: created.id,
        days: 1,
        matched: 1,
        total: 1,
      })
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('update and remove', () => {
  it('keeps evidence when only the title changes or the matcher comes back reordered', async () => {
    const created = await rule('k', { evidence: { fires: 5 } });
    const renamed = await service.update(created.id, workspaceId, {
      title: 'Renamed',
      matcher: { flags: ['-rf'], program: 'rm', id: 'k' },
    });
    expect(renamed.title).toBe('Renamed');
    expect(renamed.evidence).toEqual({ fires: 5 });
    expect(renamed.matcherChangedAt).toBeNull();
  });

  it('clears evidence on a real matcher change and clears a remedy on null', async () => {
    const created = await rule('k', { evidence: { fires: 5 } });
    const own = await prisma.convention.create({
      data: {
        body: 'Rule text.',
        category: ConventionCategory.WORKFLOW,
        workspaceId,
        createdById: userId,
      },
    });
    const edited = await service.update(created.id, workspaceId, {
      matcher: { id: 'k', program: 'rm', flags: ['-r'] },
      remedy: null,
      conventionId: own.id,
    });
    expect(edited.evidence).toBeNull();
    expect(edited.remedy).toBeNull();
    expect(edited.matcherChangedAt).toBeInstanceOf(Date);
    expect(edited.conventionId).toBe(own.id);
  });

  it('refuses to point at another workspace convention', async () => {
    const created = await rule('k');
    const foreign = await prisma.convention.create({
      data: {
        body: 'Foreign.',
        category: ConventionCategory.WORKFLOW,
        workspaceId: otherWorkspaceId,
        createdById: userId,
      },
    });
    await expect(
      service.update(created.id, workspaceId, { conventionId: foreign.id })
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('removes a rule and keeps its fires', async () => {
    const created = await rule('gone');
    await service.ingestFires(workspaceId, userId, null, [fire('gone')]);
    await expect(
      service.remove(created.id, otherWorkspaceId)
    ).rejects.toMatchObject({ statusCode: 404 });
    await service.remove(created.id, workspaceId);
    expect(
      await prisma.guardrail.findUnique({ where: { id: created.id } })
    ).toBeNull();
    const fires = await prisma.guardrailFire.findMany({
      where: { workspaceId, candidateKey: 'gone' },
    });
    expect(fires).toHaveLength(1);
    expect(fires[0].guardrailId).toBeNull();
  });
});

describe('draftFromIntent', () => {
  it('meters the draft to the workspace owner', async () => {
    mockIntent.mockResolvedValue({ outcome: 'drafts', drafts: [] });
    const result = await service.draftFromIntent({
      workspaceId,
      intent: 'Never force-push to main.',
    });
    expect(result).toEqual({ outcome: 'drafts', drafts: [] });
    const call = mockIntent.mock.calls[0][0] as {
      intent: string;
      meter?: { userId: string; feature: string };
    };
    expect(call.intent).toBe('Never force-push to main.');
    expect(call.meter).toMatchObject({
      userId,
      feature: 'guardrail_draft',
    });
  });
});
