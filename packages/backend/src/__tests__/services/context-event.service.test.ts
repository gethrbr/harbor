// Unit tests for the
// append-only audit-log service. Covers the dual-path append() (tx vs
// default-client, throw-on-tx vs swallow-on-default) and the cursor-
// paginated list() with optional entityType + entityId filters.

const createMock = jest.fn();
const findManyMock = jest.fn();
const countMock = jest.fn();
const loggerWarn = jest.fn();

const mockPrismaState = {
  contextEvent: {
    create: createMock,
    findMany: findManyMock,
    count: countMock,
  },
};

jest.mock('@/lib/utils/db', () => ({
  prisma: mockPrismaState,
}));

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: loggerWarn, error: jest.fn() },
}));

import {
  ContextEventService,
  auditFieldsConvention,
  auditScopeTargets,
  readableEventArms,
  auditFieldsFact,
  trimBodyForAudit,
} from '@/services/context-event.service';

beforeEach(() => {
  jest.clearAllMocks();
  createMock.mockReset();
  findManyMock.mockReset();
  countMock.mockReset();
  loggerWarn.mockReset();
});

describe('ContextEventService.append (default prisma client)', () => {
  it('writes an audit row with the input fields and silently substitutes Prisma.DbNull for missing before/after', async () => {
    createMock.mockResolvedValue({ id: 'evt_1' });
    const svc = new ContextEventService();
    await svc.append({
      workspaceId: 'ws_1',
      actorId: 'user_a',
      entityType: 'CONVENTION',
      entityId: 'conv_1',
      action: 'APPROVE',
      after: { body: 'use pnpm', scopeLevel: 'WORKSPACE' },
    });
    expect(createMock).toHaveBeenCalledTimes(1);
    const args = createMock.mock.calls[0][0];
    expect(args.data.workspaceId).toBe('ws_1');
    expect(args.data.actorId).toBe('user_a');
    expect(args.data.entityType).toBe('CONVENTION');
    expect(args.data.entityId).toBe('conv_1');
    expect(args.data.action).toBe('APPROVE');
    expect(args.data.after).toEqual({
      body: 'use pnpm',
      scopeLevel: 'WORKSPACE',
    });
    // before omitted → Prisma.DbNull substituted (not undefined, not raw null)
    expect(args.data.before).toBeDefined();
  });

  it('swallows a transient append failure on the default-client path so the originating mutation success is not masked', async () => {
    createMock.mockRejectedValue(new Error('db down'));
    const svc = new ContextEventService();
    await expect(
      svc.append({
        workspaceId: 'ws_1',
        actorId: 'user_a',
        entityType: 'SKILL',
        entityId: 'skill_1',
        action: 'EDIT',
      })
    ).resolves.toBeUndefined();
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn.mock.calls[0][0]).toContain('append failed');
  });
});

describe('ContextEventService.append (tx client)', () => {
  it('routes the create through the passed transaction client', async () => {
    const txCreate = jest.fn().mockResolvedValue({ id: 'evt_2' });
    const tx = { contextEvent: { create: txCreate } };
    const svc = new ContextEventService();
    await svc.append(
      {
        workspaceId: 'ws_2',
        actorId: 'user_b',
        entityType: 'FACT',
        entityId: 'mem_1',
        action: 'APPROVE',
      },
      tx as unknown as Parameters<typeof svc.append>[1]
    );
    expect(txCreate).toHaveBeenCalledTimes(1);
    expect(createMock).not.toHaveBeenCalled();
  });

  it('re-throws on the tx path so the caller can abort the enclosing transaction', async () => {
    const txCreate = jest.fn().mockRejectedValue(new Error('serialization'));
    const tx = { contextEvent: { create: txCreate } };
    const svc = new ContextEventService();
    await expect(
      svc.append(
        {
          workspaceId: 'ws_3',
          actorId: 'user_c',
          entityType: 'CONVENTION',
          entityId: 'conv_3',
          action: 'APPROVE',
        },
        tx as unknown as Parameters<typeof svc.append>[1]
      )
    ).rejects.toThrow('serialization');
    expect(loggerWarn).not.toHaveBeenCalled();
  });
});

