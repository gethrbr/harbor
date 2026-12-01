import { ContextAction, ContextEntityType } from '@prisma/client';
import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { AuthRequest } from '@/lib/types/auth';
import { prisma } from '@/lib/utils/db';
import { logError } from '@/lib/utils/promise-safety';
import { asyncHandler } from '@/middleware/async-handler';
import {
  getAtomUsage,
  type AtomUsageSort,
  type AtomUsageWindow,
} from '@/services/atom-usage.service';
import {
  getAtomCiteRate,
  getServeSplit,
} from '@/services/citation-health.service';
import { serviceRegistry } from '@/services/service-registry';
import {
  resolveAtoms,
  type InjectionLogWindow,
} from '@/services/spawn-injection-log.service';

const CONTEXT_ENTITY_TYPES = new Set<string>(Object.values(ContextEntityType));
const CONTEXT_ACTIONS = new Set<string>(Object.values(ContextAction));

// The space home's governance bands.
//
// One endpoint so each count has one definition. Readable by anyone in the workspace
// on the same terms as the `/knowledge` tree and the Library pages it links to:
// it composes those services rather than querying past them, so it cannot show
// a row a person could not already open.
export const getSpaceHome = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId, spaceId } = req.params;

      const data = await serviceRegistry
        .getContextOverviewService()
        .getSpaceHome(workspaceId, spaceId);

      res.json({ success: true, data });
    } catch (error) {
      logError(
        error,
        `ContextOverviewController.getSpaceHome - workspaceId: ${req.params.workspaceId}, spaceId: ${req.params.spaceId}`
      );
      throw error;
    }
  }
);

