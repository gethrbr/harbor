/**
 * Writing atoms into the graph: facts, memory chunks, run outcomes and rules,
 * their revokes, the seed flag, the legacy skill sweep, graduation and the
 * replaced-rule read. Runs on a real folder store and a real Postgres
 * workspace.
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
  ConflictDetector,
  ConflictEntityType,
  ConflictResolution,
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
} from '@prisma/client';

import {
  KG_SCHEMA_VERSION,
  KG_STORE_PATHS,
  type AtomProvenance,
} from '@/lib/types/knowledge-graph';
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
  h = await makeKgHarness('writes');
});

afterEach(async () => {
  await h.cleanup();
});

async function wsIds(): Promise<string[]> {
  const loaded = await h.kg.loadWorkspaceManifest(h.workspaceId);
  return (loaded?.manifest.atoms ?? []).map((atom) => atom.id).sort();
}

function fact(
  id: string,
  extra: Partial<{
    content: string;
    expiresAt: string;
    autoProvisional: boolean;
    provenance: AtomProvenance;
  }> = {}
): Parameters<KgHarness['kg']['upsertFactAtom']>[0] {
  return {
    teamMemoryId: id,
    name: 'Billing on-call',
    content:
      extra.content ?? 'Billing pages go to the payments rotation first.',
    type: 'FACT',
    category: 'OPERATIONS',
    scopeLevel: 'WORKSPACE',
    workspaceId: h.workspaceId,
    spaceId: null,
    expiresAt: extra.expiresAt,
    autoProvisional: extra.autoProvisional,
    provenance: extra.provenance,
  };
}

describe('fact atoms', () => {
  it('writes a fact with its tags, file and expiry, then keeps its history on re-upsert', async () => {
    await h.kg.upsertFactAtom(
      fact('f1', {
        expiresAt: '2030-01-01T00:00:00.000Z',
        autoProvisional: true,
        provenance: {
          origin: 'connector',
          connectorId: 'github',
          sourceUrl: 'https://github.com/acme/api/pull/42',
        },
      })
    );
    const first = await wsAtom(h, 'ka_tmem_f1');
    expect(first).toMatchObject({
      type: 'team-memory',
      teamMemoryId: 'f1',
      confidence: 0.85,
      expiresAt: '2030-01-01T00:00:00.000Z',
      autoProvisional: true,
    });
    expect(first?.body).toContain('Billing on-call');
    expect(first?.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'implemented-by' }),
      ])
    );
    const file = await h.storage.downloadFile(
      KG_STORE_PATHS.workspaceAtom(h.workspaceId, 'ka_tmem_f1')
    );
    expect(file.toString()).toContain('expiresAt: 2030-01-01T00:00:00.000Z');

    // A person cleared the trial; a stale payload cannot put it back.
    await h.kg.mutateWorkspaceManifest({
      workspaceId: h.workspaceId,
      writerType: 'mark-seed',
      mutator: (prev) => {
        if (!prev) throw new Error('manifest missing');
        return {
          next: {
            ...prev,
            atoms: prev.atoms.map((atom) =>
              atom.id === 'ka_tmem_f1'
                ? { ...atom, autoProvisional: false }
                : atom
            ),
          },
          atomWrites: [],
        };
      },
    });
    await h.kg.upsertFactAtom(
      fact('f1', {
        content: 'Billing pages go to payments, then platform.',
        autoProvisional: true,
      })
    );
    const second = await wsAtom(h, 'ka_tmem_f1');
    expect(second?.created).toBe(first?.created);
    expect(second?.autoProvisional).toBe(false);
    expect(second?.expiresAt).toBe('2030-01-01T00:00:00.000Z');
    expect(second?.provenance).toEqual(first?.provenance);
  });

  it('links two facts that share tags and revokes one with its edges', async () => {
    await h.kg.upsertFactAtom(fact('a'));
    await h.kg.upsertFactAtom(fact('b'));
    const b = await wsAtom(h, 'ka_tmem_b');
    expect(b?.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ targetId: 'ka_tmem_a' }),
      ])
    );

    await h.kg.revokeFactAtom({
      teamMemoryId: 'a',
      workspaceId: h.workspaceId,
    });
    expect(await wsAtom(h, 'ka_tmem_a')).toBeUndefined();
    const after = await wsAtom(h, 'ka_tmem_b');
    expect(
      (after?.edges as { targetId: string }[]).some(
        (edge) => edge.targetId === 'ka_tmem_a'
      )
    ).toBe(false);

    // Revoking what is not there, or in a graph that does not exist, is a no-op.
    await h.kg.revokeFactAtom({
      teamMemoryId: 'a',
      workspaceId: h.workspaceId,
    });
    await h.kg.revokeFactAtom({
      teamMemoryId: 'a',
      workspaceId: 'ws-without-graph',
    });
    expect(await wsIds()).toEqual(['ka_tmem_b']);
  });

  it('derives type, category and title tags with scope tags', () => {
    const tags = h.kg.deriveFactTags({
      name: 'Deploy window',
      content: 'ignored',
      type: 'FACT',
      category: 'OPERATIONS',
      scopeLevel: 'PROJECT',
      spaceId: h.spaceId,
    });
    expect(tags).toEqual(
      expect.arrayContaining(['fact', `scope:project:${h.spaceId}`])
    );
  });
});

describe('memory chunks', () => {
  const FILE = [
    '## Deploys',
    '',
    'Deploys run from the release branch after the smoke tests pass on staging.',
    '',
    '## Rollbacks',
    '',
    'Roll back by redeploying the previous tag; never hotfix production by hand.',
  ].join('\n');

  it('writes one linked atom per chunk, replaces them on re-upsert and revokes them', async () => {
    await h.kg.upsertMemoryChunkAtoms({
      workspaceId: h.workspaceId,
      scope: 'project',
      repoSlug: 'acme/api',
      fileName: 'MEMORY.md',
      content: FILE,
      filePath: '/repo/MEMORY.md',
    });
    const chunkIds = (await wsIds()).filter((id) => id.startsWith('ka_mem_'));
    expect(chunkIds).toHaveLength(2);
    const firstChunk = await wsAtom(h, chunkIds[0]);
    expect(firstChunk?.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'related-to', targetId: chunkIds[1] }),
      ])
    );
    expect(firstChunk?.tags).toEqual(expect.arrayContaining(['memori', 'api']));

    await h.kg.upsertMemoryChunkAtoms({
      workspaceId: h.workspaceId,
      scope: 'project',
      fileName: 'MEMORY.md',
      content:
        '## Deploys\n\nDeploys now run from main after the smoke tests pass on staging.',
      filePath: '/repo/MEMORY.md',
    });
    const replaced = (await wsIds()).filter((id) => id.startsWith('ka_mem_'));
    expect(replaced).toHaveLength(1);

    await h.kg.revokeMemoryChunkAtoms({
      workspaceId: h.workspaceId,
      filePath: '/repo/MEMORY.md',
    });
    expect((await wsIds()).filter((id) => id.startsWith('ka_mem_'))).toEqual(
      []
    );
    // Nothing left to revoke is a no-op.
    await h.kg.revokeMemoryChunkAtoms({
      workspaceId: h.workspaceId,
      filePath: '/repo/MEMORY.md',
    });
  });

  it('skips a file with no chunk long enough', async () => {
    await h.kg.upsertMemoryChunkAtoms({
      workspaceId: h.workspaceId,
      scope: 'user',
      fileName: 'notes.md',
      content: '# Hi\n\nok',
      filePath: '/notes.md',
    });
    expect(await h.kg.loadWorkspaceManifest(h.workspaceId)).toBeNull();
  });
});

describe('run outcomes', () => {
  it('marks a failed run, keeps earned confidence on re-upsert, and revokes it', async () => {
    const id = await addRun(
      h,
      'fail1',
      'Tried to upgrade the ORM',
      ['package.json'],
      {
        success: false,
        taskLabels: ['deps'],
      }
    );
    const atom = await spaceAtom(h, id);
    expect(atom).toMatchObject({ outcome: 'failure' });
    expect(atom?.body).toMatch(/^FAILED ATTEMPT/);
    expect(atom?.tags).toEqual(expect.arrayContaining(['fail', 'dep']));

    await addRun(h, 'ok1', 'Upgraded the ORM and fixed the queries', [
      'package.json',
      'src/db.ts',
      'src/repo.ts',
    ]);
    const linked = await spaceAtom(h, 'ka_run_ok1');
    expect(linked?.outcome).toBe('success');

    await h.kg.revokeRunOutcomeAtom({
      agentRunId: 'fail1',
      spaceId: h.spaceId,
      workspaceId: h.workspaceId,
    });
    expect(await spaceAtom(h, id)).toBeUndefined();
    const peer = await spaceAtom(h, 'ka_run_ok1');
    expect(
      (peer?.edges as { targetId: string }[]).some(
        (edge) => edge.targetId === id
      )
    ).toBe(false);

    // Revoking an unknown run, or in an empty space, changes nothing.
    await h.kg.revokeRunOutcomeAtom({
      agentRunId: 'nope',
      spaceId: h.spaceId,
      workspaceId: h.workspaceId,
    });
    await h.kg.revokeRunOutcomeAtom({
      agentRunId: 'nope',
      spaceId: h.otherSpaceId,
      workspaceId: h.workspaceId,
    });
  });

  it('drops a run whose body is under the quality floor', async () => {
    await addRun(h, 'tiny', 'ok', []);
    expect(await h.kg.loadManifest(h.workspaceId, h.spaceId)).toBeNull();
  });

  it('derives the role and file tags', () => {
    const tags = h.kg.deriveRunOutcomeTags({
      taskLabels: ['Bug Fix'],
      whatChanged: [],
      agentRole: 'Reviewer',
    });
    expect(tags).toEqual(['bug-fix', 'review']);
    // The cap keeps the first five, so the role goes last.
    expect(
      h.kg.deriveRunOutcomeTags({
        taskLabels: ['Bug Fix'],
        whatChanged: ['src/auth/session.ts'],
        agentRole: 'Reviewer',
        summary: 'Fixed session expiry',
      })
    ).toHaveLength(5);
  });
});

describe('rules', () => {
  it('revokes a rule and the edges that pointed at it', async () => {
    const a = await addRule(h, 'ra', 'Use pnpm for every package install');
    const b = await addRule(h, 'rb', 'Use pnpm workspaces for every package');
    expect((await wsAtom(h, b))?.edges).toEqual(
      expect.arrayContaining([expect.objectContaining({ targetId: a })])
    );
    await h.kg.revokeConventionAtom({
      conventionId: 'ra',
      workspaceId: h.workspaceId,
      cause: 'human',
    });
    expect(await wsAtom(h, a)).toBeUndefined();
    expect(
      ((await wsAtom(h, b))?.edges as { targetId: string }[]).some(
        (edge) => edge.targetId === a
      )
    ).toBe(false);
    await h.kg.revokeConventionAtom({
      conventionId: 'ra',
      workspaceId: h.workspaceId,
    });
    await h.kg.revokeConventionAtom({
      conventionId: 'ra',
      workspaceId: 'ws-none',
    });
  });

  it('flags atoms as seed in both scopes and back again', async () => {
    const rule = await addRule(h, 'seed1', 'Demo rule that should not rank');
    const run = await addRun(h, 'seedrun', 'Demo run for the sample space', [
      'demo.ts',
    ]);
    const { marked } = await h.kg.markAtomsAsSeed({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      atomIds: [rule, run, 'ka_conv_missing'],
    });
    expect(marked.sort()).toEqual([rule, run].sort());
    expect((await wsAtom(h, rule))?.isSeed).toBe(true);
    expect((await spaceAtom(h, run))?.isSeed).toBe(true);

    // Already seed: nothing flips.
    expect(
      (
        await h.kg.markAtomsAsSeed({
          workspaceId: h.workspaceId,
          atomIds: [rule],
        })
      ).marked
    ).toEqual([]);
    const back = await h.kg.markAtomsAsSeed({
      workspaceId: h.workspaceId,
      spaceId: h.spaceId,
      atomIds: [rule, run],
      isSeed: false,
    });
    expect(back.marked.sort()).toEqual([rule, run].sort());
    expect(
      (await h.kg.markAtomsAsSeed({ workspaceId: h.workspaceId, atomIds: [] }))
        .marked
    ).toEqual([]);
    // A graph with no manifests yet flags nothing.
    expect(
      (
        await h.kg.markAtomsAsSeed({
          workspaceId: 'ws-none',
          spaceId: 'space-none',
          atomIds: ['x'],
        })
      ).marked
    ).toEqual([]);
  });

  it('removes leftover skill atoms and their edges', async () => {
    const rule = await addRule(h, 'keep', 'Keep this rule after the sweep');
    await h.kg.mutateWorkspaceManifest({
      workspaceId: h.workspaceId,
      writerType: 'legacy-skill-revoke',
      mutator: (prev) => {
        if (!prev) throw new Error('manifest missing');
        const skill = {
          ...prev.atoms[0],
          id: 'ka_skill_old',
          type: 'skill',
          edges: [],
        } as unknown as (typeof prev.atoms)[number];
        return {
          next: {
            ...prev,
            atoms: [
              ...prev.atoms.map((atom) => ({
                ...atom,
                edges: [
                  ...atom.edges,
                  {
                    targetId: 'ka_skill_old',
                    type: 'related-to' as const,
                    weight: 0.5,
                    createdAt: new Date().toISOString(),
                  },
                ],
              })),
              skill,
            ],
          },
          atomWrites: [],
        };
      },
    });
    expect(await h.kg.revokeLegacySkillAtoms(h.workspaceId)).toBe(1);
    expect(await wsIds()).toEqual([rule]);
    expect((await wsAtom(h, rule))?.edges).toEqual([]);
    expect(await h.kg.revokeLegacySkillAtoms(h.workspaceId)).toBe(0);
    expect(await h.kg.revokeLegacySkillAtoms('ws-none')).toBe(0);
  });

  it('graduates a provisional rule row once', async () => {
    const row = await prisma.convention.create({
      data: {
        body: 'Provisional rule',
        category: ConventionCategory.WORKFLOW,
        status: ConventionStatus.ACTIVE,
        scopeLevel: ContextScopeLevel.WORKSPACE,
        autoProvisional: true,
        workspaceId: h.workspaceId,
        createdById: h.userId,
      },
    });
    await h.kg.graduateConventionAtom({
      conventionId: row.id,
      workspaceId: h.workspaceId,
    });
    await h.kg.graduateConventionAtom({
      conventionId: row.id,
      workspaceId: h.workspaceId,
    });
    const after = await prisma.convention.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(after.autoProvisional).toBe(false);
  });
});

describe('readReplacedRule', () => {
  async function conflict(
    challengerId: string,
    supersededAtomId: string,
    entityType: ConflictEntityType
  ): Promise<void> {
    await prisma.atomConflict.create({
      data: {
        workspaceId: h.workspaceId,
        entityType,
        incumbentId: supersededAtomId,
        challengerId,
        scopeLevel: ContextScopeLevel.WORKSPACE,
        detector: ConflictDetector.HUMAN,
        resolution: ConflictResolution.KEEP_CHALLENGER,
        supersededAtomId,
      },
    });
  }

  it('returns the body a correction replaced, for a rule and for a fact', async () => {
    const loser = await prisma.convention.create({
      data: {
        body: 'Deploy on Fridays.',
        category: ConventionCategory.WORKFLOW,
        status: ConventionStatus.ARCHIVED,
        scopeLevel: ContextScopeLevel.WORKSPACE,
        workspaceId: h.workspaceId,
        createdById: h.userId,
      },
    });
    await conflict('winner', loser.id, ConflictEntityType.CONVENTION);
    const replaced = await h.kg.readReplacedRule(h.workspaceId, 'winner');
    expect(replaced).toEqual({
      body: 'Deploy on Fridays.',
      since: expect.any(String),
    });

    // Written into the atom of the winning rule.
    await addRule(h, 'winner', 'Never deploy on Fridays.');
    expect((await wsAtom(h, 'ka_conv_winner'))?.replaces).toMatchObject({
      body: 'Deploy on Fridays.',
    });

    const loserFact = await prisma.fact.create({
      data: {
        name: 'Old window',
        description: 'When deploys happen',
        content: 'Deploys happen at noon.',
        type: 'PROJECT',
        category: ConventionCategory.WORKFLOW,
        workspaceId: h.workspaceId,
        createdById: h.userId,
        scopeLevel: ContextScopeLevel.WORKSPACE,
      },
    });
    await conflict('winner-fact', loserFact.id, ConflictEntityType.FACT);
    expect(
      (await h.kg.readReplacedRule(h.workspaceId, 'winner-fact'))?.body
    ).toBe('Deploys happen at noon.');
  });

  it('is null with no conflict or a loser that is gone', async () => {
    expect(await h.kg.readReplacedRule(h.workspaceId, 'none')).toBeNull();
    await conflict('orphan', 'deleted-row', ConflictEntityType.CONVENTION);
    expect(await h.kg.readReplacedRule(h.workspaceId, 'orphan')).toBeNull();
  });
});

describe('workspace edges', () => {
  it('links only live peers whose tags overlap', () => {
    const base = {
      schemaVersion: KG_SCHEMA_VERSION,
      workspaceId: h.workspaceId,
      type: 'convention' as const,
      conventionId: 'x',
      body: 'b',
      confidence: 0.8,
      reverted: false,
      edges: [],
      created: '2026-01-01T00:00:00.000Z',
      lastAccessedAt: '2026-01-01T00:00:00.000Z',
      storeKey: 'k',
    };
    const edges = h.kg.computeWorkspaceEdges(
      { ...base, id: 'n', tags: ['pnpm', 'instal', 'scope:workspace'] },
      [
        { ...base, id: 'n', tags: ['pnpm'] },
        { ...base, id: 'p1', tags: ['pnpm', 'instal'] },
        { ...base, id: 'p2', tags: ['pnpm', 'instal'], reverted: true },
        { ...base, id: 'p3', tags: ['docker'] },
      ]
    );
    expect(edges.map((edge) => edge.targetId)).toEqual(['p1']);
  });
});
