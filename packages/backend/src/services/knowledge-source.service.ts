import {
  checkSpendGate,
  generateStructuredObject,
  type MeterContext,
} from '@harbor/ai';
import {
  ContextScopeLevel,
  ConventionSource,
  ConventionStatus,
  type KnowledgeSource,
  KnowledgeSourceStatus,
  KnowledgeSourceType,
  Prisma,
} from '@prisma/client';

import { visibleSpaceIds } from '@/lib/authz/knowledge-scope';
import { KG_EXTRACTION_MODEL } from '@/lib/constants/kg-models';
import {
  contentReadTo,
  isContentTruncated,
  MAX_SOURCE_CONTENT_CHARS,
  readUpTo,
} from '@/lib/constants/knowledge-source';
import { learningKindForCaptureKind } from '@/lib/kg/capture-kind';
import { ExtractedKnowledgeSchema } from '@/lib/kg/knowledge-extraction-contract';
import { workspacePii } from '@/lib/kg/workspace-people';
import {
  draftReviewCalls,
  draftReviewEnabled,
} from '@/lib/knowledge/draft-review-calls';
import { extractRules, ruleBudget } from '@/lib/knowledge/extract-rules';
import {
  readWebPage,
  UnreadablePageError,
  type WebPage,
} from '@/lib/knowledge/read-web-page';
import {
  SITE_PAGES_PER_HOUR,
  sitePagesLeft,
  takeSitePages,
} from '@/lib/knowledge/site-page-budget';
import { discoverSitePages } from '@/lib/knowledge/site-pages';
import logger from '@/lib/utils/logger';
import { AppError } from '@/middleware/error-handler';

import { BaseService } from './base.service';
import { serviceRegistry } from './service-registry';
import { groundedQuote } from './sources/quote';
import { editionLimits } from './usage-limits';

export interface KnowledgeSourceFilters {
  status?: KnowledgeSourceStatus;
  scopeLevel?: ContextScopeLevel;
  spaceId?: string;
}

/**
 * Where a source was dropped, resolved to the scope rung that decides who reads
 * the rules it produces. Always built by {@link KnowledgeSourceService.resolveDropScope}.
 *
 * The four fields travel together on purpose. Before drop targets the create path
 * forwarded `spaceId` from the request but never set `scopeLevel`, and
 * `buildScopeFilters` (context-scoping.service.ts) ORs on `scopeLevel`, not on
 * the FK - so a source tagged with a space still injected workspace-wide. It
 * looked like it worked in the row, in the API response and in the UI. Keeping
 * them in one object is what makes that pair unrepresentable when desynced.
 */
export interface ResolvedDropScope {
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
  /** Tidying only: a folder tidies, its space scopes. */
}

/** What the caller asked for. One of these, not a scope triple. */
interface DropTargetInput {
  workspaceId: string;
  spaceId?: string | null;
}

export interface CreateKnowledgeSourceInput {
  name: string;
  sourceType: KnowledgeSourceType;
  content?: string;
  url?: string;
  // Original-file metadata, set only when a FILE source is created via upload.
  fileName?: string;
  mimeType?: string;
  fileSizeBytes?: number;
  tags?: string[];
  // Never assembled by hand - see resolveDropScope. There is deliberately no
  // way to pass a `spaceId` here without the `scopeLevel` that gives it
  // meaning.
  scope: ResolvedDropScope;
  workspaceId: string;
  createdById: string;
}

/** "Every page under this address": one source per page. See `createSite`. */
export interface CreateKnowledgeSiteInput {
  url: string;
  tags?: string[];
  scope: ResolvedDropScope;
  workspaceId: string;
  createdById: string;
}

export interface CreatedKnowledgeSite {
  sources: KnowledgeSourceWithRelations[];
  /** Pages found but not added, each with the reason a person can act on. */
  skipped: { url: string; reason: string }[];
  /** Pages under the address, before the page cap. */
  foundTotal: number;
}

/** What one site's daily re-check did. */
export interface SiteRecheckSummary {
  /** Pages read again. */
  checked: number;
  /** Read, same text: no model call. */
  unchanged: number;
  /** Read, new text: re-synced. */
  changed: number;
  /** Could not be read any more (a 404, a thin page): the row says why. */
  gone: number;
  /** A server error, a timeout or a failed extraction: tried again tomorrow. */
  failed: number;
  /** New pages under the address, added. */
  added: number;
  /** Skipped: the workspace is over its AI cost ceiling. */
  deferred: boolean;
}

export interface UpdateKnowledgeSourceInput {
  name?: string;
  tags?: string[];
  status?: KnowledgeSourceStatus;
  /** The body. Editing it stamps `contentUpdatedAt`; see `update()`. */
  content?: string;
}

export interface KnowledgeSourceStats {
  total: number;
  active: number;
  paused: number;
  error: number;
  totalExtractedConventions: number;
}

const KNOWLEDGE_SOURCE_INCLUDE = {
  createdBy: {
    select: { id: true, name: true, email: true, avatar: true },
  },
  space: {
    select: { id: true, name: true },
  },
  _count: {
    select: { conventions: true },
  },
} satisfies Prisma.KnowledgeSourceInclude;

type KnowledgeSourceRow = Prisma.KnowledgeSourceGetPayload<{
  include: typeof KNOWLEDGE_SOURCE_INCLUDE;
}>;

/**
 * The honesty field, on every shape that describes a source.
 *
 * `null` = the whole document is stored. A number = only its first N characters
 * are, and N is the ceiling that applied. Sending the ceiling rather than a bare
 * boolean means the copy can name the number without the frontend keeping a
 * second copy of it - the drift that made the upload ceiling and the paste
 * ceiling two constants in the first place.
 */
interface ContentTruncation {
  contentTruncatedAt: number | null;
}

type KnowledgeSourceWithRelations = KnowledgeSourceRow & ContentTruncation;

/**
 * A row of the list (`GET /context/sources`): every column but `content`.
 * Named field by field, so a column added later stays out until someone
 * decides the list should carry it.
 */
const KNOWLEDGE_SOURCE_LIST_SELECT = {
  id: true,
  name: true,
  sourceType: true,
  url: true,
  fileName: true,
  mimeType: true,
  fileSizeBytes: true,
  tags: true,
  status: true,
  lastExtractedAt: true,
  extractionError: true,
  extractionAttempts: true,
  nextRetryAt: true,
  retryNotifiedAt: true,
  contentUpdatedAt: true,
  siteUrl: true,
  lastReadAt: true,
  scopeLevel: true,
  workspaceId: true,
  spaceId: true,
  folderId: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
  ...KNOWLEDGE_SOURCE_INCLUDE,
} satisfies Prisma.KnowledgeSourceSelect;