// The cite-rate bar on `/brain`.
//
// Two reads that are shown together, because either one alone misleads:
// the per-atom cite rate ("of what we served, what got used?") and the
// three-way serve split that explains turns which look like failures and are
// not. It never computes a raw zero-serve rate; the split is the only shape the
// caller gets.
//
// Window follows `getInjectionLog`: '7d' (default) or '30d', with anything else
// falling back rather than 400ing the page render.
export const getCiteRate = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const window: InjectionLogWindow =
        req.query.window === '30d' ? '30d' : '7d';
      const now = new Date();
      const since = new Date(
        now.getTime() - (window === '30d' ? 30 : 7) * 24 * 60 * 60 * 1000
      );

      const [rate, split] = await Promise.all([
        getAtomCiteRate(prisma, workspaceId, since, now),
        getServeSplit(prisma, workspaceId, since, now),
      ]);

      // Labels resolve through the session-drawer resolver, which excludes
      // personal PREFERENCE conventions: this endpoint is reachable
      // by anyone in the workspace, so that exclusion is required here too.
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);
      const labelled = await resolveAtoms(
        prisma,
        workspaceId,
        [
          ...rate.mostUsed.map((a) => a.atomId),
          ...rate.neverUsed.map((a) => a.atomId),
        ],
        readableSpaceIds
      );
      const labels = new Map(labelled.map((a) => [a.atomId, a]));
      const decorate = <T extends { atomId: string }>(rows: readonly T[]) =>
        rows.map((row) => {
          const resolved = labels.get(row.atomId);
          return {
            ...row,
            label: resolved?.label ?? null,
            kind: resolved?.kind ?? null,
            entityId: resolved?.entityId ?? null,
          };
        });

      res.json({
        success: true,
        data: {
          window,
          served: rate.served,
          cited: rate.cited,
          citeRate: rate.citeRate,
          excluded: rate.excluded,
          mostUsed: decorate(rate.mostUsed),
          neverUsed: decorate(rate.neverUsed),
          serveSplit: split,
        },
      });
    } catch (error) {
      logError(
        error,
        `ContextOverviewController.getCiteRate - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

const ATOM_USAGE_WINDOWS = new Set<string>(['7d', '30d', '90d']);
const ATOM_USAGE_SORTS = new Set<string>([
  'leastUsed',
  'mostUsed',
  'recentlyUsed',
]);

/** `?n=` → a number, or undefined when absent/garbage. The service clamps. */
const numericParam = (raw: unknown): number | undefined => {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
};

// The per-atom measurement table: served, cited and last used, sorted and
// paged over the whole window.
//
// Every query param falls back rather than 400ing, like `getCiteRate`, so a
// page render does not fail on a stray `?sort=`. This does not use
// `validateSchema(..., 'query')`: that middleware replaces `req.query` with the
// parsed object, so any param not declared in the schema is stripped.
export const getAtomUsageHandler = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;

      const rawWindow = req.query.window;
      const rawSort = req.query.sort;
      const rawSurface = req.query.surface;

      const data = await getAtomUsage(prisma, workspaceId, {
        readableSpaceIds: await visibleSpaceIds(req.user!.id, workspaceId),
        window:
          typeof rawWindow === 'string' && ATOM_USAGE_WINDOWS.has(rawWindow)
            ? (rawWindow as AtomUsageWindow)
            : '7d',
        sort:
          typeof rawSort === 'string' && ATOM_USAGE_SORTS.has(rawSort)
            ? (rawSort as AtomUsageSort)
            : 'leastUsed',
        // `HOOK_SCRAPE` citations are ~0 by design, so a reading that does
        // not split by surface measures that rather than the loop.
        surface:
          typeof rawSurface === 'string' && rawSurface.trim() !== ''
            ? rawSurface
            : null,
        limit: numericParam(req.query.limit),
        offset: numericParam(req.query.offset),
      });

      res.json({ success: true, data });
    } catch (error) {
      logError(
        error,
        `ContextOverviewController.getAtomUsage - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

// List audit events for the History tab and the Activity feed. Query params:
//   - entityType (optional, ContextEntityType)
//   - entityId (optional, string) - when both passed together, scopes
//     to the drawer-tab view; when neither passed, returns workspace-
//     wide feed for the Activity surface.
//   - cursor (optional, ContextEvent.id) - opaque pagination token
//   - take (optional, number) - default 50, clamped to [1, 200]
// Untyped values fall back silently rather than 400ing (consistent with
// getInjectionLog above) - the UI is the authority on valid values.
// CONTEXT_ACTIONS is exported through the SDK so the FE knows what to
// expect when rendering action labels.
export const getContextEvents = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const rawType = req.query.entityType;
      const rawEntityId = req.query.entityId;
      const rawCursor = req.query.cursor;
      const rawTake = req.query.take;

      const entityType =
        typeof rawType === 'string' && CONTEXT_ENTITY_TYPES.has(rawType)
          ? (rawType as ContextEntityType)
          : undefined;
      const entityId =
        typeof rawEntityId === 'string' && rawEntityId.length > 0
          ? rawEntityId
          : undefined;
      const cursor =
        typeof rawCursor === 'string' && rawCursor.length > 0
          ? rawCursor
          : undefined;
      const take =
        typeof rawTake === 'string' && /^\d+$/.test(rawTake)
          ? Number(rawTake)
          : undefined;

      // Space isolation on the audit feed. The route's only gate
      // is the workspace access check (access, nothing more), and with no
      // `entityType`/`entityId` this returns the WORKSPACE-WIDE feed whose rows
      // carry `trimBodyForAudit`'s 140 characters of every rule body. Two lines,
      // the same two every library controller already has.
      const readableSpaceIds = await visibleSpaceIds(req.user!.id, workspaceId);

      const data = await serviceRegistry.getContextEventService().list({
        workspaceId,
        readableSpaceIds,
        entityType,
        entityId,
        cursor,
        take,
      });

      res.json({
        success: true,
        data: {
          events: data.events,
          nextCursor: data.nextCursor,
          // Surface the action enum so the FE can defensively skip
          // unknown actions (forward-compat with #20 OWNER_CHANGE /
          // #21 RESCOPE going live before the FE bundle ships).
          knownActions: Array.from(CONTEXT_ACTIONS),
        },
      });
    } catch (error) {
      logError(
        error,
        `ContextOverviewController.getContextEvents - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

// REVIEW_CATCH counts per atom.
// Returns a `{conventions}` map of entity-id → catch-count for the
// chosen window. Frontend renders a "Caught N · 7d" chip on library rows
// when count > 0; hidden otherwise so there's no UI noise while the
// producer (PR-review hook) is still in flight.
export const getReviewCatches = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const rawWindow = req.query.window;
      const window = rawWindow === '30d' ? '30d' : '7d';

      const data = await serviceRegistry
        .getContextOverviewService()
        .getReviewCatchCounts(workspaceId, window);

      res.json({ success: true, data });
    } catch (error) {
      logError(
        error,
        `ContextOverviewController.getReviewCatches - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

// Read the workspace char budget.
// Anyone in the workspace can read it (the receipt shows it to everyone); the
// route only gates the write.
export const getCharBudget = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const data = await serviceRegistry
        .getContextOverviewService()
        .getCharBudget(workspaceId);
      res.json({ success: true, data });
    } catch (error) {
      logError(
        error,
        `ContextOverviewController.getCharBudget - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);

// Set / reset the workspace char budget. Gated on manage rights at the route. `budget`
// null resets to the server default; a number is clamped server-side.
export const setCharBudget = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    try {
      const { workspaceId } = req.params;
      const { budget } = req.body as { budget: number | null };
      const data = await serviceRegistry
        .getContextOverviewService()
        .setCharBudget(workspaceId, budget);
      res.json({ success: true, data });
    } catch (error) {
      logError(
        error,
        `ContextOverviewController.setCharBudget - workspaceId: ${req.params.workspaceId}`
      );
      throw error;
    }
  }
);
