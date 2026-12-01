// Keeping an imported site current.
//
// A site added with "Every page under this address" stores that address on
// every page it added (`KnowledgeSource.siteUrl`). Once a day this reads each
// such site again through `KnowledgeSourceService.recheckSite`: unchanged
// pages cost a fetch and no model call, changed pages are re-synced, and pages
// new under the address are added. A site whose pages were all archived is
// not read.
//
// Leader-locked in `setup-cron.ts`: two instances re-checking the same site
// would both add its new pages.

import { KnowledgeSourceStatus } from '@prisma/client';

import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import type { SiteRecheckSummary } from '@/services/knowledge-source.service';
import { serviceRegistry } from '@/services/service-registry';

interface KnowledgeSiteRecheckSummary extends Omit<
  SiteRecheckSummary,
  'deferred'
> {
  sites: number;
  /** Sites skipped because their workspace is over its AI cost ceiling. */
  deferred: number;
  /** Sites whose re-check threw before it finished. */
  errored: number;
  durationMs: number;
}

export async function runKnowledgeSiteRecheckJob(): Promise<KnowledgeSiteRecheckSummary> {
  const start = Date.now();
  const summary: KnowledgeSiteRecheckSummary = {
    sites: 0,
    checked: 0,
    unchanged: 0,
    changed: 0,
    gone: 0,
    failed: 0,
    added: 0,
    deferred: 0,
    errored: 0,
    durationMs: 0,
  };

  const sites = await prisma.knowledgeSource.findMany({
    where: {
      siteUrl: { not: null },
      status: { not: KnowledgeSourceStatus.PAUSED },
    },
    distinct: ['workspaceId', 'siteUrl'],
    select: { workspaceId: true, siteUrl: true },
  });

  const service = serviceRegistry.getKnowledgeSourceService();
  for (const site of sites) {
    if (!site.siteUrl) continue;
    summary.sites++;
    try {
      const result = await service.recheckSite(site.workspaceId, site.siteUrl);
      if (result.deferred) {
        summary.deferred++;
        continue;
      }
      summary.checked += result.checked;
      summary.unchanged += result.unchanged;
      summary.changed += result.changed;
      summary.gone += result.gone;
      summary.failed += result.failed;
      summary.added += result.added;
    } catch (error) {
      // One site failing must not stop the sites after it.
      summary.errored++;
      logger.error('[knowledge-site-recheck] site failed', {
        workspaceId: site.workspaceId,
        siteUrl: site.siteUrl,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  summary.durationMs = Date.now() - start;
  logger.info('[knowledge-site-recheck] complete', summary);
  return summary;
}