export type KnowledgeSourceListItem = Prisma.KnowledgeSourceGetPayload<{
  select: typeof KNOWLEDGE_SOURCE_LIST_SELECT;
}> &
  ContentTruncation;

// The `/knowledge` tree. Deliberately excludes
// `content`: a source carries up to 500k characters and the tree shows none of
// it, so including it would make the payload scale with corpus size.
const KNOWLEDGE_TREE_SOURCE_SELECT = {
  id: true,
  name: true,
  sourceType: true,
  status: true,
  url: true,
  fileName: true,
  fileSizeBytes: true,
  tags: true,
  lastExtractedAt: true,
  extractionError: true,
  // The row says when a link was last read, and whether it is a
  // page of a site Harbor re-checks every day.
  lastReadAt: true,
  siteUrl: true,
  scopeLevel: true,
  spaceId: true,
  createdById: true,
  // The person, not only their id, so the `Added by` filter can name them.
  // Same four columns that rules and memories select.
  createdBy: { select: { id: true, name: true, email: true, avatar: true } },
  createdAt: true,
  // The row says how many rules a source has, so a rule Re-sync
  // retired or a person archived is not one of them.
  _count: {
    select: {
      conventions: { where: { status: { not: ConventionStatus.ARCHIVED } } },
    },
  },
} satisfies Prisma.KnowledgeSourceSelect;

type KnowledgeTreeSourceRow = Prisma.KnowledgeSourceGetPayload<{
  select: typeof KNOWLEDGE_TREE_SOURCE_SELECT;
}>;

export type KnowledgeTreeSource = Omit<KnowledgeTreeSourceRow, '_count'> &
  ContentTruncation & {
    conventionCount: number;
    /**
     * The cap rule extraction read to when the stored body is longer than
     * it (`UsageCaps.sourceReadChars`), else `null`. Tree-only: the tree is the one screen that says it.
     */
    contentReadTo: number | null;
  };

// `KnowledgeTreeDoc` and `KnowledgeTreeFolder` are GONE.
// `DocFolder` served docs AND `KnowledgeSource`, so dropping the Doc model takes
// the folder tree with it and a space flattens to one list of sources. Safe on
// the scope key because `resolveDropScope` already had a `spaceId` arm - the
// folder was tidiness, never reach.

export interface KnowledgeTreeSpace {
  id: string;
  name: string;
  /** `Space.icon` - the space's emoji, already stored. */
  icon: string | null;
  /** Every source in this space. Flat since D-1 dropped the folder tree. */
  sources: KnowledgeTreeSource[];
  /**
   * Live rules distilled at this space's rung, for the space card.
   *
   * Scope-exact, not cumulative: a plain `spaceId` equality, so it counts
   * rules scoped to this space and never the workspace-wide ones above it.
   * That matches the sidebar's Rules badge and `/context/rules?space=`.
   */
  rulesLive: number;
}

export interface KnowledgeTree {
  workspaceRoot: { sources: KnowledgeTreeSource[] };
  spaces: KnowledgeTreeSpace[];
}

const toTreeSource = (
  { _count, ...source }: KnowledgeTreeSourceRow,
  storedChars: ReadonlyMap<string, number>,
  readChars: number | null
): KnowledgeTreeSource => ({
  ...source,
  conventionCount: _count.conventions,
  contentTruncatedAt: isContentTruncated(storedChars.get(source.id))
    ? MAX_SOURCE_CONTENT_CHARS
    : null,
  contentReadTo: contentReadTo(storedChars.get(source.id), readChars),
});

/**
 * The same fact for the shapes that already carry the body: `content` is a
 * plain column on every `include`-shaped read, so those paths measure it
 * directly instead of paying for the tree's extra query.
 */
const withTruncation = (
  source: KnowledgeSourceRow
): KnowledgeSourceWithRelations => ({
  ...source,
  contentTruncatedAt: isContentTruncated(source.content?.length)
    ? MAX_SOURCE_CONTENT_CHARS
    : null,
});

const push = <T>(map: Map<string, T[]>, key: string, value: T): void => {
  const existing = map.get(key);
  if (existing) {
    existing.push(value);
    return;
  }
  map.set(key, [value]);
};

/** Pages of one site read at a time. Extraction stays one page at a time. */
const SITE_READ_CONCURRENCY = 4;

/** Why a site page was not read: the workspace's hourly page budget is spent. */
const SITE_BUDGET_SPENT = `Harbor reads up to ${SITE_PAGES_PER_HOUR} site pages an hour for each workspace, and this workspace has used them. Try again later, or add a page on its own.`;

/**
 * No new page read starts after this. With the 15 s fetch timeout the dialog
 * waits at most ~45 s (the load balancer allows 300, `infra/modules/alb`).
 */
const SITE_READ_BUDGET_MS = 30_000;

/**
 * The tag every page of one site import carries: host and path, e.g.
 * `gethrbr.com/docs`. Folders were removed (D-1), and a tag is how a person
 * finds the pages of one site again on /knowledge.
 */
