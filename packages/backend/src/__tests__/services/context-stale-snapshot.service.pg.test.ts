/**
 * The stale-knowledge digest snapshot against a real Postgres: which rules and
 * memories land in an owner's digest, under which lane, in what order, and
 * which expiring staged chunks ride along.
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
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
  FactType,
} from '@prisma/client';

import { conventionAtomKey } from '@/lib/kg/atom-keys';
import { REVERIFY_CADENCE_DAYS } from '@/lib/knowledge-freshness';
import { prisma } from '@/lib/utils/db';
import {
  ContextStaleSnapshotService,
  daysBetween,
} from '@/services/context-stale-snapshot.service';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();
const ago = (days: number): Date => new Date(NOW.getTime() - days * DAY);
const OLD = REVERIFY_CADENCE_DAYS + 20;

const service = new ContextStaleSnapshotService();

let workspaceId: string;
let ownerId: string;
let spaceId: string;

beforeEach(async () => {
  const tag = Math.random().toString(36).slice(2);
  const owner = await prisma.user.create({
    data: { email: `stale-${tag}@example.test`, name: 'Sam Stale' },
  });
  const ws = await prisma.workspace.create({
    data: { name: `stale-${tag}`, ownerId: owner.id },
  });
  const space = await prisma.space.create({
    data: { name: 'svc', workspaceId: ws.id },
  });
  workspaceId = ws.id;
  ownerId = owner.id;
  spaceId = space.id;
});

afterEach(async () => {
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  await prisma.user.deleteMany({ where: { id: ownerId } });
});

async function rule(
  body: string,
  overrides: Partial<{
    createdAt: Date;
    lastReviewedAt: Date | null;
    ownerId: string | null;
    scopeLevel: ContextScopeLevel;
    spaceId: string | null;
    lastServedAt: Date | null;
  }> = {}
): Promise<string> {
  const row = await prisma.convention.create({
    data: {
      body,
      category: ConventionCategory.WORKFLOW,
      status: ConventionStatus.ACTIVE,
      scopeLevel: overrides.scopeLevel ?? ContextScopeLevel.WORKSPACE,
      spaceId: overrides.spaceId ?? null,
      workspaceId,
      createdById: ownerId,
      ownerId: overrides.ownerId === undefined ? ownerId : overrides.ownerId,
      createdAt: overrides.createdAt ?? ago(OLD),
      lastReviewedAt: overrides.lastReviewedAt ?? null,
      lastServedAt: overrides.lastServedAt ?? null,
    },
  });
  return row.id;
}

describe('daysBetween', () => {
  it('counts whole days and never goes negative', () => {
    expect(daysBetween(ago(3.5), NOW)).toBe(3);
    expect(daysBetween(NOW, ago(2))).toBe(0);
  });
});

describe('ContextStaleSnapshotService.snapshotWorkspace', () => {
  it('returns null for a workspace that does not exist', async () => {
    await expect(service.snapshotWorkspace('missing', NOW)).resolves.toBeNull();
  });

  it('puts old unreviewed owned rules and memories in the owner’s re-verify lane', async () => {
    const overdue = await rule('Run migrations before a deploy.');
    await rule('A young rule.', { createdAt: ago(2) });
    await rule('A recently reviewed rule.', { lastReviewedAt: ago(1) });
    await rule('An unowned rule.', { ownerId: null });
    const memory = await prisma.fact.create({
      data: {
        name: 'Staging host',
        description: 'Where staging lives',
        content: 'Staging is on the second cluster.',
        type: FactType.REFERENCE,
        category: ConventionCategory.OTHER,
        status: ConventionStatus.ACTIVE,
        workspaceId,
        createdById: ownerId,
        ownerId,
        createdAt: ago(OLD),
      },
    });

    const snapshot = await service.snapshotWorkspace(workspaceId, NOW);
    expect(snapshot?.workspaceId).toBe(workspaceId);
    expect(snapshot?.instrumentSince).toBeNull();
    expect(snapshot?.owners).toHaveLength(1);
    const [bucket] = snapshot?.owners ?? [];
    expect(bucket.ownerId).toBe(ownerId);
    expect(bucket.ownerEmail).toMatch(/@example\.test$/);
    expect(bucket.ownerName).toBe('Sam Stale');
    expect(bucket.atoms.map((atom) => atom.id).sort()).toEqual(
      [overdue, memory.id].sort()
    );
    const conv = bucket.atoms.find((atom) => atom.id === overdue);
    expect(conv).toMatchObject({
      kind: 'CONVENTION',
      title: 'Run migrations before a deploy.',
      reason: 'needs_reverify',
      ageDays: OLD,
      lastCitedAt: null,
    });
    expect(typeof conv?.evidence).toBe('string');
    expect(bucket.atoms.find((atom) => atom.id === memory.id)).toMatchObject({
      kind: 'FACT',
      title: 'Staging host',
    });
  });

  it('includes unowned rules in a nameless bucket when no owner is required', async () => {
    const unowned = await rule('An unowned rule.', { ownerId: null });
    const snapshot = await service.snapshotWorkspace(workspaceId, NOW, {
      requireOwner: false,
    });
    const bucket = snapshot?.owners.find((owner) => owner.ownerId === '');
    expect(bucket?.ownerEmail).toBe('');
    expect(bucket?.atoms.map((atom) => atom.id)).toEqual([unowned]);
  });

  it('leaves out rules in Spaces the reader cannot see', async () => {
    await rule('A Space rule.', {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId,
    });
    const hidden = await service.snapshotWorkspace(workspaceId, NOW, {
      readableSpaceIds: [],
    });
    expect(hidden?.owners).toEqual([]);
    const shown = await service.snapshotWorkspace(workspaceId, NOW, {
      readableSpaceIds: [spaceId],
    });
    expect(shown?.owners[0].atoms).toHaveLength(1);
  });

  it('orders the re-verify lane by how recently each rule was cited', async () => {
    const neverCited = await rule('Never cited.');
    const citedLongAgo = await rule('Cited long ago.');
    const citedRecently = await rule('Cited recently.');
    const observe = (atomId: string, cited: boolean, at: Date) =>
      prisma.citationObservation.create({
        data: {
          workspaceId,
          sessionId: `s-${Math.random()}`,
          atomId,
          atomType: 'convention',
          rankInBundle: 1,
          bundleSize: 3,
          cited,
          sessionCitedAny: cited,
          promptShown: true,
          surface: 'MCP_TOOL',
          occurredAt: at,
        },
      });
    await observe(conventionAtomKey(citedLongAgo), true, ago(60));
    await observe(conventionAtomKey(citedRecently), true, ago(2));
    await observe(conventionAtomKey(citedRecently), false, ago(1));
    await observe(conventionAtomKey(neverCited), false, ago(3));

    const snapshot = await service.snapshotWorkspace(workspaceId, NOW);
    const atoms = snapshot?.owners[0].atoms ?? [];
    expect(atoms.map((atom) => atom.id)).toEqual([
      citedRecently,
      citedLongAgo,
      neverCited,
    ]);
    expect(atoms[0].lastCitedAt).toEqual(ago(2));
  });

  it('puts rules unused over a watched window in the unused lane', async () => {
    await prisma.serveTracking.create({
      data: {
        workspaceId,
        trackingSince: ago(OLD + 30),
        coveredThrough: ago(1),
      },
    });
    const unused = await rule('Nobody needs this rule.', {
      createdAt: ago(OLD + 40),
    });
    const snapshot = await service.snapshotWorkspace(workspaceId, NOW);
    expect(snapshot?.instrumentSince).toEqual(ago(OLD + 30));
    const atom = snapshot?.owners[0].atoms.find((row) => row.id === unused);
    expect(atom?.reason).toBe('unused');
    expect(atom?.evidence.length).toBeGreaterThan(0);
  });

  it('lists staged chunks that expire within the week under their person', async () => {
    const soon = await prisma.stagedMemoryChunk.create({
      data: {
        workspaceId,
        userId: ownerId,
        sourceSessionId: 'sess-1',
        scope: 'project',
        fileName: 'notes.md',
        content: 'A staged note.',
        expiresAt: new Date(NOW.getTime() + 3 * DAY + 60_000),
      },
    });
    await prisma.stagedMemoryChunk.create({
      data: {
        workspaceId,
        userId: ownerId,
        sourceSessionId: 'sess-2',
        scope: 'project',
        fileName: 'later.md',
        content: 'Expires later.',
        expiresAt: new Date(NOW.getTime() + 30 * DAY),
      },
    });
    const snapshot = await service.snapshotWorkspace(workspaceId, NOW);
    expect(snapshot?.owners).toHaveLength(1);
    expect(snapshot?.owners[0].chunks).toEqual([
      {
        id: soon.id,
        fileName: 'notes.md',
        shortId: soon.shortId,
        daysUntilExpiry: 3,
      },
    ]);
  });
});
