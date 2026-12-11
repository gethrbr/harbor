/**
 * Knowledge sources against a real Postgres: drop scope, create and list,
 * the tree, edits, archive, extraction with its retry bookkeeping, Re-sync,
 * site import and the daily site re-check.
 *
 * Only the network edges are replaced (reading a web page, finding a site's
 * pages) and the model call, which the shared `@harbor/ai` mock answers.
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

jest.mock('@/lib/knowledge/read-web-page', () => {
  const actual = jest.requireActual('@/lib/knowledge/read-web-page');
  return { ...actual, readWebPage: jest.fn() };
});

jest.mock('@/lib/knowledge/site-pages', () => {
  const actual = jest.requireActual('@/lib/knowledge/site-pages');
  return { ...actual, discoverSitePages: jest.fn() };
});

import { generateStructuredObject } from '@harbor/ai';
import {
  ContextScopeLevel,
  ConventionCategory,
  ConventionSource,
  ConventionStatus,
  KnowledgeSourceStatus,
  KnowledgeSourceType,
} from '@prisma/client';

import { MAX_SOURCE_CONTENT_CHARS } from '@/lib/constants/knowledge-source';
import {
  readWebPage,
  UnreadablePageError,
  type WebPage,
} from '@/lib/knowledge/read-web-page';
import {
  __resetSitePageBudgetForTests,
  SITE_PAGES_PER_HOUR,
  takeSitePages,
} from '@/lib/knowledge/site-page-budget';
import { discoverSitePages } from '@/lib/knowledge/site-pages';
import { prisma } from '@/lib/utils/db';
import {
  computeNextRetryAt,
  KnowledgeSourceService,
  MAX_EXTRACTION_ATTEMPTS,
  type ResolvedDropScope,
} from '@/services/knowledge-source.service';

const readPage = readWebPage as jest.MockedFunction<typeof readWebPage>;
const discover = discoverSitePages as jest.MockedFunction<
  typeof discoverSitePages
>;
const generate = generateStructuredObject as jest.Mock;

const service = new KnowledgeSourceService();

const ROOT: ResolvedDropScope = {
  scopeLevel: ContextScopeLevel.WORKSPACE,
  spaceId: null,
};

const DOC =
  'Always run the linter before you push. Never commit secrets to the repo. ' +
  'The deploy goes out from the release branch only.';

interface ItemInput {
  body: string;
  quote: string;
}

function items(...rules: ItemInput[]): {
  data: { items: unknown[] };
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
} {
  return {
    data: {
      items: rules.map((rule) => ({
        body: rule.body,
        kind: 'CONVENTION',
        category: 'WORKFLOW',
        sourceQuote: rule.quote,
        confidence: 0.9,
      })),
    },
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  };
}

const LINT = {
  body: 'Run the linter before every push.',
  quote: 'Always run the linter before you push.',
};
const SECRETS = {
  body: 'Never commit secrets to the repository.',
  quote: 'Never commit secrets to the repo.',
};

function page(url: string, text: string, title: string | null = null): WebPage {
  return { url, text, title, truncated: false };
}

let workspaceId: string;
let userId: string;
let spaceId: string;

beforeAll(() => {
  process.env.KNOWLEDGE_DRAFT_REVIEW = 'off';
});

afterAll(() => {
  delete process.env.KNOWLEDGE_DRAFT_REVIEW;
});

beforeEach(async () => {
  __resetSitePageBudgetForTests();
  readPage.mockReset();
  discover.mockReset();
  generate.mockReset();
  generate.mockResolvedValue(items());
  const tag = Math.random().toString(36).slice(2);
  const user = await prisma.user.create({
    data: { email: `ks-${tag}@example.test`, name: 'Kim Source' },
  });
  const ws = await prisma.workspace.create({
    data: { name: `ks-${tag}`, ownerId: user.id },
  });
  const space = await prisma.space.create({
    data: { name: 'docs', workspaceId: ws.id },
  });
  workspaceId = ws.id;
  userId = user.id;
  spaceId = space.id;
});

afterEach(async () => {
  // Let fire-and-forget extractions settle before the rows go.
  await new Promise((resolve) => setTimeout(resolve, 50));
  await prisma.workspace.deleteMany({ where: { id: workspaceId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

async function addFile(
  overrides: Partial<{
    content: string | null;
    status: KnowledgeSourceStatus;
    spaceId: string | null;
    name: string;
    sourceType: KnowledgeSourceType;
    url: string | null;
    siteUrl: string | null;
    lastExtractedAt: Date | null;
    extractionAttempts: number;
    nextRetryAt: Date | null;
  }> = {}
): Promise<string> {
  const row = await prisma.knowledgeSource.create({
    data: {
      name: overrides.name ?? 'Handbook',
      sourceType: overrides.sourceType ?? KnowledgeSourceType.FILE,
      content: overrides.content === undefined ? DOC : overrides.content,
      url: overrides.url ?? null,
      siteUrl: overrides.siteUrl ?? null,
      status: overrides.status ?? KnowledgeSourceStatus.ACTIVE,
      lastExtractedAt: overrides.lastExtractedAt ?? null,
      extractionAttempts: overrides.extractionAttempts ?? 0,
      nextRetryAt: overrides.nextRetryAt ?? null,
      scopeLevel: overrides.spaceId
        ? ContextScopeLevel.PROJECT
        : ContextScopeLevel.WORKSPACE,
      spaceId: overrides.spaceId ?? null,
      workspaceId,
      createdById: userId,
    },
  });
  return row.id;
}

describe('computeNextRetryAt', () => {
  it('backs off 1m, 5m, 15m, then 1h and stays there', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const minutes = [0, 1, 2, 3, 4, 9].map(
      (attempts) =>
        (computeNextRetryAt(attempts, now).getTime() - now.getTime()) / 60_000
    );
    expect(minutes).toEqual([1, 1, 5, 15, 60, 60]);
  });
});

describe('resolveDropScope', () => {
  it('maps a space drop to PROJECT scope and the root to WORKSPACE', async () => {
    await expect(
      service.resolveDropScope({ workspaceId, spaceId })
    ).resolves.toEqual({ scopeLevel: ContextScopeLevel.PROJECT, spaceId });
    await expect(service.resolveDropScope({ workspaceId })).resolves.toEqual(
      ROOT
    );
  });

  it('refuses a space of another workspace and a folder drop', async () => {
    await expect(
      service.resolveDropScope({ workspaceId, spaceId: 'nope' })
    ).rejects.toMatchObject({ statusCode: 404 });
    const withFolder = { workspaceId, folderId: 'f1' } as {
      workspaceId: string;
    };
    await expect(service.resolveDropScope(withFolder)).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});

describe('create, list, getById, tree and stats', () => {
  it('creates a pasted source, extracts its rules as drafts and lists it', async () => {
    generate.mockResolvedValue(items(LINT, SECRETS));
    const created = await service.create({
      name: 'Handbook',
      sourceType: KnowledgeSourceType.FILE,
      content: DOC,
      tags: ['eng'],
      scope: { scopeLevel: ContextScopeLevel.PROJECT, spaceId },
      workspaceId,
      createdById: userId,
    });
    expect(created.contentTruncatedAt).toBeNull();
    expect(created.space?.id).toBe(spaceId);
    expect(created.lastReadAt).toBeNull();

    // The extraction runs in the background; wait for its drafts.
    let drafts = 0;
    for (let tries = 0; tries < 50 && drafts < 2; tries += 1) {
      drafts = await prisma.convention.count({
        where: { sourceId: created.id },
      });
      if (drafts < 2) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const rules = await prisma.convention.findMany({
      where: { sourceId: created.id },
      orderBy: { body: 'asc' },
    });
    expect(rules.map((rule) => rule.body)).toEqual([SECRETS.body, LINT.body]);
    expect(rules[1]).toMatchObject({
      status: ConventionStatus.DRAFT,
      source: ConventionSource.EXTRACTED,
      scopeLevel: ContextScopeLevel.PROJECT,
      spaceId,
      context: LINT.quote,
    });

    const listed = await service.list(workspaceId, [spaceId]);
    expect(listed.map((row) => row.id)).toEqual([created.id]);
    expect(listed[0]).not.toHaveProperty('content');
    // A caller outside the space does not see it.
    expect(await service.list(workspaceId, [])).toEqual([]);
    expect(
      await service.list(workspaceId, [spaceId], {
        status: KnowledgeSourceStatus.PAUSED,
      })
    ).toEqual([]);
    expect(
      await service.list(workspaceId, [spaceId], {
        spaceId,
        scopeLevel: ContextScopeLevel.PROJECT,
      })
    ).toHaveLength(1);

    const stats = await service.getStats(workspaceId);
    expect(stats).toMatchObject({ total: 1, totalExtractedConventions: 2 });
  });

  it('reads a link once at create time and stores its text', async () => {
    readPage.mockResolvedValue(page('https://example.test/a', DOC, 'A page'));
    const created = await service.create({
      name: 'A page',
      sourceType: KnowledgeSourceType.URL,
      url: 'https://example.test/a',
      scope: ROOT,
      workspaceId,
      createdById: userId,
    });
    expect(readPage).toHaveBeenCalledWith(
      'https://example.test/a',
      workspaceId
    );
    const row = await prisma.knowledgeSource.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(row.content).toBe(DOC);
    expect(row.lastReadAt).toBeInstanceOf(Date);
  });

  it('says when only the first part of a long source is stored', async () => {
    const id = await addFile({ content: 'x'.repeat(MAX_SOURCE_CONTENT_CHARS) });
    expect((await service.getById(id, workspaceId)).contentTruncatedAt).toBe(
      MAX_SOURCE_CONTENT_CHARS
    );
    const [listed] = await service.list(workspaceId, []);
    expect(listed.contentTruncatedAt).toBe(MAX_SOURCE_CONTENT_CHARS);
  });

  it('404s an id from another workspace', async () => {
    await expect(service.getById('missing', workspaceId)).rejects.toMatchObject(
      {
        statusCode: 404,
      }
    );
  });

  it('builds the tree: root sources, space sources and live rule counts', async () => {
    const rootId = await addFile({ name: 'Root doc' });
    const spaceDoc = await addFile({ name: 'Space doc', spaceId });
    await prisma.convention.createMany({
      data: [
        {
          body: 'Live rule in the space.',
          category: ConventionCategory.WORKFLOW,
          status: ConventionStatus.ACTIVE,
          scopeLevel: ContextScopeLevel.PROJECT,
          spaceId,
          workspaceId,
          createdById: userId,
          sourceId: spaceDoc,
        },
        {
          body: 'Archived rule in the space.',
          category: ConventionCategory.WORKFLOW,
          status: ConventionStatus.ARCHIVED,
          scopeLevel: ContextScopeLevel.PROJECT,
          spaceId,
          workspaceId,
          createdById: userId,
          sourceId: spaceDoc,
        },
      ],
    });
    const tree = await service.getKnowledgeTree(workspaceId, userId);
    expect(tree.workspaceRoot.sources.map((source) => source.id)).toEqual([
      rootId,
    ]);
    expect(tree.spaces).toHaveLength(1);
    expect(tree.spaces[0]).toMatchObject({ id: spaceId, rulesLive: 1 });
    expect(tree.spaces[0].sources[0]).toMatchObject({
      id: spaceDoc,
      conventionCount: 1,
      contentTruncatedAt: null,
      contentReadTo: null,
    });
  });

  it('counts sources by status', async () => {
    await addFile({ status: KnowledgeSourceStatus.ACTIVE });
    await addFile({ status: KnowledgeSourceStatus.PAUSED });
    await addFile({ status: KnowledgeSourceStatus.ERROR });
    expect(await service.getStats(workspaceId)).toEqual({
      total: 3,
      active: 1,
      paused: 1,
      error: 1,
      totalExtractedConventions: 0,
    });
  });
});

describe('update and archive', () => {
  it('stamps contentUpdatedAt only when the body really changes', async () => {
    const id = await addFile();
    const renamed = await service.update(id, workspaceId, {
      name: 'Renamed',
      content: DOC,
    });
    expect(renamed.name).toBe('Renamed');
    expect(renamed.contentUpdatedAt).toBeNull();

    const edited = await service.update(id, workspaceId, {
      content: 'New body.',
    });
    expect(edited.content).toBe('New body.');
    expect(edited.contentUpdatedAt).toBeInstanceOf(Date);
  });

  it('404s an update or archive of a missing source', async () => {
    await expect(
      service.update('missing', workspaceId, { name: 'x' })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(service.archive('missing', workspaceId)).rejects.toMatchObject(
      {
        statusCode: 404,
      }
    );
  });

  it('archives the source and every rule it produced', async () => {
    const id = await addFile();
    await prisma.convention.createMany({
      data: [
        {
          body: 'An approved rule from the doc.',
          category: ConventionCategory.WORKFLOW,
          status: ConventionStatus.ACTIVE,
          scopeLevel: ContextScopeLevel.WORKSPACE,
          workspaceId,
          createdById: userId,
          sourceId: id,
        },
        {
          body: 'A draft rule from the doc.',
          category: ConventionCategory.WORKFLOW,
          status: ConventionStatus.DRAFT,
          scopeLevel: ContextScopeLevel.WORKSPACE,
          workspaceId,
          createdById: userId,
          sourceId: id,
        },
      ],
    });
    const archived = await service.archive(id, workspaceId);
    expect(archived.status).toBe(KnowledgeSourceStatus.PAUSED);
    const statuses = await prisma.convention.findMany({
      where: { sourceId: id },
      select: { status: true },
    });
    expect(
      statuses.every((rule) => rule.status === ConventionStatus.ARCHIVED)
    ).toBe(true);
  });
});

describe('triggerExtraction', () => {
  it('keeps only rules whose quote is in the text and skips known bodies', async () => {
    const id = await addFile({
      status: KnowledgeSourceStatus.ERROR,
      extractionAttempts: 2,
    });
    await prisma.convention.create({
      data: {
        body: SECRETS.body,
        category: ConventionCategory.WORKFLOW,
        status: ConventionStatus.ACTIVE,
        scopeLevel: ContextScopeLevel.WORKSPACE,
        workspaceId,
        createdById: userId,
      },
    });
    generate.mockResolvedValue(
      items(LINT, SECRETS, {
        body: 'Ship on Fridays without review.',
        quote: 'This sentence is not in the document at all.',
      })
    );
    expect(await service.triggerExtraction(id, workspaceId)).toBe(1);
    const row = await prisma.knowledgeSource.findUniqueOrThrow({
      where: { id },
    });
    expect(row).toMatchObject({
      status: KnowledgeSourceStatus.ACTIVE,
      extractionError: null,
      extractionAttempts: 0,
      nextRetryAt: null,
    });
    expect(row.lastExtractedAt).toBeInstanceOf(Date);
    // Metered to the uploader by default, to the requester when given.
    expect(generate.mock.calls[0][0].meter.userId).toBe(userId);
    await service.triggerExtraction(id, workspaceId, 'someone-else');
    expect(generate.mock.calls[1][0].meter.userId).toBe('someone-else');
  });

  it('404s a missing source', async () => {
    await expect(
      service.triggerExtraction('missing', workspaceId)
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('records a failed run and schedules a backoff retry', async () => {
    const id = await addFile();
    generate.mockRejectedValue(new Error('model timed out'));
    const before = Date.now();
    await expect(service.triggerExtraction(id, workspaceId)).rejects.toThrow(
      'model timed out'
    );
    const row = await prisma.knowledgeSource.findUniqueOrThrow({
      where: { id },
    });
    expect(row.status).toBe(KnowledgeSourceStatus.ERROR);
    expect(row.extractionError).toBe('model timed out');
    expect(row.extractionAttempts).toBe(1);
    expect(row.nextRetryAt?.getTime()).toBeGreaterThanOrEqual(before + 60_000);
  });

  it('stops retrying once the attempts reach the cap', async () => {
    const id = await addFile({
      extractionAttempts: MAX_EXTRACTION_ATTEMPTS - 1,
    });
    generate.mockRejectedValue(new Error('still failing'));
    await expect(service.triggerExtraction(id, workspaceId)).rejects.toThrow();
    const row = await prisma.knowledgeSource.findUniqueOrThrow({
      where: { id },
    });
    expect(row.extractionAttempts).toBe(MAX_EXTRACTION_ATTEMPTS);
    expect(row.nextRetryAt).toBeNull();
  });

  it('never overwrites a pause pressed while the run was going', async () => {
    const id = await addFile({ status: KnowledgeSourceStatus.PAUSED });
    generate.mockRejectedValue(new Error('boom'));
    await expect(service.triggerExtraction(id, workspaceId)).rejects.toThrow();
    const row = await prisma.knowledgeSource.findUniqueOrThrow({
      where: { id },
    });
    expect(row.status).toBe(KnowledgeSourceStatus.PAUSED);
    expect(row.extractionAttempts).toBe(0);
  });

  it('refuses a file with no body, and a link row with no address', async () => {
    const file = await addFile({ content: null });
    await expect(service.triggerExtraction(file, workspaceId)).rejects.toThrow(
      'File source has no content'
    );
    const link = await addFile({
      content: null,
      sourceType: KnowledgeSourceType.URL,
    });
    await expect(service.triggerExtraction(link, workspaceId)).rejects.toThrow(
      'URL source has no URL'
    );
  });

  it('reads an old link row with no stored text once and stores it', async () => {
    const id = await addFile({
      content: null,
      sourceType: KnowledgeSourceType.URL,
      url: 'https://example.test/old',
    });
    readPage.mockResolvedValue(page('https://example.test/old', DOC));
    generate.mockResolvedValue(items(LINT));
    expect(await service.triggerExtraction(id, workspaceId)).toBe(1);
    const row = await prisma.knowledgeSource.findUniqueOrThrow({
      where: { id },
    });
    expect(row.content).toBe(DOC);
  });

  it('does not schedule retries for an unreadable page', async () => {
    const id = await addFile({
      content: null,
      sourceType: KnowledgeSourceType.URL,
      url: 'https://example.test/404',
    });
    readPage.mockRejectedValue(
      new UnreadablePageError('The page returned 404.')
    );
    await expect(service.triggerExtraction(id, workspaceId)).rejects.toThrow(
      '404'
    );
    const row = await prisma.knowledgeSource.findUniqueOrThrow({
      where: { id },
    });
    expect(row).toMatchObject({
      status: KnowledgeSourceStatus.ERROR,
      extractionAttempts: 1,
      nextRetryAt: null,
    });
  });
});

describe('reSync', () => {
  it('404s a missing source', async () => {
    await expect(service.reSync('missing', workspaceId)).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('makes no model call when a link reads back the same text', async () => {
    const id = await addFile({
      sourceType: KnowledgeSourceType.URL,
      url: 'https://example.test/same',
      lastExtractedAt: new Date(),
      extractionAttempts: 3,
    });
    readPage.mockResolvedValue(page('https://example.test/same', DOC));
    expect(await service.reSync(id, workspaceId)).toBe(0);
    expect(generate).not.toHaveBeenCalled();
    const row = await prisma.knowledgeSource.findUniqueOrThrow({
      where: { id },
    });
    expect(row.extractionAttempts).toBe(0);
    expect(row.lastReadAt).toBeInstanceOf(Date);
  });

  it('stores new text, retires drafts whose quote is gone and keeps approved rules', async () => {
    const id = await addFile({
      sourceType: KnowledgeSourceType.URL,
      url: 'https://example.test/changed',
      lastExtractedAt: new Date(),
    });
    const goneDraft = await prisma.convention.create({
      data: {
        body: 'Ship from the release branch.',
        category: ConventionCategory.WORKFLOW,
        context: 'The deploy goes out from the release branch only.',
        status: ConventionStatus.DRAFT,
        scopeLevel: ContextScopeLevel.WORKSPACE,
        workspaceId,
        createdById: userId,
        sourceId: id,
      },
    });
    const approved = await prisma.convention.create({
      data: {
        body: 'Ship from main.',
        category: ConventionCategory.WORKFLOW,
        context: 'The deploy goes out from the release branch only.',
        status: ConventionStatus.ACTIVE,
        scopeLevel: ContextScopeLevel.WORKSPACE,
        workspaceId,
        createdById: userId,
        sourceId: id,
      },
    });
    const newText = 'Always run the linter before you push.';
    readPage.mockResolvedValue(page('https://example.test/changed', newText));
    generate.mockResolvedValue(items(LINT));

    expect(await service.reSync(id, workspaceId, userId)).toBe(1);
    const row = await prisma.knowledgeSource.findUniqueOrThrow({
      where: { id },
    });
    expect(row.content).toBe(newText);
    expect(row.contentUpdatedAt).toBeInstanceOf(Date);
    expect(
      (
        await prisma.convention.findUniqueOrThrow({
          where: { id: goneDraft.id },
        })
      ).status
    ).toBe(ConventionStatus.ARCHIVED);
    expect(
      (
        await prisma.convention.findUniqueOrThrow({
          where: { id: approved.id },
        })
      ).status
    ).toBe(ConventionStatus.ACTIVE);
  });

  it('archives the oldest drafts past the per-source budget', async () => {
    const id = await addFile();
    const base = Date.now() - 100_000;
    for (let index = 0; index < 22; index += 1) {
      await prisma.convention.create({
        data: {
          body: `Draft rule number ${index}`,
          category: ConventionCategory.WORKFLOW,
          status: ConventionStatus.DRAFT,
          scopeLevel: ContextScopeLevel.WORKSPACE,
          workspaceId,
          createdById: userId,
          sourceId: id,
          createdAt: new Date(base + index * 1000),
        },
      });
    }
    await service.reSync(id, workspaceId);
    const archived = await prisma.convention.findMany({
      where: { sourceId: id, status: ConventionStatus.ARCHIVED },
      select: { body: true },
      orderBy: { body: 'asc' },
    });
    expect(archived.map((rule) => rule.body)).toEqual([
      'Draft rule number 0',
      'Draft rule number 1',
    ]);
  });
});

describe('createSite', () => {
  const SITE = 'https://www.example.test/docs/';

  it('adds one source per page, skips known and unreadable pages, and tags the site', async () => {
    await addFile({
      sourceType: KnowledgeSourceType.URL,
      url: 'https://www.example.test/docs/known',
    });
    discover.mockResolvedValue({
      pages: [
        'https://www.example.test/docs/a',
        'https://www.example.test/docs/known',
        'https://www.example.test/docs/broken',
      ],
      foundTotal: 3,
    } as Awaited<ReturnType<typeof discoverSitePages>>);
    readPage.mockImplementation(async (url) => {
      if (url.endsWith('broken'))
        throw new UnreadablePageError('Not found (404).');
      return page(url, DOC, url.endsWith('/a') ? 'Page A' : null);
    });

    const result = await service.createSite({
      url: SITE,
      tags: ['team'],
      scope: ROOT,
      workspaceId,
      createdById: userId,
    });
    expect(result.foundTotal).toBe(3);
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]).toMatchObject({
      name: 'Page A',
      siteUrl: SITE,
      tags: ['team', 'example.test/docs'],
    });
    expect(result.skipped).toEqual(
      expect.arrayContaining([
        { url: 'https://www.example.test/docs/known', reason: 'Already added' },
        {
          url: 'https://www.example.test/docs/broken',
          reason: 'Not found (404).',
        },
      ])
    );
  });

  it('refuses when no page could be added, naming the first reason', async () => {
    discover.mockResolvedValue({
      pages: ['https://example.test/x'],
      foundTotal: 1,
    } as Awaited<ReturnType<typeof discoverSitePages>>);
    readPage.mockRejectedValue(new Error('timeout'));
    await expect(
      service.createSite({
        url: SITE,
        scope: ROOT,
        workspaceId,
        createdById: userId,
      })
    ).rejects.toThrow(
      'No page under this address could be added. https://example.test/x: timeout'
    );
  });

  it('refuses a site with no pages', async () => {
    discover.mockResolvedValue({ pages: [], foundTotal: 0 } as Awaited<
      ReturnType<typeof discoverSitePages>
    >);
    await expect(
      service.createSite({
        url: SITE,
        scope: ROOT,
        workspaceId,
        createdById: userId,
      })
    ).rejects.toThrow('No pages were found under this address');
  });

  it('refuses with 429 when the hourly page budget is spent', async () => {
    takeSitePages(workspaceId, SITE_PAGES_PER_HOUR);
    await expect(
      service.createSite({
        url: SITE,
        scope: ROOT,
        workspaceId,
        createdById: userId,
      })
    ).rejects.toMatchObject({ statusCode: 429 });
    expect(discover).not.toHaveBeenCalled();
  });

  it('skips pages past the budget with the budget reason', async () => {
    takeSitePages(workspaceId, SITE_PAGES_PER_HOUR - 1);
    discover.mockResolvedValue({
      pages: ['https://example.test/one', 'https://example.test/two'],
      foundTotal: 2,
    } as Awaited<ReturnType<typeof discoverSitePages>>);
    readPage.mockImplementation(async (url) => page(url, DOC));
    const result = await service.createSite({
      url: 'https://example.test/',
      scope: ROOT,
      workspaceId,
      createdById: userId,
    });
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0].name).toBe('example.test/one');
    expect(result.skipped[0].url).toBe('https://example.test/two');
    expect(result.skipped[0].reason).toMatch(/site pages an hour/);
  });
});

describe('recheckSite', () => {
  const SITE = 'https://example.test/docs';

  async function sitePage(
    url: string,
    overrides: Parameters<typeof addFile>[0] = {}
  ): Promise<string> {
    return addFile({
      sourceType: KnowledgeSourceType.URL,
      url,
      siteUrl: SITE,
      lastExtractedAt: new Date(),
      ...overrides,
    });
  }

  it('does nothing for a site whose every page was archived', async () => {
    await sitePage(`${SITE}/a`, { status: KnowledgeSourceStatus.PAUSED });
    const summary = await service.recheckSite(workspaceId, SITE);
    expect(summary.checked).toBe(0);
    expect(readPage).not.toHaveBeenCalled();
  });

  it('sorts each page into unchanged, changed, gone or failed and adds new pages', async () => {
    const same = await sitePage(`${SITE}/same`);
    const back = await sitePage(`${SITE}/back`, {
      status: KnowledgeSourceStatus.ERROR,
    });
    const changed = await sitePage(`${SITE}/changed`);
    const gone = await sitePage(`${SITE}/gone`);
    await sitePage(`${SITE}/flaky`);
    await sitePage(`${SITE}/retrying`, {
      status: KnowledgeSourceStatus.ERROR,
      nextRetryAt: new Date(Date.now() + 60_000),
    });

    readPage.mockImplementation(async (url) => {
      if (url.endsWith('/gone')) throw new UnreadablePageError('Gone (410).');
      if (url.endsWith('/flaky')) throw new Error('socket hang up');
      if (url.endsWith('/changed'))
        return page(url, 'Always run the linter before you push.');
      return page(url, DOC, 'New page');
    });
    discover.mockResolvedValue({
      pages: [`${SITE}/same`, `${SITE}/fresh`],
      foundTotal: 2,
    } as Awaited<ReturnType<typeof discoverSitePages>>);
    generate.mockResolvedValue(items(LINT));

    const summary = await service.recheckSite(workspaceId, SITE);
    expect(summary).toEqual({
      checked: 5,
      unchanged: 2,
      changed: 1,
      gone: 1,
      failed: 1,
      added: 1,
      deferred: false,
    });

    const rows = await prisma.knowledgeSource.findMany({
      where: { id: { in: [same, back, changed, gone] } },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(back)?.status).toBe(KnowledgeSourceStatus.ACTIVE);
    expect(byId.get(gone)).toMatchObject({
      status: KnowledgeSourceStatus.ERROR,
      extractionError: 'Gone (410).',
    });
    expect(byId.get(changed)?.content).toBe(
      'Always run the linter before you push.'
    );
    const fresh = await prisma.knowledgeSource.findFirst({
      where: { workspaceId, url: `${SITE}/fresh` },
    });
    expect(fresh).toMatchObject({ siteUrl: SITE, name: 'New page' });
  });

  it('counts a changed page whose extraction fails as failed', async () => {
    await sitePage(`${SITE}/x`);
    readPage.mockResolvedValue(page(`${SITE}/x`, 'Different text now.'));
    generate.mockRejectedValue(new Error('model down'));
    discover.mockRejectedValue(new Error('sitemap unreachable'));
    const summary = await service.recheckSite(workspaceId, SITE);
    expect(summary).toMatchObject({ checked: 1, failed: 1, added: 0 });
  });

  it('adds no pages when discovery finds only known ones', async () => {
    await sitePage(`${SITE}/a`);
    readPage.mockImplementation(async (url) => page(url, DOC));
    discover.mockResolvedValue({
      pages: [`${SITE}/a`],
      foundTotal: 1,
    } as Awaited<ReturnType<typeof discoverSitePages>>);
    const summary = await service.recheckSite(workspaceId, SITE);
    expect(summary).toMatchObject({ unchanged: 1, added: 0 });
  });
});
