const fetchWebResourceMock = jest.fn();
jest.mock('@/lib/knowledge/read-web-page', () => ({
  ...jest.requireActual('@/lib/knowledge/read-web-page'),
  fetchWebResource: (...args: unknown[]) => fetchWebResourceMock(...args),
}));

import { MAX_SOURCE_URL_CHARS } from '@/lib/constants/knowledge-source';
import {
  discoverSitePages,
  inScope,
  MAX_SITE_PAGES,
  readLinks,
  readRobotsSitemaps,
  readSitemap,
  siteScope,
} from '@/lib/knowledge/site-pages';

const urlset = (locs: string[]): string =>
  `<?xml version="1.0"?><urlset>${locs.map((loc) => `<url><loc>${loc}</loc></url>`).join('')}</urlset>`;

/** Serve `files` by address; everything else is a 404. */
function serve(files: Record<string, string>): void {
  fetchWebResourceMock.mockImplementation(async (url: string) => {
    if (!(url in files)) throw new Error(`${url} answered 404`);
    return {
      body: Buffer.from(files[url]),
      mediaType: 'text/xml',
      charset: null,
    };
  });
}

beforeEach(() => fetchWebResourceMock.mockReset());

describe('siteScope and inScope', () => {
  it('reads the path to stay under, ignoring a trailing slash or an index file', () => {
    expect(siteScope('https://acme.dev/docs/').prefix).toBe('/docs');
    expect(siteScope('https://acme.dev/docs/index.html').prefix).toBe('/docs');
    expect(siteScope('https://acme.dev').prefix).toBe('');
  });

  it('keeps same-site pages under the path, in one spelling', () => {
    const scope = siteScope('https://acme.dev/docs');

    expect(inScope('https://acme.dev/docs', scope)).toBe(
      'https://acme.dev/docs'
    );
    expect(inScope('https://www.acme.dev/docs/cli/#flags', scope)).toBe(
      'https://www.acme.dev/docs/cli'
    );
    expect(inScope('https://acme.dev/docsearch', scope)).toBeNull();
    expect(inScope('https://acme.dev/blog/post', scope)).toBeNull();
    expect(inScope('https://other.dev/docs', scope)).toBeNull();
    expect(inScope('https://acme.dev/docs/logo.png', scope)).toBeNull();
    expect(inScope('mailto:hello@acme.dev', scope)).toBeNull();
  });
});

describe('readers', () => {
  it('splits a sitemap into pages, or child sitemaps for an index, decoding entities', () => {
    expect(readSitemap(urlset(['https://acme.dev/a?x=1&amp;y=2']))).toEqual({
      pages: ['https://acme.dev/a?x=1&y=2'],
      sitemaps: [],
    });
    expect(
      readSitemap(
        '<sitemapindex><sitemap><loc>https://acme.dev/s1.xml</loc></sitemap></sitemapindex>'
      )
    ).toEqual({ pages: [], sitemaps: ['https://acme.dev/s1.xml'] });
  });

  it('reads Sitemap lines from robots.txt and resolves links against the page', async () => {
    expect(
      readRobotsSitemaps('User-agent: *\nSitemap: https://acme.dev/map.xml\n')
    ).toEqual(['https://acme.dev/map.xml']);
    expect(
      await readLinks(
        '<a href="../cli">CLI</a><a href="https://x.dev">x</a>',
        'https://acme.dev/docs/start',
        'ws_1'
      )
    ).toEqual(['https://acme.dev/cli', 'https://x.dev/']);
  });
});

/**
 * Security.
 * Anyone in the workspace adds a site; its robots.txt and sitemap.xml (5 MB each) were
 * parsed in the API process by regexes that backtrack: `<loc>` and 4 KB of
 * spaces took 10.6 s (cubic), 200K blank robots lines over 15 s, 50K slashes
 * 1.2 s, and the daily re-check ran them again. Each case here is a 5 MB file.
 */