describe('ContextEventService.list', () => {
  const READABLE: string[] = [];

  function row(id: string, occurredAt = new Date('2026-06-05T10:00:00Z')) {
    return {
      id,
      workspaceId: 'ws_1',
      actorId: 'user_a',
      entityType: 'CONVENTION',
      entityId: 'conv_1',
      action: 'APPROVE',
      before: null,
      after: { body: 'use pnpm' },
      occurredAt,
    };
  }

  it('returns events plus null nextCursor when fewer than `take + 1` rows exist', async () => {
    findManyMock.mockResolvedValue([row('e1'), row('e2')]);
    const svc = new ContextEventService();
    const result = await svc.list({
      workspaceId: 'ws_1',
      readableSpaceIds: READABLE,
      take: 50,
    });
    expect(result.events.length).toBe(2);
    expect(result.nextCursor).toBeNull();
  });

  it('returns nextCursor when the take+1 sentinel row is present and trims it from the page', async () => {
    findManyMock.mockResolvedValue([row('e1'), row('e2'), row('e3')]);
    const svc = new ContextEventService();
    const result = await svc.list({
      workspaceId: 'ws_1',
      readableSpaceIds: READABLE,
      take: 2,
    });
    expect(result.events.length).toBe(2);
    expect(result.events.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(result.nextCursor).toBe('e2');
  });

  it('applies entityType + entityId filters when both passed', async () => {
    findManyMock.mockResolvedValue([row('e1')]);
    const svc = new ContextEventService();
    await svc.list({
      workspaceId: 'ws_1',
      readableSpaceIds: READABLE,
      entityType: 'FACT',
      entityId: 'mem_42',
      take: 10,
    });
    const args = findManyMock.mock.calls[0][0];
    expect(args.where.entityType).toBe('FACT');
    expect(args.where.entityId).toBe('mem_42');
  });

  it('clamps take to the [1, 200] window so a hostile client cannot ask for a 1M-row scan', async () => {
    findManyMock.mockResolvedValue([]);
    const svc = new ContextEventService();
    await svc.list({
      workspaceId: 'ws_1',
      readableSpaceIds: READABLE,
      take: 10_000,
    });
    const args = findManyMock.mock.calls[0][0];
    // take+1 sentinel = 201
    expect(args.take).toBe(201);
  });
});

describe('audit rows carry their scope and the read filters on it', () => {
  describe('auditScopeTargets: the write end', () => {
    it('reads a multi-target snapshot as its whole set, not its first entry', () => {
      expect(
        auditScopeTargets(null, {
          scopeLevel: 'PROJECT',
          spaceId: 'p_frontend',
          spaceIds: ['p_frontend', 'p_platform'],
          body: 'secret',
        })
      ).toEqual(['p_frontend', 'p_platform']);
    });

    it('falls back to the mirror column for a legacy / single-target snapshot', () => {
      expect(
        auditScopeTargets(null, {
          scopeLevel: 'PROJECT',
          spaceId: 'p_helix',
          spaceIds: [],
        })
      ).toEqual(['p_helix']);
      expect(
        auditScopeTargets(null, { scopeLevel: 'PROJECT', spaceId: 'p_helix' })
      ).toEqual(['p_helix']);
    });

    it('zeroes the targets for a WORKSPACE snapshot carrying a stale spaceId', () => {
      expect(
        auditScopeTargets(null, {
          scopeLevel: 'WORKSPACE',
          spaceId: 'p_helix',
        })
      ).toEqual([]);
    });

    it('falls back to `before` when only that snapshot carries a scope', () => {
      expect(
        auditScopeTargets({ scopeLevel: 'PROJECT', spaceId: 'p_helix' }, null)
      ).toEqual(['p_helix']);
    });

    it('lands empty for the id-only shapes, which carry no atom text', () => {
      expect(auditScopeTargets(null, { mergedFrom: ['a', 'b'] })).toEqual([]);
      expect(auditScopeTargets(null, null)).toEqual([]);
    });

    it('append writes the derived set onto the row', async () => {
      createMock.mockResolvedValue({ id: 'evt_1' });
      const svc = new ContextEventService();
      await svc.append({
        workspaceId: 'ws_1',
        actorId: 'user_a',
        entityType: 'CONVENTION',
        entityId: 'conv_1',
        action: 'CREATE',
        after: auditFieldsConvention({
          body: 'Helix client rate is confidential',
          category: 'WORKFLOW',
          kind: 'CONVENTION',
          status: 'ACTIVE',
          scopeLevel: 'PROJECT',
          spaceId: 'p_helix',
          spaceIds: ['p_helix'],
        }),
      });
      expect(createMock.mock.calls[0][0].data.spaceIds).toEqual(['p_helix']);
    });
  });

  describe('readableEventArms: the read end', () => {
    it('keeps workspace rows and admits only the reachable Spaces', () => {
      expect(readableEventArms(['p_platform'])).toEqual([
        { spaceIds: { isEmpty: true } },
        { spaceIds: { hasSome: ['p_platform'] } },
      ]);
    });

    it('an empty reach still hides every Space row rather than widening', () => {
      expect(readableEventArms([])).toEqual([
        { spaceIds: { isEmpty: true } },
        { spaceIds: { hasSome: [] } },
      ]);
    });

    it('list puts the arms in the where clause', async () => {
      findManyMock.mockResolvedValue([]);
      await new ContextEventService().list({
        workspaceId: 'ws_1',
        readableSpaceIds: ['p_platform'],
      });
      expect(findManyMock.mock.calls[0][0].where.OR).toEqual(
        readableEventArms(['p_platform'])
      );
    });

    it('listRecent puts the same arms in the where clause', async () => {
      // The SECOND door onto this table, and the one that was easier to miss:
      // it feeds the agent's `recent_activity` tool, whose rows render
      // `after.body`. Isolating `list` alone would have left the same bodies
      // readable one tool over.
      countMock.mockResolvedValue(0);
      findManyMock.mockResolvedValue([]);
      await new ContextEventService().listRecent({
        workspaceId: 'ws_1',
        readableSpaceIds: ['p_platform'],
        since: new Date('2026-06-01T00:00:00Z'),
      });
      expect(findManyMock.mock.calls[0][0].where.OR).toEqual(
        readableEventArms(['p_platform'])
      );
    });
  });
});

describe('trimBodyForAudit', () => {
  it('returns the body unchanged when under the cap', () => {
    expect(trimBodyForAudit('use pnpm')).toBe('use pnpm');
  });

  it('trims and ellipsizes a long body at the cap', () => {
    const long = 'x'.repeat(200);
    const out = trimBodyForAudit(long, 50);
    expect(out).not.toBeNull();
    expect(out!.length).toBe(50);
    expect(out!.endsWith('…')).toBe(true);
  });

  it('returns null for null / undefined / empty input', () => {
    expect(trimBodyForAudit(null)).toBeNull();
    expect(trimBodyForAudit(undefined)).toBeNull();
    expect(trimBodyForAudit('')).toBeNull();
  });
});

describe('auditFields* helpers: entity audit-row payload shape', () => {
  it('auditFieldsConvention returns only the scalar columns the audit log should carry, with body trimmed', () => {
    const long = 'x'.repeat(200);
    const out = auditFieldsConvention({
      body: long,
      category: 'CODING',
      kind: 'CONVENTION',
      status: 'ACTIVE',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
    });
    const flat = out as Record<string, unknown>;
    expect(Object.keys(flat).sort()).toEqual([
      'body',
      'category',
      'kind',
      'lastReviewedAt',
      'ownerId',
      'scopeLevel',
      'spaceId',
      'spaceIds',
      'status',
    ]);
    expect(flat.spaceIds).toEqual([]);
    expect((flat.body as string).length).toBe(140);
    expect((flat.body as string).endsWith('…')).toBe(true);
  });

  it('auditFieldsConvention records the target SET, so a RESCOPE row says what moved', () => {
    const out = auditFieldsConvention({
      body: 'money handling is reviewed by two people',
      category: 'WORKFLOW',
      kind: 'CONVENTION',
      status: 'ACTIVE',
      scopeLevel: 'PROJECT',
      spaceId: 'proj_frontend',
      spaceIds: ['proj_frontend', 'proj_platform'],
    }) as Record<string, unknown>;

    expect(out.spaceIds).toEqual(['proj_frontend', 'proj_platform']);
    // The mirror stays, because every pre-slice reader of History uses it.
    expect(out.spaceId).toBe('proj_frontend');
  });

  it('auditFieldsConvention serializes owner + lastReviewedAt for OWNER_CHANGE rows', () => {
    const reviewedAt = new Date('2026-06-04T12:00:00.000Z');
    const out = auditFieldsConvention({
      body: 'use pnpm',
      category: 'CODING',
      kind: 'CONVENTION',
      status: 'ACTIVE',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      ownerId: 'user_b',
      lastReviewedAt: reviewedAt,
    }) as Record<string, unknown>;
    expect(out.ownerId).toBe('user_b');
    expect(out.lastReviewedAt).toBe(reviewedAt.toISOString());

    // Unowned + never-reviewed land as JSON nulls so the diff still has
    // both keys present (Prisma would otherwise drop undefined silently).
    const out2 = auditFieldsConvention({
      body: 'use pnpm',
      category: 'CODING',
      kind: 'CONVENTION',
      status: 'ACTIVE',
      scopeLevel: 'WORKSPACE',
      spaceId: null,
      ownerId: null,
      lastReviewedAt: null,
    }) as Record<string, unknown>;
    expect(out2.ownerId).toBeNull();
    expect(out2.lastReviewedAt).toBeNull();
  });

  it('auditFieldsFact preserves carrier fields without the full memory body', () => {
    const out = auditFieldsFact({
      name: 'Q3 OKRs',
      type: 'PROJECT',
      category: 'WORKFLOW',
      status: 'ACTIVE',
      scopeLevel: 'PROJECT',
      spaceId: 'proj_1',
    }) as Record<string, unknown>;
    expect(out.name).toBe('Q3 OKRs');
    expect(out.type).toBe('PROJECT');
    expect(out.content).toBeUndefined();
  });
});
