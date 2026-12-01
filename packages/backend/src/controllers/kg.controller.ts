/**
 * Knowledge Graph dev explorer controller.
 *
 * Endpoints for probing the KG: list spaces the caller can see, dump a
 * space's or workspace's full manifest, and run ad-hoc searches. Powers the
 * production "Graph" page (Context/Knowledge-Base), so the parent router is
 * mounted in all environments - every handler enforces SpaceMember /
 * WorkspaceMember access itself rather than relying on a dev-only gate.
 *
 * Route shape:
 *   GET  /v1/kg/spaces - list user's spaces + manifest-present flag
 *   GET  /v1/kg/spaces/:spaceId/manifest - full space manifest (atoms + edges)
 *   POST /v1/kg/spaces/:spaceId/search - ranked search via KG BM25
 *   GET  /v1/kg/workspaces/:workspaceId/manifest - the workspace's atoms + edges, in the Spaces the caller reaches
 */

import { performance } from 'node:perf_hooks';

import { Response } from 'express';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { AuthRequest } from '@/lib/types/auth';
import type { KnowledgeManifest } from '@/lib/types/knowledge-graph';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import {
  publishPerfTiming,
  timeSpan,
  withPerfTiming,
} from '@/lib/utils/perf-timing';
import { asyncHandler } from '@/middleware/async-handler';
import { editionPeople } from '@/services/edition-people';
import {
  isPgSourceOfTruthEnabled,
  recordKgReadFallback,
  stripEmbeddingsIfAsked,
} from '@/services/knowledge-graph.service';
import { serviceRegistry } from '@/services/service-registry';

interface SpaceListEntry {
  id: string;
  name: string;
  workspaceId: string;
  hasManifest: boolean;
  atomCount: number | null;
}

export const listKgSpaces = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const userId = req.user!.id;

    const spaces = await prisma.space.findMany({
      where: { workspace: { ownerId: userId } },
      select: { id: true, name: true, workspaceId: true },
      orderBy: { createdAt: 'desc' },
    });

    const kg = serviceRegistry.getKnowledgeGraphService();

    // `hasManifest` is answered from the atoms' `scope:project:` tags, because
    // a Space's conventions live in the workspace manifest behind a scope tag,
    // not in the per-space manifest. See `getSpaceGraphSnapshot`.
    //
    // Grouped by workspace, with one read per workspace rather than one per
    // space, since this list spans every workspace the caller belongs to.
    const byWorkspace = new Map<string, typeof spaces>();
    for (const p of spaces) {
      const bucket = byWorkspace.get(p.workspaceId);
      if (bucket) bucket.push(p);
      else byWorkspace.set(p.workspaceId, [p]);
    }

    const countsByWorkspace = new Map<string, Map<string, number>>();
    await Promise.all(
      [...byWorkspace.entries()].map(async ([workspaceId, spaces]) => {
        const counts = await kg
          .countAtomsBySpaceScope({
            workspaceId,
            spaceIds: spaces.map((m) => m.id),
          })
          // A workspace whose manifest read fails must not blank the whole menu;
          // its Spaces fall back to "no graph", which is what the caller saw
          // before this endpoint could answer at all.
          .catch(() => new Map<string, number>());
        countsByWorkspace.set(workspaceId, counts);
      })
    );

    const entries: SpaceListEntry[] = spaces.map((p) => {
      const atomCount = countsByWorkspace.get(p.workspaceId)?.get(p.id) ?? 0;
      return {
        id: p.id,
        name: p.name,
        workspaceId: p.workspaceId,
        hasManifest: atomCount > 0,
        atomCount: atomCount > 0 ? atomCount : null,
      };
    });

    return res.json({ spaces: entries });
  }
);