describe('a hostile sitemap or robots.txt parses in linear time', () => {
  const FIVE_MB = 5 * 1024 * 1024;

  it("keeps a sitemap to the protocol's 50,000 addresses", () => {
    // A 5 MB sitemap holds about 240K short entries. Each one costs URL parsing,
    // and spreading that many into one push threw a RangeError.
    const pages = Array.from(
      { length: 60_000 },
      (_, at) => `https://acme.dev/p${at}`
    );

    expect(readSitemap(urlset(pages)).pages).toHaveLength(50_000);
  });

  // Each bound tells linear from quadratic, not fast from slow: a quadratic
  // pass over these megabytes takes minutes, a linear one tens of milliseconds.
  // 100 ms failed a busy CI runner at 111 ms (2026-12-01), so 500 ms.
  const ms = (work: () => unknown): number => {
    const started = performance.now();
    work();
    return performance.now() - started;
  };

  it('a <loc> that runs into megabytes of spaces and never closes', () => {
    const xml = `<urlset><url><loc>${' '.repeat(FIVE_MB)}x`;
    expect(ms(() => readSitemap(xml))).toBeLessThan(500);
  });

  it('many <loc> entries each followed by spaces', () => {
    const entry = `<loc>${' '.repeat(20_000)}x`;
    const xml = entry.repeat(Math.floor(FIVE_MB / entry.length));
    expect(ms(() => readSitemap(xml))).toBeLessThan(500);
  });

  it('a robots.txt of blank lines with no Sitemap line after them', () => {
    // From every line start `^\s*` ran across all the blank lines below it.
    const robots = `${'\n'.repeat(FIVE_MB)}User-agent: *`;
    let found: string[] = ['not read'];
    expect(ms(() => (found = readRobotsSitemaps(robots)))).toBeLessThan(500);
    expect(found).toEqual([]);
  });

  it('a robots.txt of one 5 MB line of `sitemap:`, and of 400K Sitemap lines', () => {
    // Each line is looked at once, however many times it holds the word.
    const oneLine = 'sitemap:'.repeat(FIVE_MB / 8);
    let found: string[] = ['not read'];
    expect(ms(() => (found = readRobotsSitemaps(oneLine)))).toBeLessThan(500);
    expect(found).toEqual([oneLine.slice('sitemap:'.length)]);

    const many = 'Sitemap: https://acme.dev/m.xml\n'.repeat(400_000);
    expect(ms(() => (found = readRobotsSitemaps(many)))).toBeLessThan(1000);
    expect(found).toHaveLength(400_000);
  });

  it('a sitemap page address of megabytes of slashes and one letter', async () => {
    // `/\/+$/` retried from every slash and failed at the letter each time.
    // Longer than a person may type, it is now dropped before any path work.
    const hostile = `https://acme.dev/docs/a${'/'.repeat(FIVE_MB)}b`;
    serve({ 'https://acme.dev/sitemap.xml': urlset([hostile]) });
    const started = performance.now();
    const site = await discoverSitePages('https://acme.dev/docs', 'ws_1');
    expect(performance.now() - started).toBeLessThan(500);
    expect(site.pages).toEqual(['https://acme.dev/docs']);
  });

  it('a sitemap page address longer than one a person may type is not a page', async () => {
    const base = 'https://acme.dev/docs/';
    const atCap = `${base}${'a'.repeat(MAX_SOURCE_URL_CHARS - base.length)}`;
    const overCap = `${base}${'b'.repeat(MAX_SOURCE_URL_CHARS - base.length + 1)}`;
    serve({
      'https://acme.dev/sitemap.xml': urlset([
        overCap,
        atCap,
        'https://acme.dev/docs/ok',
      ]),
    });

    const site = await discoverSitePages('https://acme.dev/docs', 'ws_1');

    expect(site.pages).toEqual([
      'https://acme.dev/docs',
      atCap,
      'https://acme.dev/docs/ok',
    ]);
  });

  it('a page link longer than one a person may type is not a page', async () => {
    serve({
      'https://acme.dev/docs': `<a href="/docs/${'c'.repeat(MAX_SOURCE_URL_CHARS)}">long</a><a href="/docs/ok">ok</a>`,
    });

    const site = await discoverSitePages('https://acme.dev/docs', 'ws_1');

    expect(site.pages).toEqual([
      'https://acme.dev/docs',
      'https://acme.dev/docs/ok',
    ]);
  });

  it('a start address of slashes and one letter', () => {
    const start = `https://acme.dev/docs${'/'.repeat(1024 * 1024)}x`;
    expect(ms(() => siteScope(start))).toBeLessThan(500);
  });

  it('trims and decodes each <loc>, drops an empty one, reads robots lines', () => {
    expect(
      readSitemap(
        '<urlset><loc>\n  https://acme.dev/a?x=1&amp;y=2  \n</loc><LOC>https://acme.dev/b</LOC><loc>  </loc></urlset>'
      ).pages
    ).toEqual(['https://acme.dev/a?x=1&y=2', 'https://acme.dev/b']);
    expect(
      readRobotsSitemaps(
        'User-agent: *\r\n  SITEMAP: https://acme.dev/a.xml  \r\nsitemap:https://acme.dev/b.xml\nSitemap: two words\n'
      )
    ).toEqual(['https://acme.dev/a.xml', 'https://acme.dev/b.xml']);
  });
});

