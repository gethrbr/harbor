import {
  ContextScopeLevel,
  ConventionStatus,
  KGEventType,
} from '@prisma/client';

import {
  CONTEXT_DEFAULT_CHAR_BUDGET,
  CONTEXT_MAX_CHAR_BUDGET,
  CONTEXT_MIN_CHAR_BUDGET,
  clampContextCharBudget,
} from '@/lib/constants/context-budget';
import { AppError } from '@/middleware/error-handler';
import { REAL_REPO_BINDINGS } from '@/utils/origin-url';

import { BaseService } from './base.service';
import { serviceRegistry } from './service-registry';

export class ContextOverviewService extends BaseService {
  // REVIEW_CATCH counts per atom.
  //
  // Returns a `{conventions}` map of entity-id to catch-count for the chosen
  // window (7d default, 30d alternate). Library rows show a "Caught N" chip
  // when the count is above 0.
  //
  // Atom ids look like `ka_conv_<conventionId>` for Convention atoms. Any other
  // prefix (such as `ka_mem_<fileHash>_<i>` for Fact chunks) is dropped:
  // a chunk id cannot be mapped back to a single Fact row without
  // re-reading every chunk's metadata.
  //
  // Counts stay zero until something records REVIEW_CATCH events.
  async getReviewCatchCounts(
    workspaceId: string,
    window: ReviewCatchWindow = '7d'
  ): Promise<ReviewCatchCountsResponse> {
    const windowMs =
      window === '30d' ? 30 * 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
    const since = new Date(Date.now() - windowMs);

    // One grouped query - the `(workspaceId, type, occurredAt)` index covers
    // the where clause; the atomId aggregation runs over the matched rows.
    const groups = await this.prisma.kGEvent.groupBy({
      by: ['atomId'],
      where: {
        workspaceId,
        type: KGEventType.REVIEW_CATCH,
        occurredAt: { gte: since },
      },
      _count: { _all: true },
    });

    const conventions: Record<string, number> = {};

    for (const group of groups) {
      const count = group._count._all;
      if (group.atomId.startsWith(CONVENTION_ATOM_PREFIX)) {
        const id = group.atomId.slice(CONVENTION_ATOM_PREFIX.length);
        if (id) conventions[id] = (conventions[id] ?? 0) + count;
      }
    }

    return { window, conventions };
  }