export const getKgManifest = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const startedAt = performance.now();
    const { spaceId } = req.params;
    const space = await prisma.space.findUnique({
      where: { id: spaceId },
      select: { workspaceId: true },
    });
    if (!space) {
      return res.status(404).json({ error: 'Space not found' });
    }

    const kg = serviceRegistry.getKnowledgeGraphService();

    const { result: manifest, spans } =
      await withPerfTiming<KnowledgeManifest | null>(async () => {
        if (isPgSourceOfTruthEnabled()) {
          // Scope-tag read: convention and Fact atoms have a null
          // `spaceId` column, so the Space's atoms are found by scope tag.
          // Reads never write: no space reconcile on the PG path.
          const pg = await timeSpan('pg-snapshot-build', () =>
            kg.getSpaceGraphSnapshot({
              workspaceId: space.workspaceId,
              spaceId,
              omitEmbeddings: true,
            })
          );
          if (pg) return pg;
          // Nothing in scope for this Space → fall back to the object store (global-flag
          // safety), which still holds the task/doc atoms of an older workspace.
          const fromStore = await timeSpan('snapshot-build-fallback', () =>
            kg.getManifestSnapshot({
              workspaceId: space.workspaceId,
              spaceId,
            })
          );
          recordKgReadFallback(
            { workspaceId: space.workspaceId, spaceId },
            fromStore?.atoms.length ?? 0
          );
          return fromStore;
        }

        // Self-heal space drift before serving (revoke-only - see service
        // method docstring for why we don't re-create missing atoms here).
        try {
          await timeSpan('reconcile-space', () =>
            kg.reconcileSpaceAtoms(space.workspaceId, spaceId)
          );
        } catch (err) {
          logger.warn('[kg] space reconcile failed, serving stale manifest', {
            spaceId,
            workspaceId: space.workspaceId,
            error: err instanceof Error ? err.message : 'unknown',
          });
        }

        return timeSpan('snapshot-build', () =>
          kg.getManifestSnapshot({
            workspaceId: space.workspaceId,
            spaceId,
          })
        );
      });

    publishPerfTiming(req, res, 'space-manifest', spans, startedAt);

    return res.json({
      spaceId,
      workspaceId: space.workspaceId,
      manifest,
    });
  }
);

export const getKgWorkspaceManifest = asyncHandler(
  async (req: AuthRequest, res: Response) => {
    const startedAt = performance.now();
    const { workspaceId } = req.params;
    const userId = req.user!.id;

    if (!(await editionPeople().includesPerson(userId, workspaceId))) {
      return res.status(403).json({ error: 'Not in this workspace' });
    }

    // Access is not reach: each of the three reads below keeps only the
    // Spaces this caller reaches, the object store ones too.
    const readableSpaceIds = await visibleSpaceIds(userId, workspaceId);

    const kg = serviceRegistry.getKnowledgeGraphService();

    const { result, spans } = await withPerfTiming(async () => {
      if (isPgSourceOfTruthEnabled()) {
        // Reads never write: no reconcile here. Freshness is held by write-time
        // hooks and the nightly reconcile cron.
        // `omitEmbeddings`: the browser does not use the per-atom vectors, which
        // would be most of the response. Stripped in SQL, so PG never reads or
        // ships them.
        const pg = await timeSpan('pg-snapshot-build', () =>
          kg.getWorkspaceManifestSnapshotFromDb({
            workspaceId,
            omitEmbeddings: true,
            readableSpaceIds,
          })
        );
        if (pg) return pg;
        // No kg_atoms rows yet (never backfilled) → fall back
        // to the object store so a global flag can't blank out an un-backfilled workspace.
        // Backfilled workspaces never hit this and stay off the object store entirely.
        const fromStore = await timeSpan('snapshot-build-fallback', () =>
          kg.getWorkspaceManifestSnapshot({ workspaceId, readableSpaceIds })
        );
        recordKgReadFallback({ workspaceId }, fromStore?.atoms.length ?? 0);
        return stripEmbeddingsIfAsked(fromStore, true);
      }

      // Self-heal before serving: reconcile the manifest against the DB so
      // drift from failed fire-and-forget upsert hooks is repaired the first
      // time someone opens the graph. Reconciliation is idempotent and a no-op on
      // a clean workspace. A reconcile failure (e.g. a transient object-store error) falls
      // back to serving the stale manifest instead of a 500.
      try {
        await timeSpan('reconcile', () =>
          kg.reconcileWorkspaceAtoms(workspaceId)
        );
      } catch (err) {
        logger.warn('[kg] workspace reconcile failed, serving stale manifest', {
          workspaceId,
          error: err instanceof Error ? err.message : 'unknown',
        });
      }

      return timeSpan('snapshot-build', () =>
        kg.getWorkspaceManifestSnapshot({ workspaceId, readableSpaceIds })
      );
    });

    publishPerfTiming(req, res, 'workspace-manifest', spans, startedAt);

    if (!result) {
      return res.json({
        workspaceId,
        manifest: null,
      });
    }

    return res.json({
      workspaceId,
      manifest: {
        schemaVersion: 1,
        workspaceId: result.workspaceId,
        updatedAt: result.updatedAt,
        atoms: result.atoms,
        spaceCount: result.spaceCount,
      },
    });
  }
);