const siteTag = (url: string): string => {
  const parsed = new URL(url);
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.hostname.replace(/^www\./, '')}${path}`.slice(0, 50);
};

/** A page's row name: its title, else its address. The column is 100 wide. */
const pageName = (page: WebPage): string =>
  (page.title?.trim() || page.url.replace(/^https?:\/\//, '')).slice(0, 100);

// Extraction retry policy.
// A failed extraction is retried on an exponential backoff up to the cap,
// after which auto-retry stops and the owner is notified once. ERROR is not
// terminal; the knowledge-source-retry sweep drains due rows.
export const MAX_EXTRACTION_ATTEMPTS = 5;

// Backoff applied after the Nth failed attempt (index = attempt - 1, capped at
// the last entry). attempt 1 → 1m, 2 → 5m, 3 → 15m, 4 → 1h. The 5th failure
// reaches the cap and is not rescheduled.
const RETRY_BACKOFF_MS: readonly number[] = [
  60_000, // 1m
  5 * 60_000, // 5m
  15 * 60_000, // 15m
  60 * 60_000, // 1h
];

export const computeNextRetryAt = (attempts: number, now: Date): Date => {
  const idx = Math.min(Math.max(attempts - 1, 0), RETRY_BACKOFF_MS.length - 1);
  return new Date(now.getTime() + RETRY_BACKOFF_MS[idx]);
};

/**
 * A sync's outcome never lands on a source a person paused while it ran, so a
 * read that finishes after Pause cannot put the source back to ACTIVE or ERROR.
 */
const NOT_PAUSED = {
  status: { not: KnowledgeSourceStatus.PAUSED },
} as const;

export class KnowledgeSourceService extends BaseService {
  /**
   * A sync's outcome, unless a person paused the source while it ran: the
   * PAUSED filter rides in the WHERE, and "no row matched" is that case.
   */
  private async updateUnlessPaused(
    id: string,
    data: Prisma.KnowledgeSourceUpdateInput
  ): Promise<void> {
    await this.updateIfStill({ id, ...NOT_PAUSED }, data);
  }

  /** `update` whose extra filters may match nothing; that is a skip, not a 404. */
  private async updateIfStill(
    where: Prisma.KnowledgeSourceWhereUniqueInput,
    data: Prisma.KnowledgeSourceUpdateInput
  ): Promise<void> {
    try {
      await this.prisma.knowledgeSource.update({ where, data });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        logger.info(
          '[knowledge-source] sync outcome skipped: the source changed state first',
          {
            sourceId: where.id,
          }
        );
        return;
      }
      throw error;
    }
  }

  /**
   * The sources at the workspace root and in `readableSpaceIds`, the
   * caller's Spaces from `visibleSpaceIds`: the same reach as
   * {@link getKnowledgeTree}. No `content`: the by-id read carries the body.
   *
   * This read was filtered by workspace
   * only and returned whole rows, so anyone in the workspace got the full text (up to 500K
   * characters) of every source in Spaces they are not in.
   */
  async list(
    workspaceId: string,
    readableSpaceIds: readonly string[],
    filters?: KnowledgeSourceFilters
  ): Promise<KnowledgeSourceListItem[]> {
    const where: Prisma.KnowledgeSourceWhereInput = {
      workspaceId,
      OR: [{ spaceId: null }, { spaceId: { in: [...readableSpaceIds] } }],
      ...(filters?.status && { status: filters.status }),
      ...(filters?.scopeLevel && { scopeLevel: filters.scopeLevel }),
      ...(filters?.spaceId && { spaceId: filters.spaceId }),
    };

    const [sources, storedChars] = await Promise.all([
      this.prisma.knowledgeSource.findMany({
        where,
        select: KNOWLEDGE_SOURCE_LIST_SELECT,
        orderBy: { createdAt: 'desc' },
      }),
      this.longSourceChars(workspaceId, null),
    ]);

    return sources.map((source) => ({
      ...source,
      contentTruncatedAt: isContentTruncated(storedChars.get(source.id))
        ? MAX_SOURCE_CONTENT_CHARS
        : null,
    }));
  }

  /**
   * The stored length of every source long enough to matter: past the read
   * cap when there is one, else at the storage ceiling. Ids and lengths only.
   *
   * The tree's `select` omits `content` (a source holds up to 500k characters),
   * so the length is measured in the database and no body crosses the wire.
   *
   * Raw SQL because Prisma has no `length()` in a select. Kept narrow: one
   * table, one workspace, one column, since raw SQL is where a dropped relation
   * hides from `tsc`.
   */
  private async longSourceChars(
    workspaceId: string,
    readChars: number | null
  ): Promise<ReadonlyMap<string, number>> {
    const longerThan = readChars ?? MAX_SOURCE_CONTENT_CHARS - 1;
    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; chars: number }>
    >`
      SELECT id, length(content) AS chars FROM "knowledge_sources"
      WHERE "workspaceId" = ${workspaceId}
        AND length(content) > ${longerThan}
    `;
    return new Map(rows.map((row) => [row.id, Number(row.chars)]));
  }

  /**
   * Everything `/knowledge` renders, in one call.
   *
   * Docs come from `SpaceService.getSpaceDocsWithFolders` rather than a
   * query written here. That method carries the audited doc-visibility filter
   * (PRIVATE / allowedViewerIds / WORKSPACE-person / AI-employee exclusion);
   * re-deriving it is how a doc surface ends up leaking or over-hiding. The
   * per-space loop is deliberate - the caller still makes ONE request, and
   * the alternative is a second copy of that filter.
   */
  async getKnowledgeTree(
    workspaceId: string,
    userId: string
  ): Promise<KnowledgeTree> {
    const readableSpaceIds = await visibleSpaceIds(userId, workspaceId);

    const { sourceReadChars } = await editionLimits().caps(workspaceId);
    const [spaces, sources, ruleCounts, storedChars] = await Promise.all([
      this.prisma.space.findMany({
        where: { workspaceId, id: { in: readableSpaceIds } },
        select: { id: true, name: true, icon: true },
        orderBy: { name: 'asc' },
      }),
      // `content` is excluded on purpose: a source holds up to 500k chars and
      // the tree renders none of it.
      this.prisma.knowledgeSource.findMany({
        where: {
          workspaceId,
          OR: [{ spaceId: null }, { spaceId: { in: readableSpaceIds } }],
        },
        select: KNOWLEDGE_TREE_SOURCE_SELECT,
        orderBy: { createdAt: 'desc' },
      }),
      // Live rules per space, for the space cards. Grouped rather than
      // counted per space so six spaces cost one query, and filtered to the
      // readable set so the card cannot leak the existence of a space this user
      // cannot open.
      this.prisma.convention.groupBy({
        by: ['spaceId'],
        where: {
          workspaceId,
          status: ConventionStatus.ACTIVE,
          spaceId: { in: readableSpaceIds },
          // The card must count what `/context/rules?space=` LISTS, and
          // that list excludes personal preferences
          // (`ConventionService.buildListWhere`). Without this the two agree only
          // while no space-scoped PREFERENCE exists - zero today, one careless
          // capture away from a card that says 43 over a page that lists 42.
        },
        _count: { _all: true },
      }),
      // The tree is where a user decides whether a document is
      // "in". A row that is half-stored has to say so HERE, because the next
      // thing that reads `content` is an Ask the user will believe. And a
      // row read only up to the cap says that too.
      this.longSourceChars(workspaceId, sourceReadChars),
    ]);

    const rulesLiveBySpace = new Map<string, number>(
      ruleCounts.flatMap((row) =>
        row.spaceId ? [[row.spaceId, row._count._all] as const] : []
      )
    );

    const sourcesBySpace = new Map<string, KnowledgeTreeSource[]>();
    const workspaceRootSources: KnowledgeTreeSource[] = [];

    for (const source of sources) {
      const item = toTreeSource(source, storedChars, sourceReadChars);
      if (source.spaceId) {
        push(sourcesBySpace, source.spaceId, item);
      } else {
        workspaceRootSources.push(item);
      }
    }

    // D-1 - no second query. The folder/doc arm called into
    // `SpaceService.getSpaceDocsWithFolders` once per space; the tree is
    // now built entirely from the two reads above.
    const tree = spaces.map((space) => ({
      id: space.id,
      name: space.name,
      icon: space.icon,
      rulesLive: rulesLiveBySpace.get(space.id) ?? 0,
      sources: sourcesBySpace.get(space.id) ?? [],
    }));

    return {
      // The workspace root holds the sources filed against no space -
      // `KnowledgeSource.spaceId` is nullable, which is what makes that rung
      // representable at all.
      workspaceRoot: { sources: workspaceRootSources },
      spaces: tree,
    };
  }

  async getById(
    id: string,
    workspaceId: string
  ): Promise<KnowledgeSourceWithRelations> {
    const source = await this.prisma.knowledgeSource.findFirst({
      where: { id, workspaceId },
      include: KNOWLEDGE_SOURCE_INCLUDE,
    });

    if (!source) {
      throw new AppError('Knowledge source not found', 404);
    }

    return withTruncation(source);
  }

  /**
   * Turn "where the user dropped this" into the scope rung that decides which
   * agents read the rules it produces.
   *
   * Scope is derived here and never read off the request: a client cannot widen
   * its own reach by sending `scopeLevel: WORKSPACE` alongside a space, and
   * the `spaceId`/`scopeLevel` pair cannot desync.
   *
   * A `folderId` throws (400) rather than falling through to the workspace-root
   * arm, which would silently publish a space-scoped file workspace-wide.
   */
  async resolveDropScope(target: DropTargetInput): Promise<ResolvedDropScope> {
    if ('folderId' in target && (target as { folderId?: unknown }).folderId) {
      throw new AppError(
        'Knowledge folders no longer exist - drop onto a space instead',
        400
      );
    }

    if (target.spaceId) {
      const space = await this.prisma.space.findFirst({
        where: { id: target.spaceId, workspaceId: target.workspaceId },
        select: { id: true },
      });

      if (!space) {
        throw new AppError('Space not found', 404);
      }

      return {
        scopeLevel: ContextScopeLevel.PROJECT,
        spaceId: space.id,
      };
    }

    // The workspace root - sources filed against no space.
    return {
      scopeLevel: ContextScopeLevel.WORKSPACE,
      spaceId: null,
    };
  }

  /**
   * The reading is the AI the uploader asked for, so the
   * guards that would refuse it (the daily cap, the monthly budget) are asked
   * before the page is fetched or a row is written, as the count is. Asked
   * only by the model call, the upload would be accepted and its reading
   * refused in the background ("Couldn't read" on the row), where an up-front
   * refusal shows the reset time.
   */
  private async assertReadingAllowed(
    createdById: string,
    workspaceId: string
  ): Promise<void> {
    await checkSpendGate({
      workspaceId,
      userId: createdById,
      operation: 'intelligence',
    });
  }

  async create(
    input: CreateKnowledgeSourceInput
  ): Promise<KnowledgeSourceWithRelations> {
    // Refused before the page is fetched or a row exists.
    await editionLimits().ensureUploadAllowed(
      input.createdById,
      input.workspaceId
    );
    await this.assertReadingAllowed(input.createdById, input.workspaceId);

    // A link is read NOW, in the request, and its text stored like a paste's.
    // Read in the background, a page Harbor cannot read became an ERROR row the
    // list shows as "Draft", with the reason nowhere on screen; read here, the
    // dialog shows it. Stored, the text is searchable by Ask and the retry
    // sweep re-runs the model without fetching the page again.
    const content =
      input.content ??
      (input.sourceType === KnowledgeSourceType.URL && input.url
        ? (await readWebPage(input.url, input.workspaceId)).text
        : null);

    const source = await this.createRow({ ...input, content });

    // Fire-and-forget extraction
    this.triggerExtraction(source.id, input.workspaceId).catch((error) => {
      logger.error('Background extraction failed', {
        error: error instanceof Error ? error.message : String(error),
        sourceId: source.id,
        workspaceId: input.workspaceId,
      });
    });

    return withTruncation(source);
  }

  /**
   * "Every page under this address": find the site's pages, read them, and add
   * one source per page.
   *
   * One source per page, so each keeps its own 20-rule budget and Re-sync.
   * Pages are read a few at a time but extracted one after another, so dedup
   * sees the drafts of earlier pages. Every page read counts against the
   * workspace's hourly page budget (`site-page-budget.ts`); with none left,
   * nothing is fetched, not even the sitemap.
   */
  async createSite(
    input: CreateKnowledgeSiteInput
  ): Promise<CreatedKnowledgeSite> {
    if (sitePagesLeft(input.workspaceId) <= 0) {
      throw new AppError(SITE_BUDGET_SPENT, 429);
    }

    // A site is one upload, and reads its first pages up to the page cap;
    // `foundTotal` still says how many were under the address.
    await editionLimits().ensureUploadAllowed(
      input.createdById,
      input.workspaceId
    );
    await this.assertReadingAllowed(input.createdById, input.workspaceId);
    const cap = (await editionLimits().caps(input.workspaceId)).sitePages;
    const found = await discoverSitePages(input.url, input.workspaceId);
    const foundTotal = found.foundTotal;
    const pages = found.pages.slice(0, cap);

    // A page already added from a link is skipped, so importing a site twice,
    // or after adding one of its pages, does not double its rules.
    const existing = await this.prisma.knowledgeSource.findMany({
      where: {
        workspaceId: input.workspaceId,
        url: { in: pages },
        status: { not: KnowledgeSourceStatus.PAUSED },
      },
      select: { url: true },
    });
    const alreadyAdded = new Set(existing.map((row) => row.url));

    const skipped: CreatedKnowledgeSite['skipped'] = [];
    const notAdded = pages.filter((page) => {
      if (!alreadyAdded.has(page)) return true;
      skipped.push({ url: page, reason: 'Already added' });
      return false;
    });

    const granted = takeSitePages(input.workspaceId, notAdded.length);
    const toRead = notAdded.slice(0, granted);
    for (const page of notAdded.slice(granted)) {
      skipped.push({ url: page, reason: SITE_BUDGET_SPENT });
    }

    const read = await this.readPages(toRead, input.workspaceId, skipped);

    if (read.length === 0) {
      throw new AppError(
        skipped.length > 0
          ? `No page under this address could be added. ${skipped[0].url}: ${skipped[0].reason}`
          : 'No pages were found under this address',
        400
      );
    }

    const tags = [
      ...new Set([...(input.tags ?? []), siteTag(input.url)]),
    ].slice(0, 10);

    const sources: KnowledgeSourceWithRelations[] = [];
    for (const page of read) {
      const row = await this.createRow({
        name: pageName(page),
        sourceType: KnowledgeSourceType.URL,
        url: page.url,
        content: page.text,
        // What the daily re-check reads again.
        siteUrl: input.url,
        tags,
        scope: input.scope,
        workspaceId: input.workspaceId,
        createdById: input.createdById,
      });
      sources.push(withTruncation(row));
    }

    void this.extractInOrder(
      sources.map((source) => source.id),
      input.workspaceId
    );

    return { sources, skipped, foundTotal };
  }

  /** Read `pages` a few at a time, within the time budget; failures land in `skipped`. */
  private async readPages(
    pages: readonly string[],
    workspaceId: string,
    skipped: CreatedKnowledgeSite['skipped']
  ): Promise<WebPage[]> {
    const results: (WebPage | null)[] = new Array(pages.length).fill(null);
    const deadline = Date.now() + SITE_READ_BUDGET_MS;
    let next = 0;

    const worker = async (): Promise<void> => {
      while (next < pages.length) {
        const index = next++;
        if (Date.now() > deadline) {
          skipped.push({
            url: pages[index],
            reason: `Harbor stopped reading after ${SITE_READ_BUDGET_MS / 1000} seconds. Add it on its own.`,
          });
          continue;
        }
        try {
          results[index] = await readWebPage(pages[index], workspaceId);
        } catch (error) {
          skipped.push({
            url: pages[index],
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
    };

    await Promise.all(
      Array.from(
        { length: Math.min(SITE_READ_CONCURRENCY, pages.length) },
        worker
      )
    );

    // In the site's own order, whatever order the reads finished in.
    return results.filter((page): page is WebPage => page !== null);
  }

  private async extractInOrder(
    ids: readonly string[],
    workspaceId: string
  ): Promise<void> {
    for (const id of ids) {
      try {
        await this.triggerExtraction(id, workspaceId);
      } catch (error) {
        // Recorded on the row and retried by the sweep; one page failing must
        // not stop the pages after it.
        logger.error('Site page extraction failed', {
          error: error instanceof Error ? error.message : String(error),
          sourceId: id,
          workspaceId,
        });
      }
    }
  }

  private createRow(
    input: Omit<CreateKnowledgeSourceInput, 'content'> & {
      content: string | null;
      siteUrl?: string;
    }
  ): Promise<KnowledgeSourceRow> {
    return this.prisma.knowledgeSource.create({
      data: {
        name: input.name,
        sourceType: input.sourceType,
        content: input.content,
        url: input.url ?? null,
        siteUrl: input.siteUrl ?? null,
        // A link's text is read just before its row is made, never later.
        lastReadAt:
          input.sourceType === KnowledgeSourceType.URL && input.content !== null
            ? new Date()
            : null,
        fileName: input.fileName ?? null,
        mimeType: input.mimeType ?? null,
        fileSizeBytes: input.fileSizeBytes ?? null,
        tags: input.tags ?? [],
        // The whole triple lands together - triggerExtraction copies it verbatim
        // onto every Convention it writes (see the `scopeLevel: source.scopeLevel`
        // block below), so a wrong pair here is a wrong pair on every rule.
        scopeLevel: input.scope.scopeLevel,
        workspaceId: input.workspaceId,
        spaceId: input.scope.spaceId,
        createdById: input.createdById,
      },
      include: KNOWLEDGE_SOURCE_INCLUDE,
    });
  }

  async update(
    id: string,
    workspaceId: string,
    data: UpdateKnowledgeSourceInput
  ): Promise<KnowledgeSourceWithRelations> {
    const existing = await this.prisma.knowledgeSource.findFirst({
      where: { id, workspaceId },
    });

    if (!existing) {
      throw new AppError('Knowledge source not found', 404);
    }

    /**
     * Only a real body change stamps `contentUpdatedAt`.
     *
     * That column exists to answer one question - *were these rules distilled
     * from text that still exists?* and `updatedAt` cannot answer it, because
     * a rename or a retag bumps it too. Stamping on every PATCH would make
     * renaming a document read as *your conventions are stale*, which is the
     * kind of false alarm that teaches people to ignore the true one.
     *
     * Compared against the CURRENT row, so saving an unchanged body is a
     * no-op rather than a fresh staleness claim.
     */
    const contentChanged =
      data.content !== undefined && data.content !== existing.content;

    const updated = await this.prisma.knowledgeSource.update({
      where: { id },
      data: contentChanged ? { ...data, contentUpdatedAt: new Date() } : data,
      include: KNOWLEDGE_SOURCE_INCLUDE,
    });

    // The rules this source produced are still live and still injected - the
    // text they came from just moved. Bumping the version is deliberate: an
    // edited body changes what a `/knowledge` reader sees, and the counter is
    // monotonic, so over-bumping is the cheap-correct direction.
    if (contentChanged) {
      void serviceRegistry.getContextVersionService().bump(workspaceId);
    }

    return withTruncation(updated);
  }

  async archive(
    id: string,
    workspaceId: string
  ): Promise<KnowledgeSourceWithRelations> {
    const existing = await this.prisma.knowledgeSource.findFirst({
      where: { id, workspaceId },
    });

    if (!existing) {
      throw new AppError('Knowledge source not found', 404);
    }

    // A live rule goes through `archive()`, which takes it out of recall and says
    // why. A bulk update alone would leave it served until the next heal.
    const liveRules = await this.prisma.convention.findMany({
      where: { sourceId: id, workspaceId, status: ConventionStatus.ACTIVE },
      select: { id: true },
    });
    for (const rule of liveRules) {
      await serviceRegistry
        .getConventionService()
        .archive(rule.id, workspaceId);
    }

    // Archive linked conventions
    await this.prisma.convention.updateMany({
      where: { sourceId: id },
      data: { status: ConventionStatus.ARCHIVED },
    });

    // Archiving a source archives its (possibly ACTIVE)
    // conventions directly here, bypassing convention.service's bump. Bump
    // contextVersion so a client caching the bundle drops the now-archived
    // rules on its next poll instead of injecting them until an unrelated
    // mutation bumps.
    // Over-bumping is the cheap-correct direction (monotonic counter).
    void serviceRegistry.getContextVersionService().bump(workspaceId);

    const archived = await this.prisma.knowledgeSource.update({
      where: { id },
      data: { status: KnowledgeSourceStatus.PAUSED },
      include: KNOWLEDGE_SOURCE_INCLUDE,
    });

    return withTruncation(archived);
  }

  /**
   * Extract conventions from a knowledge source via the LLM.
   *
   * `requestedBy` is the person who asked for this run when it is not the
   * uploader (a Re-sync by a different person); the run is metered to them.
   */
  async triggerExtraction(
    id: string,
    workspaceId: string,
    requestedBy?: string
  ): Promise<number> {
    const source = await this.prisma.knowledgeSource.findFirst({
      where: { id, workspaceId },
    });

    if (!source) {
      throw new AppError('Knowledge source not found', 404);
    }

    try {
      const stored = await this.sourceText(source);
      // Under a read cap the model reads the first part; the whole stored
      // text stays searchable by Ask, and the tree says what was read
      // (`contentReadTo`).
      const { sourceReadChars } = await editionLimits().caps(workspaceId);
      const content = readUpTo(stored, sourceReadChars);

      // The person who asked is counted. Extraction is the AI the uploader
      // asked for, so it is metered to the row's creator and counts against
      // that person's budget, if the edition has one (`intelligence` is a
      // budgeted operation). The retry sweep and the site re-check meter the
      // same person, whose upload it still is. A Re-sync by a different person is
      // metered to that person, not to the uploader.
      const meter: MeterContext = {
        workspaceId,
        userId: requestedBy ?? source.createdById,
        feature: 'intelligence',
      };

      const pii = await workspacePii(workspaceId);

      // The whole document, in parts when it is long. Each part is
      // one call; the transience gate, the quote guard, dedup against every
      // draft and live rule in the workspace, and the length-based budget all
      // run inside `extractRules`, so the eval runs the same code.
      const extraction = await extractRules({
        text: content,
        name: source.name,
        generate: async ({ systemPrompt, prompt }) => {
          const result = await generateStructuredObject({
            prompt,
            systemPrompt,
            schema: ExtractedKnowledgeSchema,
            schemaName: 'extracted_knowledge',
            provider: KG_EXTRACTION_MODEL.provider,
            model: KG_EXTRACTION_MODEL.model,
            temperature: 0.2,
            maxTokens: 4096,
            meter: meter,
            // Whole documents, verbatim - the same raw-third-party-text shape
            // as the distiller, and the extracted items are stored as atoms. A
            // handbook or a runbook names its owners throughout, so this is
            // the site where masking the workspace's people earns the most.
            pii,
          });
          return result.data.items;
        },
        loadKnownBodies: async () =>
          (
            await this.prisma.convention.findMany({
              where: {
                workspaceId,
                status: {
                  in: [ConventionStatus.ACTIVE, ConventionStatus.DRAFT],
                },
              },
              // Newest first: the review's nearest-rule search reads the
              // newest few thousand.
              orderBy: { updatedAt: 'desc' },
              select: { body: true },
            })
          ).map((rule) => rule.body),
        // Drop what a person would only dismiss, each draft shown
        // beside the rule nearest it in meaning. Fails open.
        review: draftReviewEnabled()
          ? draftReviewCalls({ workspaceId, meter, pii })
          : undefined,
      });
      if (extraction.review) {
        const { dropped, failedBatches, embedded, errors } = extraction.review;
        logger.info('[knowledge-source] draft review', {
          sourceId: id,
          workspaceId,
          dropped: dropped.length,
          reasons: dropped.reduce<Record<string, number>>((count, drop) => {
            count[drop.reason] = (count[drop.reason] ?? 0) + 1;
            return count;
          }, {}),
          failedBatches,
          embedded,
        });
        if (errors.length > 0) {
          logger.warn('[knowledge-source] draft review failed open', {
            sourceId: id,
            workspaceId,
            errors,
          });
        }
      }
      if (extraction.droppedByQuote > 0) {
        logger.info('[knowledge-source] quote guard dropped items', {
          sourceId: id,
          workspaceId,
          parts: extraction.parts,
          dropped: extraction.droppedByQuote,
          kept: extraction.lasting - extraction.droppedByQuote,
        });
      }

      const toCreate = extraction.rules;
      let createdCount = 0;

      for (const conv of toCreate) {
        await this.prisma.convention.create({
          data: {
            body: conv.body,
            category: conv.category,
            // The per-row capture kind, replacing the blanket CONVENTION
            // this path stamped on everything (including facts and decisions)
            // before. The mapping is shared with the connector path,
            // so a GOTCHA read out of an uploaded runbook and one read out of a
            // Slack thread are the same kind of thing.
            kind: learningKindForCaptureKind(conv.kind),
            // Provenance, half of it: the verbatim span the row rests on.
            // `context` is written by nothing else on this path and is not in
            // the injection bundle, so this costs no recall tokens. Owed:
            // /context/review does not render it yet - that is the wave's other
            // half, and until it lands the evidence is stored but unseen.
            context: conv.sourceQuote,
            source: ConventionSource.EXTRACTED,
            status: ConventionStatus.DRAFT,
            scopeLevel: source.scopeLevel,
            workspaceId,
            spaceId: source.spaceId,
            createdById: source.createdById,
            sourceId: id,
          },
        });
        createdCount++;
      }

      // A clean run also closes any open retry cycle. Not applied over a Pause
      // pressed while this read ran: the person's word outranks the sync.
      await this.updateUnlessPaused(id, {
        lastExtractedAt: new Date(),
        status: KnowledgeSourceStatus.ACTIVE,
        extractionError: null,
        extractionAttempts: 0,
        nextRetryAt: null,
        retryNotifiedAt: null,
      });

      return createdCount;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);

      logger.error('Knowledge source extraction failed', {
        error: errorMessage,
        sourceId: id,
        workspaceId,
      });

      // Schedule a backoff retry (or exhaust + notify the owner)
      // instead of leaving the source terminally ERROR. A page that cannot be
      // read is the exception: five more fetches of a 404 change nothing.
      await this.recordExtractionFailure(id, workspaceId, errorMessage, {
        retry: !(error instanceof UnreadablePageError),
      });

      throw error;
    }
  }

  /** `requestedBy` is the person who clicked Re-sync, who pays for the run. */
  async reSync(
    id: string,
    workspaceId: string,
    requestedBy?: string
  ): Promise<number> {
    const source = await this.prisma.knowledgeSource.findFirst({
      where: { id, workspaceId },
    });

    if (!source) {
      throw new AppError('Knowledge source not found', 404);
    }

    // A manual re-sync starts a fresh retry cycle: clear the
    // auto-retry bookkeeping so the user gets a full attempt budget again
    // (and a new exhaustion notification if it fails repeatedly). The sweep
    // re-enters the loop on the next failure via recordExtractionFailure.
    await this.prisma.knowledgeSource.update({
      where: { id },
      data: { extractionAttempts: 0, nextRetryAt: null, retryNotifiedAt: null },
    });

    let page: WebPage | null = null;
    if (source.sourceType === KnowledgeSourceType.URL && source.url) {
      // For a link, Re-sync means "read the page again". Unchanged text after a
      // clean run needs no model call: its rules already came from this text.
      page = await readWebPage(source.url, workspaceId);
      if (
        page.text === source.content &&
        source.status === KnowledgeSourceStatus.ACTIVE &&
        source.lastExtractedAt
      ) {
        await this.prisma.knowledgeSource.update({
          where: { id },
          data: { lastReadAt: new Date() },
        });
        return 0;
      }
    }

    return this.resyncWith(source, page, requestedBy);
  }

  /**
   * Re-extract `source`, from `page` when the page was just read, and retire
   * what the new text does not support. Re-sync's second half, shared with
   * the daily site re-check, which reads the page itself.
   */
  private async resyncWith(
    source: KnowledgeSource,
    page: WebPage | null,
    requestedBy?: string
  ): Promise<number> {
    const { id, workspaceId } = source;
    let contentChanged = false;
    if (page) {
      contentChanged = page.text !== source.content && source.content !== null;
      await this.prisma.knowledgeSource.update({
        where: { id },
        data: {
          lastReadAt: new Date(),
          ...(page.text !== source.content ? { content: page.text } : {}),
          ...(contentChanged ? { contentUpdatedAt: new Date() } : {}),
        },
      });
    }

    const draftsBefore = await this.prisma.convention.findMany({
      where: { sourceId: id, status: ConventionStatus.DRAFT },
      select: { id: true, context: true },
    });

    const createdCount = await this.triggerExtraction(
      id,
      workspaceId,
      requestedBy
    );

    /**
     * Retire a draft only when the text it rests on is gone.
     *
     * Comparing old rules with the source's live rules would match each one
     * to itself and retire nothing. Comparing with the new run's rules would
     * retire nearly everything: the model words an unchanged document
     * differently each run, and a still-true rule's re-worded twin is dropped by
     * dedup, not created. The quote (`context`) is the stable part. An APPROVED
     * rule is never retired here; a person chose to keep it.
     */
    const text =
      (
        await this.prisma.knowledgeSource.findFirst({
          where: { id, workspaceId },
          select: { content: true },
        })
      )?.content ?? '';
    const gone = draftsBefore
      .filter((rule) => rule.context && !groundedQuote(text, rule.context))
      .map((rule) => rule.id);
    if (gone.length > 0) {
      await this.prisma.convention.updateMany({
        where: { id: { in: gone }, status: ConventionStatus.DRAFT },
        data: { status: ConventionStatus.ARCHIVED },
      });
    }

    // Cap: over the per-source budget, the OLDEST drafts go. This kept the 20
    // newest by date, which archived approved rules in favour of fresh drafts.
    // The budget is the one extraction used, so it grows with the text.
    const live = await this.prisma.convention.findMany({
      where: { sourceId: id, status: { not: ConventionStatus.ARCHIVED } },
      select: { id: true, status: true },
      orderBy: { createdAt: 'asc' },
    });
    const overflow = live.length - ruleBudget(text.length);
    if (overflow > 0) {
      const oldestDrafts = live
        .filter((rule) => rule.status === ConventionStatus.DRAFT)
        .slice(0, overflow)
        .map((rule) => rule.id);
      await this.prisma.convention.updateMany({
        where: { id: { in: oldestDrafts } },
        data: { status: ConventionStatus.ARCHIVED },
      });
    }

    // Archiving drafts changes nothing an agent is served. A changed body does
    // change what a /knowledge reader sees, so it bumps, as `update()` does.
    if (contentChanged) {
      void serviceRegistry.getContextVersionService().bump(workspaceId);
    }

    return createdCount;
  }

  /**
   * Keep one imported site current: read its pages again, and add the pages
   * that appeared under its address since. Run once a day by
   * `knowledge-site-recheck.job.ts`.
   *
   * Reading costs no model call; only a page whose text changed, and a new
   * page, is extracted. A page someone archived stays archived and is never
   * added back, and an approved rule is never touched (`resyncWith`).
   */
  async recheckSite(
    workspaceId: string,
    siteUrl: string
  ): Promise<SiteRecheckSummary> {
    const summary: SiteRecheckSummary = {
      checked: 0,
      unchanged: 0,
      changed: 0,
      gone: 0,
      failed: 0,
      added: 0,
      deferred: false,
    };

    const rows = await this.prisma.knowledgeSource.findMany({
      where: { workspaceId, siteUrl },
      orderBy: { createdAt: 'asc' },
    });
    const live = rows.filter(
      (row) => row.status !== KnowledgeSourceStatus.PAUSED
    );
    // Every page archived: the site was put away, so it is not read.
    if (live.length === 0) return summary;

    for (const row of live) {
      // A row the retry sweep is working on is the sweep's.
      if (row.status === KnowledgeSourceStatus.ERROR && row.nextRetryAt) {
        continue;
      }
      summary.checked++;
      summary[await this.recheckPage(row)]++;
    }

    summary.added = await this.addNewSitePages(siteUrl, rows.length, live[0]);
    return summary;
  }

  /** Read one site page again; re-sync it only when its text changed. */
  private async recheckPage(
    row: KnowledgeSource
  ): Promise<'unchanged' | 'changed' | 'gone' | 'failed'> {
    let page: WebPage;
    try {
      page = await readWebPage(row.url ?? '', row.workspaceId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!(error instanceof UnreadablePageError)) {
        // A server error or a timeout: the page is likely still there.
        logger.warn('[knowledge-site-recheck] page read failed', {
          sourceId: row.id,
          error: message,
        });
        return 'failed';
      }
      // Gone or unreadable: the row says why, and its rules stay until a person
      // decides. No retry: tomorrow's re-check is the retry.
      await this.updateUnlessPaused(row.id, {
        status: KnowledgeSourceStatus.ERROR,
        extractionError: message,
        nextRetryAt: null,
      });
      return 'gone';
    }

    // Rules already came from this text, unless a later Re-sync stored new
    // text and its extraction failed: then they are behind it.
    const rulesBehindText =
      !row.lastExtractedAt ||
      (row.contentUpdatedAt !== null &&
        row.contentUpdatedAt > row.lastExtractedAt);
    if (page.text === row.content && !rulesBehindText) {
      // A page that was gone and is back, unchanged: ERROR -> ACTIVE only
      // while the row is still ERROR, so a PAUSE pressed since the read stays.
      const cameBack = row.status === KnowledgeSourceStatus.ERROR;
      await this.updateIfStill(
        cameBack
          ? { id: row.id, status: KnowledgeSourceStatus.ERROR }
          : { id: row.id },
        {
          lastReadAt: new Date(),
          ...(cameBack
            ? {
                status: KnowledgeSourceStatus.ACTIVE,
                extractionError: null,
                extractionAttempts: 0,
              }
            : {}),
        }
      );
      return 'unchanged';
    }

    try {
      await this.resyncWith(row, page);
      return 'changed';
    } catch {
      // `triggerExtraction` recorded the failure and scheduled its retry.
      return 'failed';
    }
  }

  /**
   * Add the pages under `siteUrl` that no row has yet, with the scope, tags
   * and owner of the site's first page, up to the site's page cap.
   */
  private async addNewSitePages(
    siteUrl: string,
    pagesSoFar: number,
    first: KnowledgeSource
  ): Promise<number> {
    const cap = (await editionLimits().caps(first.workspaceId)).sitePages;
    const room = cap - pagesSoFar;
    if (room <= 0) return 0;

    let pages: string[];
    try {
      ({ pages } = await discoverSitePages(siteUrl, first.workspaceId));
    } catch (error) {
      logger.warn('[knowledge-site-recheck] page discovery failed', {
        siteUrl,
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }

    // Any row, archived included: a page a person archived stays out, and a
    // page added on its own is not added twice.
    const known = await this.prisma.knowledgeSource.findMany({
      where: { workspaceId: first.workspaceId, url: { in: pages } },
      select: { url: true },
    });
    const knownUrls = new Set(known.map((row) => row.url));
    const fresh = pages.filter((page) => !knownUrls.has(page)).slice(0, room);
    if (fresh.length === 0) return 0;

    const skipped: CreatedKnowledgeSite['skipped'] = [];
    const read = await this.readPages(fresh, first.workspaceId, skipped);
    for (const miss of skipped) {
      logger.info('[knowledge-site-recheck] new page not added', miss);
    }

    const ids: string[] = [];
    for (const page of read) {
      const row = await this.createRow({
        name: pageName(page),
        sourceType: KnowledgeSourceType.URL,
        url: page.url,
        content: page.text,
        siteUrl,
        tags: first.tags,
        scope: { scopeLevel: first.scopeLevel, spaceId: first.spaceId },
        workspaceId: first.workspaceId,
        createdById: first.createdById,
      });
      ids.push(row.id);
    }
    await this.extractInOrder(ids, first.workspaceId);
    return ids.length;
  }

  async getStats(workspaceId: string): Promise<KnowledgeSourceStats> {
    const sources = await this.prisma.knowledgeSource.findMany({
      where: { workspaceId },
      select: { status: true },
    });

    const totalExtractedConventions = await this.prisma.convention.count({
      where: {
        workspaceId,
        source: ConventionSource.EXTRACTED,
        status: { not: ConventionStatus.ARCHIVED },
      },
    });

    let active = 0;
    let paused = 0;
    let error = 0;

    for (const s of sources) {
      if (s.status === KnowledgeSourceStatus.ACTIVE) active++;
      else if (s.status === KnowledgeSourceStatus.PAUSED) paused++;
      else if (s.status === KnowledgeSourceStatus.ERROR) error++;
    }

    return {
      total: sources.length,
      active,
      paused,
      error,
      totalExtractedConventions,
    };
  }

  // Record a failed extraction: bump the attempt counter and
  // either schedule the next backoff retry or, once the cap is hit, stop
  // auto-retrying and notify the owner exactly once.
  private async recordExtractionFailure(
    id: string,
    workspaceId: string,
    errorMessage: string,
    { retry }: { retry: boolean } = { retry: true }
  ): Promise<void> {
    const source = await this.prisma.knowledgeSource.findFirst({
      where: { id, workspaceId },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
      },
    });
    // Source deleted mid-flight - nothing to schedule.
    if (!source) return;

    const attempts = source.extractionAttempts + 1;
    // A failure retrying cannot fix (an unreadable page) stops the sweep at
    // once and sends no "we tried N times" email: nothing was tried N times.
    if (!retry) {
      await this.updateUnlessPaused(id, {
        status: KnowledgeSourceStatus.ERROR,
        extractionError: errorMessage,
        extractionAttempts: attempts,
        nextRetryAt: null,
      });
      return;
    }
    const exhausted = attempts >= MAX_EXTRACTION_ATTEMPTS;

    await this.updateUnlessPaused(id, {
      status: KnowledgeSourceStatus.ERROR,
      extractionError: errorMessage,
      extractionAttempts: attempts,
      // Cleared once exhausted so the sweep stops picking the row up; a
      // manual re-sync (or a future success) re-opens the cycle.
      nextRetryAt: exhausted ? null : computeNextRetryAt(attempts, new Date()),
    });
  }

  /**
   * The text extraction reads. A FILE's is its body, and a URL's is stored when
   * it is added (`create`). A URL row from before that has none, so it is read
   * once here and stored: it joins Ask, and the retry sweep stops re-fetching.
   */
  private async sourceText(source: KnowledgeSource): Promise<string> {
    if (source.content) return source.content;
    if (source.sourceType === KnowledgeSourceType.FILE) {
      throw new AppError('File source has no content', 400);
    }
    if (!source.url) {
      throw new AppError('URL source has no URL', 400);
    }
    const page = await readWebPage(source.url, source.workspaceId);
    await this.prisma.knowledgeSource.update({
      where: { id: source.id },
      data: { content: page.text, lastReadAt: new Date() },
    });
    return page.text;
  }
}