  // Manager-set char budget for the
  // per-session injection bundle. `budget` is the manager-set value (null when
  // the workspace uses the server default); `effectiveBudget` is what actually
  // applies (`budget ?? CONTEXT_DEFAULT_CHAR_BUDGET`) so the FE can show "using
  // default (2000)" vs. "custom (4000)" without re-deriving the constant.
  async getCharBudget(workspaceId: string): Promise<CharBudgetResponse> {
    const ws = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { contextCharBudget: true },
    });
    if (!ws) throw new AppError('Workspace not found', 404);
    const budget = ws.contextCharBudget ?? null;
    return {
      budget,
      effectiveBudget: budget ?? CONTEXT_DEFAULT_CHAR_BUDGET,
      min: CONTEXT_MIN_CHAR_BUDGET,
      max: CONTEXT_MAX_CHAR_BUDGET,
      default: CONTEXT_DEFAULT_CHAR_BUDGET,
    };
  }

  // `budget = null` resets to the server default; a number is clamped into
  // [MIN, MAX] before persisting so an out-of-range value can never reach the
  // injection path. Bumps `contextVersion` so a client caching the bundle
  // refetches it (a tighter budget changes what is injected).
  async setCharBudget(
    workspaceId: string,
    budget: number | null
  ): Promise<CharBudgetResponse> {
    const ws = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    });
    if (!ws) throw new AppError('Workspace not found', 404);

    const next = budget === null ? null : clampContextCharBudget(budget);
    await this.prisma.workspace.update({
      where: { id: workspaceId },
      data: { contextCharBudget: next },
    });
    await serviceRegistry.getContextVersionService().bump(workspaceId);

    return {
      budget: next,
      effectiveBudget: next ?? CONTEXT_DEFAULT_CHAR_BUDGET,
      min: CONTEXT_MIN_CHAR_BUDGET,
      max: CONTEXT_MAX_CHAR_BUDGET,
      default: CONTEXT_DEFAULT_CHAR_BUDGET,
    };
  }

  /**
   * The space home's three governance bands.
   *
   * `filedHere` and `inherited` are separate keys and are never summed.
   * "filed here" and "reaches here" are different sets and only the first
   * is queryable as an equality. The bottom of the space page promises *reaches
   * here*, so a single number is wrong in one direction whatever it counts. They
   * are returned as two fields rather than one total precisely so no caller can
   * add them without meaning to.
   *
   * **Every count comes from the same predicate as the list behind its
   * `all →` link** `ConventionService.count` /
   * `FactService.count` share their service's `buildListWhere` with
   * `list`. That is what makes the rule "one definition of each count"
   * structural: the band cannot disagree with `/context/rules?space=` because
   * there is only one `where`.
   *
   * Folders, files and docs are deliberately not here. The Drive already
   * holds `["knowledge-tree"]` on this page, and that tree is the definition of
   * what `/knowledge` lists. Returning a second copy is how two numbers for one
   * thing get born.
   *
   * No connector band. Connector settings carry no
   * `spaceId`, so a per-space "fed by" list is not derivable; rendering
   * workspace-wide connectors under a space heading would give a misleading
   * count. `/sources` owns it.
   */
  async getSpaceHome(
    workspaceId: string,
    spaceId: string
  ): Promise<SpaceHomeResponse> {
    const space = await this.prisma.space.findFirst({
      where: { id: spaceId, workspaceId },
      select: { id: true, name: true, icon: true },
    });

    if (!space) {
      throw new AppError('Space not found', 404);
    }

    const conventions = serviceRegistry.getConventionService();
    const memories = serviceRegistry.getFactService();

    const filedHere = { spaceId, status: ConventionStatus.ACTIVE } as const;
    const inherited = {
      scopeLevel: ContextScopeLevel.WORKSPACE,
      status: ConventionStatus.ACTIVE,
    } as const;

    const [ruleRows, rulesInherited, memoryRows, memoriesInherited, repos] =
      await Promise.all([
        conventions.list(workspaceId, filedHere),
        conventions.count(workspaceId, inherited),
        memories.list(workspaceId, filedHere),
        memories.count(workspaceId, inherited),
        // A repo binds to a PROJECT, which is why the sixth kind is a
        // one-line query.
        this.prisma.repoBinding.findMany({
          where: { workspaceId, spaceId, ...REAL_REPO_BINDINGS },
          select: {
            id: true,
            originUrl: true,
            displayName: true,
            syncEnabled: true,
          },
          orderBy: { createdAt: 'asc' },
        }),
      ]);

    return {
      space: space,
      rules: {
        filedHere: ruleRows.length,
        inherited: rulesInherited,
        top: ruleRows.slice(0, SPACE_BAND_ROWS).map((rule) => ({
          id: rule.id,
          label: rule.body,
          injectionCount: rule.injectionCount,
        })),
      },
      memories: {
        filedHere: memoryRows.length,
        inherited: memoriesInherited,
        top: memoryRows.slice(0, SPACE_BAND_ROWS).map((memory) => ({
          id: memory.id,
          label: memory.name,
          injectionCount: memory.injectionCount,
        })),
      },
      repos: repos.map((repo) => ({
        id: repo.id,
        originUrl: repo.originUrl,
        displayName: repo.displayName,
        syncEnabled: repo.syncEnabled,
      })),
    };
  }
}

/**
 * Each band shows ~3 rows and an `all →`; the depth lives in
 * the Library pages that already exist. A band that grows into a table is a
 * second implementation of a page we already have.
 */
const SPACE_BAND_ROWS = 3;

// The space home response shape.
export interface SpaceHomeBandRow {
  id: string;
  label: string;
  /**
   * Rendered with the "Synced to repos" wording
   * (`context.json:conventions.injections`), whose tooltip says explicitly that
   * it is *not* how many chat sessions the row reached, so it must not be
   * shown as a count of uses.
   */
  injectionCount: number;
}

export interface SpaceHomeBand {
  /** Scope-exact: rows whose own rung is this space. */
  filedHere: number;
  /** Workspace-rung rows that also reach this space. Never summed into
   * `filedHere`: they are two different questions. */
  inherited: number;
  top: SpaceHomeBandRow[];
}

interface SpaceHomeResponse {
  space: { id: string; name: string; icon: string | null };
  rules: SpaceHomeBand;
  memories: SpaceHomeBand;
  repos: Array<{
    id: string;
    originUrl: string;
    displayName: string | null;
    syncEnabled: boolean;
  }>;
}

// Char-budget control response shape.
interface CharBudgetResponse {
  /** Manager-set value, or null when the workspace uses the server default. */
  budget: number | null;
  /** What actually applies at injection (`budget ?? default`). */
  effectiveBudget: number;
  min: number;
  max: number;
  default: number;
}

// The atom-id prefix that maps back to Convention rows.
const CONVENTION_ATOM_PREFIX = 'ka_conv_';

export type ReviewCatchWindow = '7d' | '30d';

export interface ReviewCatchCountsResponse {
  window: ReviewCatchWindow;
  conventions: Record<string, number>;
}
