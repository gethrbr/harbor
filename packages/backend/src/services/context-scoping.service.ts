import { ContextScopeLevel } from '@prisma/client';

import { AppError } from '@/middleware/error-handler';

import { BaseService } from './base.service';

export interface ScopeChain {
  workspaceId: string;
  spaceId: string | null;
}

type ScopeFilterCondition = Record<string, unknown> & {
  scopeLevel: ContextScopeLevel;
};

export interface ScopeFilter {
  OR: ScopeFilterCondition[];
}

// The scope ladder is Workspace > Space. A caller that has a space id
// already holds
// the bottom rung, so the "chain" is a validation of that pair rather than a
// lookup.
export class ContextScopingService extends BaseService {
  async resolveScopeChain(
    workspaceId: string,
    spaceId?: string | null
  ): Promise<ScopeChain> {
    if (!spaceId) {
      return { workspaceId, spaceId: null };
    }

    const space = await this.prisma.space.findUnique({
      where: { id: spaceId },
      select: { workspaceId: true },
    });

    if (!space) {
      throw new AppError('Space not found', 404);
    }

    if (space.workspaceId !== workspaceId) {
      throw new AppError('Space does not belong to this workspace', 403);
    }

    return { workspaceId, spaceId };
  }

  /**
   * Single-target. Use {@link buildMultiTargetScopeFilter} for any model
   * that carries `spaceIds[]` - today `Convention` and `Skill`. This one is for
   * `Fact` / `KnowledgeSource`, whose reach is still one space.
   */
  buildScopeFilter(chain: ScopeChain): ScopeFilter {
    const conditions: ScopeFilterCondition[] = [
      {
        scopeLevel: ContextScopeLevel.WORKSPACE,
        workspaceId: chain.workspaceId,
      },
    ];

    if (chain.spaceId) {
      conditions.push({
        scopeLevel: ContextScopeLevel.PROJECT,
        spaceId: chain.spaceId,
      });
    }

    return { OR: conditions };
  }

  /**
   * Reach filter for the materialize/sync channel, built from Postgres rows.
   *
   * `filterWorkspaceAtomsByScope` answers *what does a recall serve* from the object store
   * manifest; this answers the same question from the Postgres rows, and it feeds
   * the materialize/sync channel (`getPreview` · the MCP sync endpoints). An atom
   * whose reach is a set on one plane and a single column on the other reaches N
   * repos through recall and one through the synced files, so the two planes
   * must agree.
   *
   * Both arms are required: some rows carry `spaceId` with an empty
   * `spaceIds`, so `has` alone matches nothing and
   * silently unserves them.
   * The OR is strictly more correct than either predicate alone and adds no false
   * positives - a rule targeting {Design, Engineering} matches Engineering through
   * the array and Design through the column, and it genuinely names both.
   */
  buildMultiTargetScopeFilter(chain: ScopeChain): ScopeFilter {
    const filter = this.buildScopeFilter(chain);

    if (chain.spaceId) {
      filter.OR.push({
        scopeLevel: ContextScopeLevel.PROJECT,
        spaceIds: { has: chain.spaceId },
      });
    }

    return filter;
  }
}
