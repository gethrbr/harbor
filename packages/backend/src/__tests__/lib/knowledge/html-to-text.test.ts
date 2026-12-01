import { htmlToText, MAX_HTML_CHARS } from '@/lib/knowledge/html-to-text';

const page = (
  body: string,
  head = '<title>Knowledge and review · Harbor</title>'
): string =>
  `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

describe('htmlToText', () => {
  it('drops script contents, including Next.js render data and JSON-LD', () => {
    const { text } = htmlToText(
      page(`
        <main><p>Every webhook handler is idempotent on the event id.</p></main>
        <script>(self.__next_f=self.__next_f||[]).push([1,"{\\"children\\":1}"])</script>
        <script type="application/ld+json">{"@context":"https://schema.org"}</script>
        <style>.a{color:red}</style>
        <noscript>Enable JavaScript</noscript>`)
    );

    expect(text).toBe('Every webhook handler is idempotent on the event id.');
  });

  it('reads the one <main>, keeping its header and asides and dropping its nav', () => {
    const { text } = htmlToText(
      page(`
        <header class="nav">How it works Docs Get early access</header>
        <main>
          <nav class="docs__bc">Home / Docs / Knowledge and review</nav>
          <header class="docs-page__head"><h1>What gets in, and what stays.</h1><p>Five kinds of knowledge.</p></header>
          <aside class="docs-note">A rule a person approved is never archived by a timer.</aside>
          <nav class="docs-pager">Previous Sources Next Spaces</nav>
        </main>
        <footer>Decide once. Every agent knows.</footer>`)
    );

    expect(text).toContain('# What gets in, and what stays.');
    expect(text).toContain('Five kinds of knowledge.');
    expect(text).toContain(
      'A rule a person approved is never archived by a timer.'
    );
    expect(text).not.toMatch(
      /How it works|Home \/ Docs|Previous Sources|Decide once/
    );
  });

  it('falls back to <body> without its header, footer and asides', () => {
    const { text } = htmlToText(
      page(`
        <header>Site menu</header>
        <div><h2>Deploys</h2><p>Deploys go out from master only.</p></div>
        <aside>Related posts</aside>
        <footer>Copyright</footer>`)
    );

    expect(text).toBe('## Deploys\n\nDeploys go out from master only.');
  });

  it('reads the body when a page has several <main> elements', () => {
    const { text } = htmlToText(
      page('<main><p>First part.</p></main><main><p>Second part.</p></main>')
    );

    expect(text).toContain('First part.');
    expect(text).toContain('Second part.');
  });

  it('keeps structure as Markdown: headings, list items, code fences, table rows', () => {
    const { text } = htmlToText(
      page(`<main>
        <h2>Rules</h2>
        <ul><li>Money is stored in integer minor units.</li><li>Pages cap at 200.</li></ul>
        <pre><code>npx harborloop context</code></pre>
        <table><tr><th>Kind</th><th>What it is</th></tr><tr><td>Gotcha</td><td>A trap</td></tr></table>
      </main>`)
    );

    expect(text).toContain('## Rules');
    expect(text).toContain('- Money is stored in integer minor units.');
    expect(text).toContain('- Pages cap at 200.');
    // `pre` must not be raw text: raw, it kept its `<code>` tags.
    expect(text).toContain('```\nnpx harborloop context\n```');
    expect(text).not.toContain('<code>');
    expect(text).toContain('Kind | What it is\nGotcha | A trap');
  });

  it('keeps a row on one line when its cells hold paragraphs, as Word writes them', () => {
    const { text } = htmlToText(
      '<table><tr><td><p>Tier</p></td><td><p>Approver</p></td></tr><tr><td><p>Over $500</p></td><td><p>Finance</p><p>lead</p></td></tr></table>'
    );

    expect(text).toBe('Tier | Approver\nOver $500 | Finance lead');
  });

  it('spaces what CSS lays apart, but not a word or code', () => {
    const { text } = htmlToText(
      page(`<main>
        <h2><span>Step 1</span><span>Install</span></h2>
        <ul><li><a href="/docs/quickstart">Quickstart</a><span>Ten minutes to a served rule.</span></li></ul>
        <p><b>New</b>Harbor now works with Codex</p>
        <p><span>1d ago</span>Move payment calls to the queue</p>
        <p>Run <code>harbor</code>'s check: pre<em>fix</em> and JavaScript stay one word.</p>
        <pre><code><span>const</span><span>x</span><span>=</span><span>1</span></code></pre>
      </main>`)
    );

    expect(text).toContain('## Step 1 Install');
    expect(text).toContain('- Quickstart Ten minutes to a served rule.');
    expect(text).toContain('New Harbor now works with Codex');
    expect(text).toContain('1d ago Move payment calls to the queue');
    expect(text).toContain(
      "Run harbor's check: prefix and JavaScript stay one word."
    );
    expect(text).toContain('```\nconstx=1\n```');
    expect(text).not.toContain('\uE000');
  });

  it('decodes entities', () => {
    const { text } = htmlToText(
      page(
        '<main><p>Use &lt;Guard&gt; &amp; never &quot;skip&quot; it&nbsp;once.</p></main>'
      )
    );

    expect(text).toBe('Use <Guard> & never "skip" it once.');
  });

  it('takes the title from <title>, else the first <h1>, else null', () => {
    expect(htmlToText(page('<main><p>x</p></main>')).title).toBe(
      'Knowledge and review · Harbor'
    );
    expect(htmlToText(page('<main><h1>Runbook</h1></main>', '')).title).toBe(
      'Runbook'
    );
    expect(htmlToText(page('<main><p>x</p></main>', '')).title).toBeNull();
  });
});

/**
 * Security: the page reader runs in the extraction child, on at
 * most `MAX_HTML_CHARS` of a page. A cut page ends with its `<main>`, `<body>`
 * and `<html>` still open, and the parser's default repair of open elements
 * moved their children one at a time, each move re-filtering the parent: a
 * body with 40K children took 6 s, 6,000 unclosed `<b>` 24 s.
 */
describe('htmlToText on a long or unclosed page', () => {
  it('reads a page past MAX_HTML_CHARS from its start, quickly, inside its <main>', () => {
    const html = page(
      `<nav>Home Docs</nav><main><h1>Guide</h1>${'<p>Use pnpm.</p>'.repeat(100_000)}</main><footer>Legal</footer>`
    );
    expect(html.length).toBeGreaterThan(MAX_HTML_CHARS);

    const started = performance.now();
    const { title, text } = htmlToText(html);

    expect(performance.now() - started).toBeLessThan(2_000);
    expect(title).toBe('Knowledge and review · Harbor');
    expect(text.startsWith('# Guide\n\nUse pnpm.\n\nUse pnpm.')).toBe(true);
    expect(text).not.toContain('Home');
  });

  it('parses 36 KB of unclosed tags without the cubic repair', () => {
    const html = page(`<main><p>Kept.</p>${'<b>'.repeat(12_000)}x`);
    // Twelve thousand levels can pass the walk's stack, and the child reports
    // that as a refusal. Either way, what is asserted is the time it took.
    const read = (): unknown => {
      try {
        return htmlToText(html);
      } catch (error) {
        return error;
      }
    };

    const started = performance.now();
    read();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('keeps an element left open at the end where it was', () => {
    // The repair moved the open `<h3>`'s words out of it: "Next" lost its
    // heading.
    const { text } = htmlToText('<html><body><main><h3>Title<h3>Next');

    expect(text).toBe('### Title\n\n### Next');
  });
});
