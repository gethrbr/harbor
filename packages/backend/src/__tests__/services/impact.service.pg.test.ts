/**
 * The Impact page's read against a real Postgres: which serves count, how the
 * rules and memories they name are loaded inside the reader's reach, which
 * agent each session was, and the health counts beside them.
 */

import {
  ConflictDetector,
  ConflictResolution,
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
  FactType,
} from '@prisma/client';

import { conventionAtomKey, factAtomKey } from '@/lib/kg/atom-keys';
import { prisma } from '@/lib/utils/db';
import { DEFAULT_IMPACT_WINDOW, getImpact } from '@/services/impact.service';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();
const ago = (days: number): Date => new Date(NOW.getTime() - days * DAY);

let workspaceId: string;
let userId: string;
let spaceId: string;
let hiddenSpaceId: string;

beforeEach(async () => {
  const tag = Math.random().toString(36).slice(2);
  const user = await prisma.user.create({
    data: { email: `impact-${tag}@example.test`, name: 'Ira Impact' },
  });
  const ws = await prisma.workspace.create({
    data: { name: `impact-${tag}`, ownerId: user.id },
  });
  const [space, hidden] = await Promise.all([
    prisma.space.create({ data: { name: 'app', workspaceId: ws.id } }),
    prisma.space.create({ data: { name: 'secret', workspaceId: ws.id } }),
  ]);
  workspaceId = ws.id;
  userId = user.id;
  spaceId = space.id;
  hiddenSpaceId = hidden.id;
});

