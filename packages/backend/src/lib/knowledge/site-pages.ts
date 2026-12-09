import { MAX_SOURCE_URL_CHARS } from '@/lib/constants/knowledge-source';
import {
  extractInChild,
  IsolatedExtractionError,
} from '@/lib/utils/isolated-extraction';

import { decodeBody, fetchWebResource } from './read-web-page';

/**
 * "Every page under this address": which pages a docs site is made of.
 *
 * The sitemap first, because it is the site's own list and includes pages no
 * menu links to; the page's links when there is no sitemap. Either way only
 * same-host pages under the given path are kept, which is what makes
 * `gethrbr.com/docs` mean the 13 docs pages and not the blog and legal pages
 * the same sitemap lists.
 */

/** The most pages a site import adds (`UsageCaps.sitePages` may set fewer). */
export const MAX_SITE_PAGES = 30;

/** Child sitemaps followed from a sitemap index. */
const MAX_CHILD_SITEMAPS = 5;

const MAX_SITEMAP_BYTES = 5 * 1024 * 1024;

const NOT_A_PAGE =
  /\.(png|jpe?g|gif|svg|webp|avif|ico|css|js|mjs|json|xml|txt|zip|gz|tar|mp4|webm|mp3|woff2?|ttf|eot)$/i;

interface SiteScope {
  origin: string;
  /** Host without a leading `www.`, so `www.acme.dev` and `acme.dev` are one site. */
  host: string;
  /** Path the pages must sit under, no trailing slash; '' for the whole site. */
  prefix: string;
}

interface SitePages {
  /** The given page first, then the rest in the order the site lists them. */
  pages: string[];
  /** How many matching pages were found before the {@link MAX_SITE_PAGES} cap. */
  foundTotal: number;
}

const bareHost = (hostname: string): string =>
  hostname.toLowerCase().replace(/^www\./, '');

function sameHost(candidate: string, scope: SiteScope): boolean {
  try {
    return bareHost(new URL(candidate).hostname) === scope.host;
  } catch {
    return false;
  }
}

/**
 * `path` without its trailing slashes. A loop, not `/\/+$/`: that regex
 * retries from every slash, so a sitemap address of slashes and one letter
 * held the API for seconds per 50K slashes.
 */
function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end--;
  return path.slice(0, end);
}

/** One spelling per page: no fragment, no trailing slash except the root. */
function canonical(url: URL): string {
  const copy = new URL(url.toString());
  copy.hash = '';
  if (copy.pathname.length > 1)
    copy.pathname = withoutTrailingSlashes(copy.pathname);
  return copy.toString();
}

export function siteScope(startUrl: string): SiteScope {
  const url = new URL(startUrl);
  let path = withoutTrailingSlashes(url.pathname);
  // `/docs/index.html` means the `/docs` section, not that one file.
  const last = path.split('/').pop() ?? '';
  if (last.includes('.')) path = path.slice(0, -last.length - 1);
  return { origin: url.origin, host: bareHost(url.hostname), prefix: path };
}

/**
 * The canonical form of `candidate` when it is a page inside `scope`, else null.
 * An address longer than a person may type is not a page: a sitemap or a link
 * can hand over megabytes of one, which would then be stored, queried for and
 * fetched.
 */
export function inScope(candidate: string, scope: SiteScope): string | null {
  if (candidate.length > MAX_SOURCE_URL_CHARS) return null;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!sameHost(candidate, scope)) return null;
  if (NOT_A_PAGE.test(url.pathname)) return null;
  const path = withoutTrailingSlashes(url.pathname);
  if (
    scope.prefix &&
    path !== scope.prefix &&
    !path.startsWith(`${scope.prefix}/`)
  ) {
    return null;
  }
  return canonical(url);
}

const XML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
};

/** The sitemap protocol's own limit on addresses in one file (sitemaps.org). */
const MAX_SITEMAP_LOCS = 50_000;

/**
 * `<loc>` entries of a sitemap, split into pages and (for an index) child sitemaps.
 *
 * The entry is read up to the next `<` and trimmed after. Trimmed inside the
 * regex (`\s*([^<]+?)\s*`), a `<loc>` and 4 KB of spaces took 10.6 s in the
 * API process, cubic in the spaces. Reading stops at the
 * protocol's 50,000: a 5 MB file holds about 240K short entries, each costing
 * URL parsing later.
 */
export function readSitemap(xml: string): {
  pages: string[];
  sitemaps: string[];
} {
  const locs: string[] = [];
  for (const match of xml.matchAll(/<loc>([^<]*)<\/loc>/gi)) {
    const loc = match[1].trim();
    if (!loc) continue;
    locs.push(
      loc.replace(/&(amp|lt|gt|quot|apos);/g, (entity) => XML_ENTITIES[entity])
    );
    if (locs.length === MAX_SITEMAP_LOCS) break;
  }
  return /<sitemapindex[\s>]/i.test(xml)
    ? { pages: [], sitemaps: locs }
    : { pages: locs, sitemaps: [] };
}

/**
 * Every `<a href>` on a page, resolved against it. The HTML is parsed in the
 * extraction child, as a page's text is; a page the
 * child cannot finish offers no links.
 */
