/**
 * Reading one address, routed by what
 * the server says it sent. Before this, every response was tag-stripped as
 * HTML, so a PDF link sent its raw bytes to the model.
 */
const safeFetchMock = jest.fn();
jest.mock('@/lib/utils/ssrf-protection', () => ({
  ...jest.requireActual('@/lib/utils/ssrf-protection'),
  safeFetch: (...args: unknown[]) => safeFetchMock(...args),
}));

const extractTextFromBufferMock = jest.fn();
jest.mock('@/services/service-registry', () => ({
  serviceRegistry: {
    getTextExtractionService: () => ({
      extractTextFromBuffer: extractTextFromBufferMock,
    }),
  },
}));

import { MAX_SOURCE_CONTENT_CHARS } from '@/lib/constants/knowledge-source';
import {
  MAX_PAGE_BYTES,
  readWebPage,
  UnreadablePageError,
} from '@/lib/knowledge/read-web-page';
import { SsrfBlockedError } from '@/lib/utils/ssrf-protection';

const PROSE = 'Every webhook handler is idempotent on the event id. '.repeat(
  10
);

function respond(
  body: string | Uint8Array<ArrayBuffer>,
  init: {
    status?: number;
    type?: string;
    headers?: Record<string, string>;
  } = {}
): void {
  const headers: Record<string, string> = { ...init.headers };
  if (init.type !== undefined) headers['content-type'] = init.type;
  safeFetchMock.mockResolvedValue(
    new Response(body, { status: init.status ?? 200, headers })
  );
}

async function refusal(url = 'https://acme.dev/page'): Promise<Error> {
  try {
    await readWebPage(url, 'ws_1');
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected readWebPage to throw');
}

beforeEach(() => {
  safeFetchMock.mockReset();
  extractTextFromBufferMock.mockReset();
});

describe('readWebPage', () => {
  it('reads HTML through the HTML reader and names the page after its title', async () => {
    respond(
      `<html><head><title>Handbook · Acme</title></head><body><main><p>${PROSE}</p></main><script>junk()</script></body></html>`,
      { type: 'text/html; charset=utf-8' }
    );

    const page = await readWebPage('https://acme.dev/handbook', 'ws_1');

    expect(page.title).toBe('Handbook · Acme');
    expect(page.text).toBe(PROSE.trim());
    expect(page.truncated).toBe(false);
  });

  it('asks as Harbor, for the types it can read', async () => {
    respond(PROSE, { type: 'text/plain' });

    await readWebPage('https://acme.dev/rules.txt', 'ws_1');

    const init = safeFetchMock.mock.calls[0][1];
    expect(init.headers['User-Agent']).toMatch(/HarborBot/);
    expect(init.headers.Accept).toMatch(/text\/html/);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('reads Markdown and plain text as they are', async () => {
    respond(`# Rules\n\n${PROSE}`, { type: 'text/markdown' });

    const page = await readWebPage('https://raw.acme.dev/RULES.md', 'ws_1');

    expect(page.text).toBe(`# Rules\n\n${PROSE}`.trim());
    expect(page.title).toBeNull();
  });

  it('reads a PDF with the same sandboxed parser an upload uses', async () => {
    respond(new Uint8Array(Buffer.from('%PDF-1.7 bytes')), {
      type: 'application/pdf',
    });
    extractTextFromBufferMock.mockResolvedValue({ success: true, text: PROSE });

    const page = await readWebPage('https://acme.dev/handbook.pdf', 'ws_1');

    expect(page.text).toBe(PROSE.trim());
    const [buffer, mime, , workspaceId] =
      extractTextFromBufferMock.mock.calls[0];
    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(mime).toBe('application/pdf');
    expect(workspaceId).toBe('ws_1');
  });

  it('sniffs a PDF served without a type', async () => {
    respond(new Uint8Array(Buffer.from('%PDF-1.4 bytes')), {
      type: 'application/octet-stream',
    });
    extractTextFromBufferMock.mockResolvedValue({ success: true, text: PROSE });

    await readWebPage('https://acme.dev/download?id=7', 'ws_1');

    expect(extractTextFromBufferMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a PDF the parser cannot read, with its reason', async () => {
    respond(new Uint8Array(Buffer.from('%PDF-1.7')), {
      type: 'application/pdf',
    });
    extractTextFromBufferMock.mockResolvedValue({
      success: false,
      error: 'Scanned PDF, no text layer',
    });

    const error = await refusal();

    expect(error).toBeInstanceOf(UnreadablePageError);
    expect(error.message).toBe('Scanned PDF, no text layer');
  });

  it('refuses a type it has no reader for, saying what to do instead', async () => {
    respond(new Uint8Array([137, 80, 78, 71]), { type: 'image/png' });

    const error = await refusal();

    expect(error).toBeInstanceOf(UnreadablePageError);
    expect(error.message).toMatch(
      /image\/png.*Upload the file or paste its text/
    );
  });

  it('refuses a page with almost no text: a shell its scripts fill in', async () => {
    respond('<html><body><div id="root"></div><p>Loading…</p></body></html>', {
      type: 'text/html',
    });

    const error = await refusal();

    expect(error).toBeInstanceOf(UnreadablePageError);
    expect(error.message).toMatch(/builds its text in the browser/);
  });

  it('cuts the TEXT at the stored ceiling and says so', async () => {
    respond('x'.repeat(MAX_SOURCE_CONTENT_CHARS + 50), { type: 'text/plain' });

    const page = await readWebPage('https://acme.dev/big.txt', 'ws_1');

    expect(page.text).toHaveLength(MAX_SOURCE_CONTENT_CHARS);
    expect(page.truncated).toBe(true);
  });

  it('refuses a body over the byte cap, declared or streamed', async () => {
    respond('x', {
      type: 'text/plain',
      headers: { 'content-length': String(MAX_PAGE_BYTES + 1) },
    });
    expect(await refusal()).toBeInstanceOf(UnreadablePageError);

    const big = new Uint8Array(MAX_PAGE_BYTES + 1);
    safeFetchMock.mockResolvedValue(
      new Response(new Blob([big]).stream(), {
        headers: { 'content-type': 'text/plain' },
      })
    );
    const streamed = await refusal();
    expect(streamed).toBeInstanceOf(UnreadablePageError);
    expect(streamed.message).toMatch(/larger than 10 MB/);
  });

  it('treats a 4xx as final and a 5xx as worth retrying', async () => {
    respond('gone', { status: 404, type: 'text/html' });
    const notFound = await refusal();
    expect(notFound).toBeInstanceOf(UnreadablePageError);
    expect(notFound.message).toMatch(/answered 404/);

    respond('busy', { status: 503, type: 'text/html' });
    const unavailable = await refusal();
    expect(unavailable).not.toBeInstanceOf(UnreadablePageError);
    expect(unavailable.message).toMatch(/answered 503/);
  });

  it('refuses private and local addresses as final', async () => {
    safeFetchMock.mockRejectedValue(
      new SsrfBlockedError('http://169.254.169.254/')
    );

    const error = await refusal('http://169.254.169.254/');

    expect(error).toBeInstanceOf(UnreadablePageError);
    expect(error.message).toBe('Private and local URLs are not allowed');
  });
});
