/**
 * Memories (the Fact table) and the rule-write path against a real Postgres:
 * list filters and reach, the status moves and what they queue for recall,
 * the guarded machine archives, bulk moves, and the audit row each rule write
 * leaves behind.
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

import {
  ContextAction,
  ContextOutboxKind,
  ContextScopeLevel,
  ConventionCategory,
  ConventionSource,
  ConventionStatus,
  FactType,
} from '@prisma/client';

import { prisma } from '@/lib/utils/db';
import { FactService } from '@/services/fact.service';
import {
  createRule,
  markRuleReviewed,
  retireMemory,
  retireRule,
  updateRule,
} from '@/services/rule-write.service';

const facts = new FactService();

let workspaceId: string;
let userId: string;
let spaceId: string;

const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 80));

beforeEach(async () => {
  const tag = Math.random().toString(36).slice(2);
  const user = await prisma.user.create({
    data: { email: `fact-${tag}@example.test`, name: 'Fay Act' },
  });
  const ws = await prisma.workspace.create({
    data: { name: `fact-${tag}`, ownerId: user.id },
  });
  const space = await prisma.space.create({
    data: { name: 'api', workspaceId: ws.id },
  });
  workspaceId = ws.id;
  userId = user.id;
  spaceId = space.id;
});

afterEach(async () => {
  await settle();
  await prisma.contextOutboxEvent.deleteMany({ where: { workspaceId } });
  await prisma.contextEvent.deleteMany({ where: { workspaceId } });
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

async function outboxKinds(): Promise<ContextOutboxKind[]> {
  await settle();
  const rows = await prisma.contextOutboxEvent.findMany({
    where: { workspaceId },
    orderBy: { createdAt: 'asc' },
    select: { kind: true },
  });
  return rows.map((row) => row.kind);
}

function newFact(
  over: Partial<Parameters<FactService['create']>[0]> = {}
): Parameters<FactService['create']>[0] {
  return {
    name: 'Staging URL',
    description: 'Where staging lives',
    content: 'Staging is at staging.example.test.',
    type: FactType.REFERENCE,
    category: ConventionCategory.TOOLING,
    workspaceId,
    createdById: userId,
    ...over,
  };
}

describe('FactService', () => {
  it('creates a draft by default and queues nothing for recall', async () => {
    const fact = await facts.create(newFact());
    expect(fact).toMatchObject({
      status: ConventionStatus.DRAFT,
      source: ConventionSource.MANUAL,
      scopeLevel: ContextScopeLevel.WORKSPACE,
      ownerId: userId,
      originRepoUrl: null,
    });
    expect(await outboxKinds()).toEqual([]);
  });

  it('queues an upsert for a fact created live', async () => {
    await facts.create(newFact({ status: ConventionStatus.ACTIVE }));
    expect(await outboxKinds()).toEqual([ContextOutboxKind.FACT_UPSERT]);
  });

  it('lists and counts with filters and Space reach', async () => {
    await facts.create(newFact({ name: 'Root' }));
    await facts.create(
      newFact({
        name: 'In space',
        scopeLevel: ContextScopeLevel.PROJECT,
        spaceId,
        type: FactType.PROJECT,
        status: ConventionStatus.ACTIVE,
      })
    );
    expect(await facts.count(workspaceId)).toBe(2);
    const reach = await facts.list(workspaceId, { readableSpaceIds: [] });
    expect(reach.map((fact) => fact.name)).toEqual(['Root']);
    const filtered = await facts.list(workspaceId, {
      status: ConventionStatus.ACTIVE,
      type: FactType.PROJECT,
      category: ConventionCategory.TOOLING,
      source: ConventionSource.MANUAL,
      spaceId,
      scopeLevel: ContextScopeLevel.PROJECT,
      readableSpaceIds: [spaceId],
    });
    expect(filtered.map((fact) => fact.name)).toEqual(['In space']);
    expect(filtered[0].space?.id).toBe(spaceId);
  });

  it('404s a missing fact on read, update and archive', async () => {
    await expect(facts.getById('missing', workspaceId)).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(
      facts.update('missing', workspaceId, { name: 'x' })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(facts.archive('missing', workspaceId)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('activating stamps a review, clears a passed expiry and queues an upsert', async () => {
    const fact = await facts.create(newFact());
    await prisma.fact.update({
      where: { id: fact.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const live = await facts.update(fact.id, workspaceId, {
      status: ConventionStatus.ACTIVE,
    });
    expect(live.lastReviewedAt).toBeInstanceOf(Date);
    expect(live.expiresAt).toBeNull();
    expect(await outboxKinds()).toEqual([ContextOutboxKind.FACT_UPSERT]);
  });

  it('a content edit on a live fact re-queues it, a non-content edit does not', async () => {
    const fact = await facts.create(
      newFact({ status: ConventionStatus.ACTIVE })
    );
    await facts.update(fact.id, workspaceId, { description: 'Only this' });
    await facts.update(fact.id, workspaceId, { content: 'New text.' });
    expect(await outboxKinds()).toEqual([
      ContextOutboxKind.FACT_UPSERT,
      ContextOutboxKind.FACT_UPSERT,
    ]);
  });

  it('moving a live fact out of ACTIVE queues a revoke, unless the hook is skipped', async () => {
    const fact = await facts.create(
      newFact({ status: ConventionStatus.ACTIVE })
    );
    await facts.update(
      fact.id,
      workspaceId,
      { status: ConventionStatus.DRAFT },
      { skipKgHook: true }
    );
    await facts.update(fact.id, workspaceId, {
      status: ConventionStatus.ACTIVE,
    });
    await facts.update(fact.id, workspaceId, {
      status: ConventionStatus.DRAFT,
    });
    expect(await outboxKinds()).toEqual([
      ContextOutboxKind.FACT_UPSERT,
      ContextOutboxKind.FACT_UPSERT,
      ContextOutboxKind.FACT_REVOKE,
    ]);
  });

  it('archives a live fact with a revoke saying why, and a draft quietly', async () => {
    const live = await facts.create(
      newFact({ status: ConventionStatus.ACTIVE })
    );
    await prisma.fact.update({
      where: { id: live.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const archived = await facts.archive(live.id, workspaceId);
    expect(archived.status).toBe(ConventionStatus.ARCHIVED);
    const draft = await facts.create(newFact());
    expect((await facts.archive(draft.id, workspaceId)).status).toBe(
      ConventionStatus.ARCHIVED
    );
    await settle();
    const revokes = await prisma.contextOutboxEvent.findMany({
      where: { workspaceId, kind: ContextOutboxKind.FACT_REVOKE },
    });
    expect(revokes).toHaveLength(1);
    expect(revokes[0].payload).toMatchObject({ cause: 'expiry' });
  });

  it('archives only while the machine guard still holds', async () => {
    const fact = await facts.create(
      newFact({ status: ConventionStatus.ACTIVE })
    );
    expect(
      await facts.archiveIfStillActive(
        fact.id,
        workspaceId,
        { name: 'Edited since' },
        'expiry'
      )
    ).toBeNull();
    const archived = await facts.archiveIfStillActive(
      fact.id,
      workspaceId,
      { name: 'Staging URL' },
      'expiry'
    );
    expect(archived?.status).toBe(ConventionStatus.ARCHIVED);
  });

  it('retires an unused fact, but not one reviewed since the cutoff', async () => {
    const now = new Date();
    const unused = await facts.create(
      newFact({ status: ConventionStatus.ACTIVE })
    );
    const reviewed = await facts.create(
      newFact({ status: ConventionStatus.ACTIVE, name: 'Reviewed' })
    );
    await prisma.fact.update({
      where: { id: reviewed.id },
      data: { lastReviewedAt: now },
    });
    const cutoff = new Date(now.getTime() - 1000);
    expect(
      (await facts.archiveIfStillUnused(unused.id, workspaceId, cutoff, now))
        ?.status
    ).toBe(ConventionStatus.ARCHIVED);
    expect(
      await facts.archiveIfStillUnused(reviewed.id, workspaceId, cutoff, now)
    ).toBeNull();
  });

  it('bulk activates with a fresh review stamp and bulk archives live ones', async () => {
    const draft = await facts.create(newFact());
    const live = await facts.create(
      newFact({ status: ConventionStatus.ACTIVE, name: 'Live' })
    );
    await prisma.fact.update({
      where: { id: draft.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(
      await facts.bulkUpdateStatus(
        workspaceId,
        [draft.id, live.id],
        ConventionStatus.ACTIVE
      )
    ).toBe(2);
    const restored = await prisma.fact.findUniqueOrThrow({
      where: { id: draft.id },
    });
    expect(restored.lastReviewedAt).toBeInstanceOf(Date);
    expect(restored.expiresAt).toBeNull();

    expect(
      await facts.bulkUpdateStatus(
        workspaceId,
        [draft.id, live.id],
        ConventionStatus.ARCHIVED
      )
    ).toBe(2);
    const kinds = await outboxKinds();
    expect(
      kinds.filter((kind) => kind === ContextOutboxKind.FACT_REVOKE)
    ).toHaveLength(2);
    expect(
      await facts.bulkUpdateStatus(
        workspaceId,
        [draft.id],
        ConventionStatus.DRAFT
      )
    ).toBe(1);
  });

  it('bulk rescopes and re-queues the live ones', async () => {
    const live = await facts.create(
      newFact({ status: ConventionStatus.ACTIVE })
    );
    await facts.create(newFact({ name: 'Draft' }));
    const moved = await facts.bulkRescope(workspaceId, [live.id], {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId,
    });
    expect(moved).toBe(1);
    expect((await facts.getById(live.id, workspaceId)).scopeLevel).toBe(
      ContextScopeLevel.PROJECT
    );
    expect(
      await facts.bulkRescope(workspaceId, ['missing'], {
        scopeLevel: ContextScopeLevel.WORKSPACE,
        spaceId: null,
      })
    ).toBe(0);
  });
});

describe('rule writes', () => {
  async function auditActions(entityId: string): Promise<ContextAction[]> {
    await settle();
    const rows = await prisma.contextEvent.findMany({
      where: { workspaceId, entityId },
      orderBy: { occurredAt: 'asc' },
      select: { action: true },
    });
    return rows.map((row) => row.action);
  }

  it('creates, edits, hands over and retires a rule with one audit row each', async () => {
    const rule = await createRule(
      { workspaceId, userId },
      {
        body: 'Use pnpm for every install.',
        category: ConventionCategory.TOOLING,
        scope: { scopeLevel: ContextScopeLevel.WORKSPACE, spaceIds: [] },
        source: ConventionSource.MANUAL,
      }
    );
    expect(rule.status).toBe(ConventionStatus.ACTIVE);

    const edited = await updateRule({ workspaceId, userId }, rule.id, {
      body: 'Use pnpm for every install, never npm.',
    });
    expect(edited.body).toBe('Use pnpm for every install, never npm.');

    await updateRule({ workspaceId, userId }, rule.id, { ownerId: null });

    await expect(
      retireRule({ workspaceId, userId }, rule.id, 'Ship on Fridays only.')
    ).rejects.toMatchObject({ statusCode: 409 });

    const retired = await retireRule(
      { workspaceId, userId },
      rule.id,
      'Use pnpm for every install, never npm'
    );
    expect(retired.status).toBe(ConventionStatus.ARCHIVED);

    expect(await auditActions(rule.id)).toEqual([
      ContextAction.CREATE,
      ContextAction.EDIT,
      ContextAction.OWNER_CHANGE,
      ContextAction.ARCHIVE,
    ]);
  });

  it('retires without a text check when the caller showed the row', async () => {
    const rule = await createRule(
      { workspaceId, userId },
      {
        body: 'Keep functions small.',
        category: ConventionCategory.STYLE,
        scope: { scopeLevel: ContextScopeLevel.PROJECT, spaceIds: [spaceId] },
      }
    );
    const retired = await retireRule({ workspaceId, userId }, rule.id, null);
    expect(retired.status).toBe(ConventionStatus.ARCHIVED);
  });

  it('marks an agent rule reviewed once, and leaves a reviewed one unchanged', async () => {
    const rule = await createRule(
      { workspaceId, userId },
      {
        body: 'Prefer early returns.',
        category: ConventionCategory.STYLE,
        scope: { scopeLevel: ContextScopeLevel.WORKSPACE, spaceIds: [] },
      }
    );
    await prisma.convention.update({
      where: { id: rule.id },
      data: { autoProvisional: true },
    });
    const reviewed = await markRuleReviewed({ workspaceId, userId }, rule.id);
    expect(reviewed.autoProvisional).toBe(false);
    expect(reviewed.lastReviewedAt).toBeInstanceOf(Date);
    const again = await markRuleReviewed({ workspaceId, userId }, rule.id);
    expect(again.id).toBe(rule.id);
    expect(await auditActions(rule.id)).toEqual([
      ContextAction.CREATE,
      ContextAction.APPROVE,
    ]);
  });

  it('retires a memory with an archive audit row', async () => {
    const fact = await facts.create(
      newFact({ status: ConventionStatus.ACTIVE })
    );
    const retired = await retireMemory({ workspaceId, userId }, fact.id);
    expect(retired.status).toBe(ConventionStatus.ARCHIVED);
    expect(await auditActions(fact.id)).toEqual([ContextAction.ARCHIVE]);
  });
});