export async function readLinks(
  html: string,
  baseUrl: string,
  workspaceId: string
): Promise<string[]> {
  let hrefs: string[];
  try {
    ({ hrefs } = await extractInChild(
      'links',
      Buffer.from(html, 'utf8'),
      workspaceId
    ));
  } catch (error) {
    if (error instanceof IsolatedExtractionError) return [];
    throw error;
  }
  const links: string[] = [];
  for (const href of hrefs) {
    try {
      links.push(new URL(href, baseUrl).toString());
    } catch {
      // A malformed href is not a page.
    }
  }
  return links;
}

/**
 * Sitemap `Sitemap:` lines from robots.txt, one line at a time. As one
 * multiline regex, `^\s*` ran from every line start across all the blank
 * lines below it: 200K blank lines held the API for over 15 s. Lines are found
 * with indexOf, not a regex split: `/[\r\n]+/` over megabytes of newlines ran
 * out of stack on a busy machine. Only lines holding `sitemap:` are looked at
 * (a plain search, one look per line), so blank or unrelated lines cost
 * nothing: walking every one of 5 MB of newlines took 180 ms on a CI runner.
 */
export function readRobotsSitemaps(robots: string): string[] {
  const found: string[] = [];
  const word = /sitemap:/gi;
  let hit: RegExpExecArray | null;
  while ((hit = word.exec(robots)) !== null) {
    const start = robots.lastIndexOf('\n', hit.index) + 1;
    const newline = robots.indexOf('\n', hit.index);
    const end = newline === -1 ? robots.length : newline;
    // trim() also drops the `\r` of a CRLF line. No regex over the line: on a
    // 5 MB line `/^sitemap:\s*(\S+)$/` ran out of stack under a full test run.
    const line = robots.slice(start, end).trim();
    if (line.slice(0, 'sitemap:'.length).toLowerCase() === 'sitemap:') {
      const url = line.slice('sitemap:'.length).trimStart();
      if (url !== '' && !/\s/.test(url)) found.push(url);
    }
    // The rest of this line is done: never search it again.
    word.lastIndex = end;
  }
  return found;
}

async function fetchText(url: string, accept: string): Promise<string | null> {
  try {
    return decodeBody(
      await fetchWebResource(url, { accept, maxBytes: MAX_SITEMAP_BYTES })
    );
  } catch {
    // No sitemap, or no robots.txt, is the common case, not a failure.
    return null;
  }
}

async function pagesFromSitemaps(scope: SiteScope): Promise<string[]> {
  const xmlAccept = 'application/xml,text/xml;q=0.9,*/*;q=0.5';
  const roots = [`${scope.origin}/sitemap.xml`];
  const robots = await fetchText(`${scope.origin}/robots.txt`, 'text/plain');
  for (const listed of robots ? readRobotsSitemaps(robots) : []) {
    // Only this site's own sitemaps: a robots.txt can point anywhere.
    if (sameHost(listed, scope) && !roots.includes(listed)) roots.push(listed);
  }

  const pages: string[] = [];
  const queue = [...roots];
  let fetched = 0;
  while (queue.length > 0 && fetched < MAX_CHILD_SITEMAPS + roots.length) {
    const next = queue.shift()!;
    fetched++;
    const xml = await fetchText(next, xmlAccept);
    if (!xml) continue;
    const sitemap = readSitemap(xml);
    // A loop, not a spread: tens of thousands of arguments can overflow the stack.
    for (const page of sitemap.pages) pages.push(page);
    queue.push(...sitemap.sitemaps.slice(0, MAX_CHILD_SITEMAPS));
    // The first sitemap that lists pages is the site's list; the rest are mirrors.
    if (sitemap.pages.length > 0) break;
  }
  return pages;
}

/** Same page whatever the scheme or `www.`: `www.acme.dev/docs` is `acme.dev/docs`. */
function pageKey(page: string): string {
  const url = new URL(page);
  return `${bareHost(url.hostname)}${url.pathname}${url.search}`;
}

function uniqueInScope(
  candidates: readonly string[],
  scope: SiteScope
): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const candidate of candidates) {
    const page = inScope(candidate, scope);
    if (page === null || seen.has(pageKey(page))) continue;
    seen.add(pageKey(page));
    kept.push(page);
  }
  return kept;
}

/**
 * The pages under `startUrl`. `workspaceId` is whose share of the extraction
 * line the links fallback takes. `startHtml` is the start page's HTML when the
 * caller already has it, for that fallback.
 */
export async function discoverSitePages(
  startUrl: string,
  workspaceId: string,
  startHtml?: string
): Promise<SitePages> {
  const scope = siteScope(startUrl);
  const start = canonical(new URL(startUrl));

  let found = uniqueInScope(await pagesFromSitemaps(scope), scope);
  if (found.length === 0) {
    const html = startHtml ?? (await fetchText(startUrl, 'text/html'));
    found = html
      ? uniqueInScope(await readLinks(html, startUrl, workspaceId), scope)
      : [];
  }

  const pages = [
    start,
    ...found.filter((page) => pageKey(page) !== pageKey(start)),
  ];
  return { pages: pages.slice(0, MAX_SITE_PAGES), foundTotal: pages.length };
}