describe('discoverSitePages', () => {
  it('keeps only the pages under the address, the given page first', async () => {
    serve({
      'https://gethrbr.com/sitemap.xml': urlset([
        'https://gethrbr.com',
        'https://gethrbr.com/about',
        'https://gethrbr.com/docs',
        'https://gethrbr.com/docs/quickstart',
        'https://gethrbr.com/docs/cli',
        'https://gethrbr.com/blog/codex-skills',
        'https://gethrbr.com/legal/terms',
      ]),
    });

    const site = await discoverSitePages(
      'https://gethrbr.com/docs/cli',
      'ws_1'
    );

    // `/docs/cli` is the address, so only it and what sits under it.
    expect(site.pages).toEqual(['https://gethrbr.com/docs/cli']);

    const docs = await discoverSitePages('https://gethrbr.com/docs/', 'ws_1');
    expect(docs.pages).toEqual([
      'https://gethrbr.com/docs',
      'https://gethrbr.com/docs/quickstart',
      'https://gethrbr.com/docs/cli',
    ]);
    expect(docs.foundTotal).toBe(3);
  });

  it('counts www. and bare host as one page', async () => {
    serve({
      'https://www.acme.dev/sitemap.xml': urlset([
        'https://acme.dev/docs/cli',
        'https://acme.dev/docs/api',
      ]),
    });

    const site = await discoverSitePages(
      'https://www.acme.dev/docs/cli',
      'ws_1'
    );

    expect(site.pages).toEqual(['https://www.acme.dev/docs/cli']);
  });

  it('follows a sitemap named in robots.txt, and a sitemap index', async () => {
    serve({
      'https://acme.dev/robots.txt':
        'Sitemap: https://acme.dev/sitemap-index.xml\nSitemap: https://evil.dev/s.xml',
      'https://acme.dev/sitemap-index.xml':
        '<sitemapindex><sitemap><loc>https://acme.dev/sitemap-docs.xml</loc></sitemap></sitemapindex>',
      'https://acme.dev/sitemap-docs.xml': urlset([
        'https://acme.dev/docs/a',
        'https://acme.dev/docs/b',
      ]),
    });

    const site = await discoverSitePages('https://acme.dev/docs', 'ws_1');

    expect(site.pages).toEqual([
      'https://acme.dev/docs',
      'https://acme.dev/docs/a',
      'https://acme.dev/docs/b',
    ]);
    // Another host's sitemap is never fetched.
    expect(
      fetchWebResourceMock.mock.calls.map((call) => call[0])
    ).not.toContain('https://evil.dev/s.xml');
  });

  it('falls back to the page links when the site has no sitemap', async () => {
    serve({
      'https://acme.dev/docs':
        '<a href="/docs/setup">Setup</a><a href="/blog">Blog</a><a href="deploy">Deploy</a>',
    });

    const site = await discoverSitePages('https://acme.dev/docs', 'ws_1');

    expect(site.pages).toEqual([
      'https://acme.dev/docs',
      'https://acme.dev/docs/setup',
    ]);
  });

  it(`stops at ${MAX_SITE_PAGES} pages and reports how many it found`, async () => {
    const locs = Array.from(
      { length: 45 },
      (_, i) => `https://acme.dev/docs/p${i}`
    );
    serve({ 'https://acme.dev/sitemap.xml': urlset(locs) });

    const site = await discoverSitePages('https://acme.dev/docs', 'ws_1');

    expect(site.pages).toHaveLength(MAX_SITE_PAGES);
    expect(site.foundTotal).toBe(46);
  });
});
