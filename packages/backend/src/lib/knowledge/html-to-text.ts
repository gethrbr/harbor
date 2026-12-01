import { HTMLElement, NodeType, parse, type Node } from 'node-html-parser';

/**
 * A web page as text the extractor can read: its words, in order, with the
 * structure that matters kept as Markdown (`#` headings, `- ` list items, code
 * fences), and nothing else.
 *
 * `<script>` contents are dropped, not just their tags: a framework page
 * carries its whole render tree as JSON in scripts.
 *
 * Runs in the extraction child (`extractInChild('html' | 'links' | 'docx')`),
 * never in the API process, because node-html-parser's tree grows by about 140
 * bytes of heap per character of dense markup. The child loads this file by
 * path, so it imports nothing but the parser: no `@/` alias, no logger.
 */

/**
 * The most HTML read from one page. 1,000,000 characters of the densest flat
 * markup (`<i>a</i>` over and over) build a tree of about 140 MB, which the
 * child's 256 MB heap holds; 2 MB of it needed 260 MB and would be refused.
 * A docs-shaped page this size reads in under 200 ms. A longer page is read
 * from its start: its text still comes back, just not its tail. One shape is
 * still slower than linear in the parser, many siblings with text between
 * them (40K took 6.5 s); a page with tens of thousands of them in one parent
 * is refused by the child's 20 s, never charged to the API.
 */
export const MAX_HTML_CHARS = 1_000_000;

export interface HtmlText {
  /** `<title>`, else the first `<h1>`; null when the page names itself nowhere. */
  title: string | null;
  text: string;
}

/** Never content, wherever they sit. `nav` included: breadcrumbs, sidebars, pagers. */
const NEVER_CONTENT =
  'script, style, noscript, svg, template, iframe, object, canvas, nav, form, button, select';

/**
 * Page chrome, but only outside the content box. Inside `<main>` a `<header>`
 * holds the page title and intro and an `<aside>` holds callouts, which carry
 * real content. Dropping them everywhere would lose it.
 */
const CHROME_OUTSIDE_CONTENT = 'header, footer, aside';

/** Elements that end a line of text. */
const BLOCK_TAGS = new Set([
  'address',
  'article',
  'blockquote',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'header',
  'aside',
  'main',
  'ol',
  'p',
  'section',
  'summary',
  'table',
  'tbody',
  'thead',
  'tfoot',
  'ul',
]);

/**
 * The content box: the page's one `<main>`, else its one `<article>`, else
 * `<body>`. Several of either is a listing page, so the body is the honest read.
 */