afterEach(async () => {
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

async function rule(
  body: string,
  overrides: Partial<{
    createdAt: Date;
    scopeLevel: ContextScopeLevel;
    spaceId: string | null;
    alwaysInject: boolean;
  }> = {}
): Promise<string> {
  const row = await prisma.convention.create({
    data: {
      body,
      category: ConventionCategory.WORKFLOW,
      status: ConventionStatus.ACTIVE,
      scopeLevel: overrides.scopeLevel ?? ContextScopeLevel.WORKSPACE,
      spaceId: overrides.spaceId ?? null,
      alwaysInject: overrides.alwaysInject ?? false,
      workspaceId,
      createdById: userId,
      createdAt: overrides.createdAt ?? ago(60),
    },
  });
  return row.id;
}

async function serve(
  sessionId: string | null,
  atomIds: string[],
  occurredAt: Date,
  extra: Partial<{ surface: string; blockChars: number; spaceId: string }> = {}
): Promise<void> {
  await prisma.sessionRetrievalLog.create({
    data: {
      workspaceId,
      userId,
      sessionId,
      source: 'GET_KNOWLEDGE',
      atomIds,
      occurredAt,
      surface: extra.surface ?? null,
      blockChars: extra.blockChars ?? 500,
      spaceId: extra.spaceId ?? null,
    },
  });
}

describe('getImpact', () => {
  it('reports an empty workspace with no memory and the default window', async () => {
    const impact = await getImpact(prisma, workspaceId, {
      readableSpaceIds: [spaceId],
      now: NOW,
      windowDays: 12,
    });
    expect(impact.windowDays).toBe(DEFAULT_IMPACT_WINDOW);
    expect(impact.asOf).toBe(NOW.toISOString());
    expect(impact.trackingSince).toBeNull();
    expect(impact.truncated).toBe(false);
    expect(impact.github).toBeNull();
    expect(impact.features).toEqual({
      memory: false,
      github: false,
      vendors: [],
      rules: 0,
    });
    expect(impact.health).toEqual({
      possibleConflicts: 0,
      contradicted: 0,
      neverDelivered: 0,
    });
  });

  it('counts real serves, names the agent and loads the rules in reach', async () => {
    const used = await rule('Run the linter before every push.');
    const memory = await prisma.fact.create({
      data: {
        name: 'Release day',
        description: 'When releases go out',
        content: 'Releases go out on Tuesdays.',
        type: FactType.PROJECT,
        category: ConventionCategory.WORKFLOW,
        status: ConventionStatus.ACTIVE,
        workspaceId,
        createdById: userId,
        createdAt: ago(60),
      },
    });
    const hidden = await rule('A rule in a Space the reader is not in.', {
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId: hiddenSpaceId,
    });
    const neverServed = await rule('A rule nobody was ever served.');
    await rule('An always-on rule.', { alwaysInject: true });
    await rule('A brand new rule.', { createdAt: ago(1) });

    await prisma.agentSession.create({
      data: {
        workspaceId,
        keyJti: 'jti-1',
        vendor: 'claude-code',
        sessionId: 'sess-claude',
        lastEvent: 'Stop',
      },
    });
    await serve(
      'sess-claude',
      [
        conventionAtomKey(used),
        factAtomKey(memory.id),
        conventionAtomKey(hidden),
      ],
      ago(2)
    );
    await serve(
      'sess-cursor',
      [
        conventionAtomKey(used),
        factAtomKey(memory.id),
        conventionAtomKey(hidden),
      ],
      ago(3),
      {
        surface: 'cursor-hook',
      }
    );
    // Not counted: no session, an empty block, an Ask, and no atoms at all.
    await serve(null, [conventionAtomKey(neverServed)], ago(2));
    await serve('sess-empty', [conventionAtomKey(neverServed)], ago(2), {
      blockChars: 0,
    });
    await serve('sess-ask', [conventionAtomKey(neverServed)], ago(2), {
      surface: 'web-ask',
    });
    await serve('sess-none', [], ago(2));
    await prisma.sessionCitation.create({
      data: {
        workspaceId,
        sessionId: 'sess-claude',
        servedAtomIds: [conventionAtomKey(used)],
        citedAtomIds: [conventionAtomKey(used)],
        citedRawCount: 1,
        droppedCount: 0,
        surface: 'MCP_TOOL',
        promptShown: true,
        occurredAt: ago(2),
      },
    });

    const impact = await getImpact(prisma, workspaceId, {
      readableSpaceIds: [spaceId],
      now: NOW,
      windowDays: 7,
    });
    expect(impact.windowDays).toBe(7);
    expect(impact.trackingSince).not.toBeNull();
    expect([...impact.features.vendors].sort()).toEqual(['claude', 'cursor']);
    expect(impact.features.memory).toBe(true);
    // Rules in reach: used, neverServed, always-on, brand new, plus the memory.
    expect(impact.features.rules).toBe(5);

    const top = impact.topKnowledge.map((row) => row.atom.entityId);
    expect(top).toContain(used);
    expect(top).toContain(memory.id);
    expect(top).not.toContain(hidden);
    expect(top).not.toContain(neverServed);
    const usedRow = impact.topKnowledge.find(
      (row) => row.atom.entityId === used
    );
    expect(usedRow).toMatchObject({
      sessions: 2,
      citedSessions: 1,
      atom: { kind: 'CONVENTION', label: 'Run the linter before every push.' },
    });
    expect(
      impact.topKnowledge.find((row) => row.atom.entityId === memory.id)?.atom
    ).toMatchObject({ kind: 'FACT', label: 'Release day' });

    // Only the old, not-always-on rule that no counted serve reached.
    expect(impact.health.neverDelivered).toBe(1);
  });

  it('counts open conflicts and contradicted checks only on live rules', async () => {
    const live = await rule('Deploy from main.');
    const archived = await prisma.convention.create({
      data: {
        body: 'Deploy from release.',
        category: ConventionCategory.WORKFLOW,
        status: ConventionStatus.ARCHIVED,
        workspaceId,
        createdById: userId,
      },
    });
    const conflict = (incumbentId: string, resolution: ConflictResolution) =>
      prisma.atomConflict.create({
        data: {
          workspaceId,
          incumbentId,
          resolution,
          detector: ConflictDetector.LLM,
          scopeLevel: ContextScopeLevel.WORKSPACE,
        },
      });
    await conflict(live, ConflictResolution.ROUTED);
    await conflict(live, ConflictResolution.PENDING);
    await conflict(live, ConflictResolution.KEEP_INCUMBENT);
    await conflict(archived.id, ConflictResolution.ROUTED);
    const check = (atomId: string, verdict: string, signalKind = 'capture') =>
      prisma.atomRealityCheck.create({
        data: {
          workspaceId,
          atomId,
          signalKind,
          verdict,
          evidence: 'seen in a session',
        },
      });
    await check(conventionAtomKey(live), 'contradicted');
    await check(conventionAtomKey(live), 'contradicted', 'session');
    await check(conventionAtomKey(archived.id), 'contradicted');
    await check(conventionAtomKey(live), 'confirmed', 'review');

    const impact = await getImpact(prisma, workspaceId, {
      readableSpaceIds: [],
      now: NOW,
    });
    expect(impact.health.possibleConflicts).toBe(2);
    expect(impact.health.contradicted).toBe(1);
  });
});
