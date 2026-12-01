jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { ContextScopeLevel } from '@prisma/client';

import { ContextScopingService } from '@/services/context-scoping.service';

const WS = 'ws_wf4';
const ENGINEERING = 'proj_engineering';

const service = new ContextScopingService({} as never);

describe('buildMultiTargetScopeFilter', () => {
  it('keeps the workspace rung and the legacy column, and ADDS the array arm', () => {
    expect(
      service.buildMultiTargetScopeFilter({
        workspaceId: WS,
        spaceId: ENGINEERING,
      })
    ).toEqual({
      OR: [
        { scopeLevel: ContextScopeLevel.WORKSPACE, workspaceId: WS },
        { scopeLevel: ContextScopeLevel.PROJECT, spaceId: ENGINEERING },
        {
          scopeLevel: ContextScopeLevel.PROJECT,
          spaceIds: { has: ENGINEERING },
        },
      ],
    });
  });

  it('keeps the single-column arm: it is the only arm that serves a row with an empty spaceIds', () => {
    // A row with `spaceId` set and `spaceIds = {}` matches no `has`
    // predicate, so the column arm is what serves it. The OR adds no false
    // positives.
    const arms = service.buildMultiTargetScopeFilter({
      workspaceId: WS,
      spaceId: ENGINEERING,
    }).OR;

    expect(arms).toContainEqual({
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId: ENGINEERING,
    });
  });

  it('adds no space arm at all when the chain names no space', () => {
    expect(
      service.buildMultiTargetScopeFilter({ workspaceId: WS, spaceId: null })
    ).toEqual({
      OR: [{ scopeLevel: ContextScopeLevel.WORKSPACE, workspaceId: WS }],
    });
  });

  it('leaves the single-target filter untouched for the models that still have one target', () => {
    // Fact / KnowledgeSource have no `spaceIds` column; handing them an
    // array predicate is a Prisma validation error, not a wider read.
    expect(
      service.buildScopeFilter({ workspaceId: WS, spaceId: ENGINEERING })
    ).toEqual({
      OR: [
        { scopeLevel: ContextScopeLevel.WORKSPACE, workspaceId: WS },
        { scopeLevel: ContextScopeLevel.PROJECT, spaceId: ENGINEERING },
      ],
    });
  });

  it('does not mutate the single-target filter it builds on', () => {
    const single = service.buildScopeFilter({
      workspaceId: WS,
      spaceId: ENGINEERING,
    });
    const before = single.OR.length;
    service.buildMultiTargetScopeFilter({
      workspaceId: WS,
      spaceId: ENGINEERING,
    });
    expect(single.OR).toHaveLength(before);
  });
});