function contentBox(root: HTMLElement): HTMLElement {
  const mains = root.querySelectorAll('main');
  if (mains.length === 1) return mains[0];
  const articles = root.querySelectorAll('article');
  if (articles.length === 1) return articles[0];
  return root.querySelector('body') ?? root;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Where a tag stood, until {@link closeSeams} decides whether it needs a space.
 *
 * CSS lays out what the markup glues together: `<a>Quickstart</a><span>Ten
 * minutes</span>` would read "QuickstartTen minutes". A space at every tag
 * would break `pre<em>fix</em>` and `<a>Harbor</a>'s` instead. So two elements
 * that touch always get a space (a space too many is harmless, a missing one
 * garbles a word), and a tag between text gets one only where a lowercase
 * letter or a digit meets a capital. `pre` is read whole and never seamed.
 */
/** A private-use character: no page text means anything by it. */
const SEAM = '\uE000';

function closeSeams(text: string): string {
  return text
    .replace(/([\p{Ll}\p{N}])\uE000+(?=\p{Lu})/gu, '$1 ')
    .replaceAll(SEAM, '');
}

/** Whether the node at `index` directly follows another element. */
function followsElement(siblings: readonly Node[], index: number): boolean {
  return index > 0 && siblings[index - 1] instanceof HTMLElement;
}

/** An element's words, seamed like {@link render}'s, before {@link closeSeams}. */
function seamedText(element: HTMLElement): string {
  return element.childNodes
    .map((child, index, siblings) => {
      if (!(child instanceof HTMLElement)) return child.text;
      const gap = followsElement(siblings, index) ? ' ' : '';
      return `${gap}${SEAM}${seamedText(child)}${SEAM}`;
    })
    .join('');
}

const wordsOf = (element: HTMLElement): string =>
  collapse(closeSeams(seamedText(element)));

function render(box: HTMLElement): string {
  const out: string[] = [];

  const walk = (node: Node): void => {
    const siblings = node.childNodes;
    for (let index = 0; index < siblings.length; index++) {
      const child = siblings[index];
      if (child.nodeType === NodeType.TEXT_NODE) {
        // `.text` on a text node is entity-decoded; `.rawText` is not.
        out.push(child.text);
        continue;
      }
      if (!(child instanceof HTMLElement)) continue;
      if (followsElement(siblings, index)) out.push(' ');

      const tag = child.rawTagName?.toLowerCase() ?? '';
      const heading = /^h([1-6])$/.exec(tag);
      if (heading) {
        const words = wordsOf(child);
        if (words)
          out.push(`\n\n${'#'.repeat(Number(heading[1]))} ${words}\n\n`);
        continue;
      }
      if (tag === 'pre') {
        out.push(`\n\n\`\`\`\n${child.text.replace(/\n+$/, '')}\n\`\`\`\n\n`);
        continue;
      }
      if (tag === 'br') {
        out.push('\n');
        continue;
      }
      if (tag === 'li') {
        out.push('\n- ');
        walk(child);
        out.push('\n');
        continue;
      }
      if (tag === 'tr') {
        // One line per row; a block's blank line between rows reads as two tables.
        walk(child);
        out.push('\n');
        continue;
      }
      if (tag === 'td' || tag === 'th') {
        // A cell's words, on the row's line. Word and Confluence wrap every
        // cell in a `<p>`, and walked as blocks a row became a line per cell.
        out.push(wordsOf(child), ' | ');
        continue;
      }
      if (BLOCK_TAGS.has(tag)) {
        out.push('\n');
        walk(child);
        out.push('\n');
        continue;
      }
      out.push(SEAM);
      walk(child);
      out.push(SEAM);
    }
  };

  walk(box);

  return (
    closeSeams(out.join(''))
      // A table row ends in the separator its last cell added.
      .replace(/ \| *\n/g, '\n')
      .replace(/[ \t\u00a0]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

/**
 * Elements still open where the HTML ends stay where they are. The parser's
 * default "repair" removes each one and moves its children up one at a time,
 * and every move re-filters the parent's children: 6,000 unclosed `<b>` took
 * 24 s, and a body cut at {@link MAX_HTML_CHARS} with 40K children 6 s. Kept
 * open, both parse in milliseconds, and a cut page keeps its `<main>`. A page
 * that closes its tags parses the same either way.
 */
const KEEP_UNCLOSED = { parseNoneClosedTags: true } as const;

export function htmlToText(html: string): HtmlText {
  // Script, style and noscript stay raw text, so a `<` inside an inline script
  // is not parsed as markup. `pre` is not raw, unlike the parser default:
  // raw, its `.text` keeps the `<code>` tags and the entities of every block.
  const root = parse(html.slice(0, MAX_HTML_CHARS), {
    ...KEEP_UNCLOSED,
    comment: false,
    blockTextElements: { script: true, noscript: true, style: true },
  });

  const titleTag = collapse(root.querySelector('title')?.text ?? '');
  const h1 = root.querySelector('h1');
  const firstH1 = h1 ? wordsOf(h1) : '';

  for (const element of root.querySelectorAll(NEVER_CONTENT)) element.remove();

  const box = contentBox(root);
  if (
    box.rawTagName?.toLowerCase() !== 'main' &&
    box.rawTagName?.toLowerCase() !== 'article'
  ) {
    for (const element of box.querySelectorAll(CHROME_OUTSIDE_CONTENT)) {
      element.remove();
    }
  }

  return {
    title: titleTag || firstH1 || null,
    text: render(box),
  };
}

/**
 * Every `<a href>` on a page, as written: the caller resolves them against
 * the page's address (`readLinks` in `site-pages.ts`). By tag name, not
 * `querySelectorAll('a[href]')`, which is quadratic in siblings: 58K links
 * took 5 s that way and 10 ms this way.
 */
export function readHrefs(html: string): string[] {
  return parse(html.slice(0, MAX_HTML_CHARS), KEEP_UNCLOSED)
    .getElementsByTagName('a')
    .flatMap((anchor) =>
      anchor.hasAttribute('href') ? [anchor.getAttribute('href') ?? ''] : []
    );
}
