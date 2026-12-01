const parseCalls = { count: 0 };
jest.mock('node-html-parser', () => {
  const actual =
    jest.requireActual<typeof import('node-html-parser')>('node-html-parser');
  return {
    ...actual,
    parse: (...args: Parameters<typeof actual.parse>) => {
      parseCalls.count++;
      return actual.parse(...args);
    },
  };
});

const safeFetchMock = jest.fn();
jest.mock('@/lib/utils/ssrf-protection', () => ({
  ...jest.requireActual('@/lib/utils/ssrf-protection'),
  safeFetch: (...args: unknown[]) => safeFetchMock(...args),
}));

jest.mock('@/services/service-registry', () => ({ serviceRegistry: {} }));

import { htmlToText } from '@/lib/knowledge/html-to-text';
import {
  readWebPage,
  UnreadablePageError,
} from '@/lib/knowledge/read-web-page';
import { readLinks } from '@/lib/knowledge/site-pages';
import { TextExtractionService } from '@/services/text-extraction.service';

jest.setTimeout(120_000);

const WS = 'cmpsg6fq00007p97zbaqway56';

function serveHtml(html: string): void {
  safeFetchMock.mockResolvedValue(
    new Response(html, { headers: { 'content-type': 'text/html' } })
  );
}

interface Watched<T> {
  outcome: T | Error;
  /** The longest this process's event loop went without a turn. */
  longestStallMs: number;
  /** Peak RSS of this process above where it started. */
  growthMb: number;
}

/** Run `work`, watching this process's event loop and memory. */
async function watch<T>(work: () => Promise<T>): Promise<Watched<T>> {
  const startRss = process.memoryUsage.rss();
  let peakRss = startRss;
  let last = performance.now();
  let longestStallMs = 0;
  const ticker = setInterval(() => {
    const now = performance.now();
    longestStallMs = Math.max(longestStallMs, now - last);
    last = now;
    peakRss = Math.max(peakRss, process.memoryUsage.rss());
  }, 10);
  let outcome: T | Error;
  try {
    outcome = await work();
  } catch (error) {
    outcome = error as Error;
  } finally {
    clearInterval(ticker);
  }
  longestStallMs = Math.max(longestStallMs, performance.now() - last);
  return {
    outcome,
    longestStallMs,
    growthMb: (Math.max(peakRss, process.memoryUsage.rss()) - startRss) / 1e6,
  };
}

beforeEach(() => {
  safeFetchMock.mockReset();
  parseCalls.count = 0;
});

describe('HTML is parsed in the extraction child', () => {
  it('a 6 MB page of <i>a</i>: read from its start, in the child', async () => {
    serveHtml(`<html><body>${'<i>a</i>'.repeat(750_000)}</body></html>`);

    const run = await watch(() =>
      readWebPage('https://attacker.example/big', WS)
    );

    expect(run.outcome).not.toBeInstanceOf(Error);
    expect(parseCalls.count).toBe(0);
    expect(run.longestStallMs).toBeLessThan(250);
    expect(run.growthMb).toBeLessThan(150);
    // Cut at MAX_HTML_CHARS, and still text: a page past the cap is read
    // from its start, not refused.
    const page = run.outcome as Awaited<ReturnType<typeof readWebPage>>;
    expect(page.text.startsWith('a a a')).toBe(true);
  });

  it('36 KB of unclosed <b>: refused by the child, the API never stalls', async () => {
    serveHtml(
      `<html><body><p>${'Some words. '.repeat(40)}</p>${'<b>'.repeat(12_000)}x</body></html>`
    );

    const run = await watch(() =>
      readWebPage('https://attacker.example/nested', WS)
    );

    expect(run.outcome).toBeInstanceOf(UnreadablePageError);
    expect((run.outcome as Error).message).toBe(
      'This page is too large or complex for Harbor to read. Upload or paste its text instead.'
    );
    expect(parseCalls.count).toBe(0);
    expect(run.longestStallMs).toBeLessThan(250);
  });

  it('a normal page converts exactly as it did in this process', async () => {
    const html = `<!doctype html><html><head><title>Deploys · Acme</title><style>p{}</style></head>
      <body><header>Acme</header><nav><a href="/">Home</a></nav>
      <main><h1>Deploys</h1><p>We ship from <b>master</b> only, every <em>weekday</em>.</p>
      <ul><li>Run the <code>migrate</code> step first.</li><li>Never on Fridays.</li></ul>
      <table><tr><th>Env</th><th>Who</th></tr><tr><td><p>prod</p></td><td>on-call</td></tr></table>
      <ol><li>First</li><li>Then <a href="/ci">CI</a></li></ol>
      <pre><code>npm run deploy -- --env=prod
</code></pre><aside>A rule a person approved is never archived by a timer.</aside>
      <p>${'Every webhook handler is idempotent on the event id. '.repeat(8)}</p></main>
      <footer>© Acme</footer><script>window.x = "<p>not text</p>";</script></body></html>`;
    serveHtml(html);

    const page = await readWebPage('https://acme.dev/deploys', WS);
    expect(parseCalls.count).toBe(0);

    const inProcess = htmlToText(html);
    expect(page.title).toBe(inProcess.title);
    expect(page.text).toBe(inProcess.text);
    expect(page.text).toContain('# Deploys');
    expect(page.text).toContain('- Never on Fridays.');
  });

  it("a site's start page of 6 MB of links: read for its links in the child", async () => {
    const html = `<a href="/docs/one">1</a>${'<a href="x">x</a>'.repeat(350_000)}`;

    const run = await watch(() =>
      readLinks(html, 'https://acme.dev/docs/', WS)
    );

    expect(parseCalls.count).toBe(0);
    expect(run.longestStallMs).toBeLessThan(250);
    const links = run.outcome as string[];
    expect(links[0]).toBe('https://acme.dev/docs/one');
    expect(links[1]).toBe('https://acme.dev/docs/x');
  });

  it('an uploaded .html file of 6 MB: read in the child', async () => {
    const html = `<html><body>${'<i>a</i>'.repeat(750_000)}</body></html>`;

    const run = await watch(() =>
      new TextExtractionService().extractTextFromBuffer(
        Buffer.from(html),
        'text/html',
        'export.html',
        WS
      )
    );

    expect(run.outcome).toMatchObject({ success: true });
    expect(parseCalls.count).toBe(0);
    expect(run.longestStallMs).toBeLessThan(250);
    expect(run.growthMb).toBeLessThan(150);
  });
});
