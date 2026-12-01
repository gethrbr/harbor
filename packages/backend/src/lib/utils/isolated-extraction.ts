/**
 * Parse a PDF, Word, Excel or PowerPoint file, or a web page's HTML, in a
 * child process that may die, never the API.
 *
 * Anyone in the workspace can upload a knowledge source, and every one of these formats
 * can inflate: a small .docx can unpack to hundreds of MB, and a small PDF can
 * hold the event loop or inflate a stream to gigabytes.
 *
 * Why each fence is here:
 *  - A child process, not a worker thread. A worker that hit its
 *    `resourceLimits` aborted the whole process on Node 23, the parent with it.
 *  - `--max-old-space-size` bounds the V8 heap.
 *  - The watchdog thread bounds RSS. Some inflation lives in ArrayBuffers
 *    outside the heap, which the heap cap never sees, and the child's main
 *    thread is blocked inside the parser, so only another thread can act.
 *  - One child at a time, and a wall clock, so concurrent uploads cannot add
 *    up and a slow file cannot hold its slot.
 *  - The one slot is shared fairly, and the line is bounded. The workspaces
 *    take turns, each may have only so many files in line, and the excess is
 *    refused at once, so one tenant cannot queue every other tenant's upload
 *    behind slow files.
 *
 * HTML is parsed here too: a web page or uploaded `.html` (`html`), a site's
 * start page for its links (`links`), and a .docx's HTML (`docx` returns
 * text). Dense markup builds a large parse tree, so parsing it in the API
 * process could exhaust its heap.
 */
import { spawn } from 'child_process';

import type { HtmlText } from '@/lib/knowledge/html-to-text';
import logger from '@/lib/utils/logger';
import { AppError } from '@/middleware/error-handler';

/** One slide of a deck, in the deck's order. */
export interface ExtractedSlide {
  /** The title placeholder's text, when the slide has one. */
  title: string | null;
  /** Every other paragraph on the slide, in reading order. */
  text: string[];
  /** The speaker notes' paragraphs. */
  notes: string[];
}

/** What each kind of file comes back as. */
export interface IsolatedExtractionByKind {
  pdf: { text: string; pages: number; info: unknown };
  /**
   * Converted to HTML and read with `htmlToText`, both in the child, so
   * headings, lists and tables reach the model as Markdown
   * and no markup reaches the API.
   */
  docx: { text: string; messages: unknown[] };
  xlsx: { sheets: Array<{ name: string; rows: unknown[][]; csv: string }> };
  pptx: { slides: ExtractedSlide[] };
  /** A page's HTML, sent as UTF-8, read by `htmlToText`. */
  html: HtmlText;
  /** A page's HTML, sent as UTF-8: its `<a href>` values as written. */
  links: { hrefs: string[] };
}

type IsolatedExtractionKind = keyof IsolatedExtractionByKind;

/** The file was refused: too big, too slow, or the parser itself failed. */
export class IsolatedExtractionError extends Error {
  readonly code = 'EXTRACTION_REFUSED';
  constructor(message: string) {
    super(message);
    this.name = 'IsolatedExtractionError';
  }
}

/**
 * The line is full: this workspace's share of it, or the whole of it. An
 * `AppError`, so an upload that meets it answers 429 with this message.
 */
export class ExtractionBusyError extends AppError {
  readonly code = 'EXTRACTION_BUSY';
  constructor(message: string) {
    super(message, 429);
    this.name = 'ExtractionBusyError';
  }
}

/**
 * Files one workspace may have waiting or running. Five is a full chat
 * message's attachments (`MAX_FILES_PER_MESSAGE`).
 */
export const MAX_FILES_PER_WORKSPACE = 5;
/** Files that may wait, across every workspace. Each holds its buffer. */
export const MAX_FILES_WAITING = 20;

const HEAP_LIMIT_MB = 256;
const RSS_LIMIT_BYTES = 384 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

const TOO_BIG = 'This file is too large or complex to read';

/**
 * Harbor's own page reader (`html-to-text`), for the kinds that read HTML. From
 * `dist` it is plain JS. Under ts-jest and `npm run dev` it resolves to the
 * TypeScript source, which plain Node cannot load, so that child registers
 * tsx first (a devDependency, absent from the production image, and never
 * resolved there).
 */
const PAGE_READER = require.resolve('../knowledge/html-to-text');
const READS_HTML: ReadonlySet<IsolatedExtractionKind> = new Set([
  'docx',
  'html',
  'links',
]);

/** The parser each kind loads, resolved here so the child needs no cwd. */
const MODULES: Record<IsolatedExtractionKind, string> = {
  pdf: require.resolve('pdf-parse/lib/pdf-parse.js'),
  docx: require.resolve('mammoth'),
  xlsx: require.resolve('xlsx'),
  // A .pptx is a zip of XML parts; JSZip is what mammoth unzips a .docx with.
  pptx: require.resolve('jszip'),
  html: PAGE_READER,
  links: PAGE_READER,
};

/** Node flags a kind's child needs to load its modules. */
/**
 * The child parses hostile files, so it gets none of the app's secrets (AI
 * keys, the install secret, the database URL): only what Node needs to run.
 * Its arguments are paths and the file arrives on stdin.
 */
export function childEnv(
  env: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const name of [
    'PATH',
    'NODE_ENV',
    'TMPDIR',
    'TEMP',
    'TMP',
    'SystemRoot',
  ]) {
    if (env[name] !== undefined) kept[name] = env[name];
  }
  return kept;
}

function loaderFlags(kind: IsolatedExtractionKind): string[] {
  if (!READS_HTML.has(kind) || !PAGE_READER.endsWith('.ts')) return [];
  return ['--require', require.resolve('tsx/cjs')];
}

/**
 * The child, as plain JS so it runs the same from `dist` and under ts-jest.
 * argv: kind, module path, RSS limit, page reader path. The file arrives on
 * stdin; one JSON line leaves on stdout. `String.raw`, so a `\d` in the
 * child's regexes reaches the child as written instead of as a bare `d`.
 */
const CHILD_SOURCE = String.raw`
const { Worker } = require('node:worker_threads');
const [kind, modulePath, rssLimit, readerPath] = process.argv.slice(1);
new Worker(
  "const { workerData } = require('node:worker_threads');" +
    "setInterval(() => { if (process.memoryUsage.rss() > workerData) process.kill(process.pid, 'SIGKILL'); }, 25);",
  { eval: true, workerData: Number(rssLimit) }
).unref();

async function extract(buffer) {
  const parser = require(modulePath);
  if (kind === 'html') return parser.htmlToText(buffer.toString('utf8'));
  if (kind === 'links') return { hrefs: parser.readHrefs(buffer.toString('utf8')) };
  if (kind === 'pdf') {
    // Its own copy: a Buffer under 4 KB is a slice of Node's shared pool, and
    // pdf.js 1.10 reads that pool from its start ("bad XRef entry").
    const data = await parser(new Uint8Array(buffer));
    return { text: data.text || '', pages: data.numpages, info: data.info };
  }
  if (kind === 'docx') {
    // An image becomes an empty <img>, its bytes never read: the default
    // inlines every image as base64, which the text has no use for.
    const result = await parser.convertToHtml(
      { buffer },
      { convertImage: parser.images.imgElement(() => Promise.resolve({ src: '' })) }
    );
    const { htmlToText } = require(readerPath);
    return { text: htmlToText(result.value || '').text, messages: result.messages };
  }
  if (kind === 'pptx') return readDeck(await parser.loadAsync(buffer));
  const workbook = parser.read(buffer, { type: 'buffer' });
  return {
    sheets: workbook.SheetNames.map((name) => ({
      name,
      rows: parser.utils.sheet_to_json(workbook.Sheets[name], { header: 1 }),
      csv: parser.utils.sheet_to_csv(workbook.Sheets[name]),
    })),
  };
}

// A .pptx: slides in the order presentation.xml lists them, each slide's title
// placeholder apart from its other paragraphs, and the notes slide its rels
// point to. Plain string scanning: the parts are machine-written XML, and an
// XML parser is one more thing to load in a process that may be killed.
const XML_ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
function decodeXml(text) {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|quot|apos|amp));/gi, (whole, hex, dec, name) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : XML_ENTITIES[name.toLowerCase()] || whole
  );
}
function resolvePart(dir, target) {
  if (target.startsWith('/')) return target.slice(1);
  const parts = dir ? dir.split('/') : [];
  for (const segment of target.split('/')) {
    if (segment === '..') parts.pop();
    else if (segment !== '.') parts.push(segment);
  }
  return parts.join('/');
}
async function readPart(zip, path) {
  const file = zip.file(path);
  return file ? file.async('string') : '';
}
async function relsOf(zip, path) {
  const slash = path.lastIndexOf('/');
  const dir = path.slice(0, slash);
  const xml = await readPart(zip, dir + '/_rels/' + path.slice(slash + 1) + '.rels');
  const rels = [];
  for (const [tag] of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]*)"/.exec(tag);
    const target = /\bTarget="([^"]*)"/.exec(tag);
    const type = /\bType="([^"]*)"/.exec(tag);
    if (id && target) rels.push({ id: id[1], path: resolvePart(dir, decodeXml(target[1])), type: type ? type[1] : '' });
  }
  return rels;
}
function paragraphsOf(xml) {
  return xml
    .split('</a:p>')
    .map((p) => decodeXml([...p.matchAll(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/g)].map((m) => m[1]).join('')).trim())
    .filter(Boolean);
}
const NOT_NOTES = /<p:ph\b[^>]*type="(?:sldNum|sldImg|hdr|ftr|dt)"/;
async function readDeck(zip) {
  const deckRels = await relsOf(zip, 'ppt/presentation.xml');
  const deck = await readPart(zip, 'ppt/presentation.xml');
  let order = [...deck.matchAll(/<p:sldId\b[^>]*\br:id="([^"]*)"/g)]
    .map((m) => deckRels.find((rel) => rel.id === m[1]))
    .filter((rel) => rel && zip.file(rel.path))
    .map((rel) => rel.path);
  if (order.length === 0) {
    order = Object.keys(zip.files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
      .sort((a, b) => Number(a.match(/(\d+)\.xml$/)[1]) - Number(b.match(/(\d+)\.xml$/)[1]));
  }
  const slides = [];
  for (const path of order) {
    const xml = await readPart(zip, path);
    let title = null;
    const text = [];
    for (const shape of xml.split(/<p:sp[\s>]/).slice(1)) {
      const paragraphs = paragraphsOf(shape);
      if (/<p:ph\b[^>]*type="(?:title|ctrTitle)"/.test(shape) && title === null) {
        title = paragraphs.join(' ') || null;
        continue;
      }
      text.push(...paragraphs);
    }
    const notesRel = (await relsOf(zip, path)).find((rel) => rel.type.endsWith('/notesSlide'));
    const notesXml = notesRel ? await readPart(zip, notesRel.path) : '';
    const notes = notesXml
      .split(/<p:sp[\s>]/)
      .slice(1)
      .filter((shape) => !NOT_NOTES.test(shape))
      .flatMap(paragraphsOf);
    slides.push({ title, text, notes });
  }
  return { slides };
}

const chunks = [];
process.stdin.on('data', (chunk) => chunks.push(chunk));
process.stdin.on('end', () => {
  extract(Buffer.concat(chunks)).then(
    (result) => process.stdout.write(JSON.stringify({ result })),
    (error) => process.stdout.write(JSON.stringify({ error: String((error && error.message) || error) }))
  );
});
`;

/** Runs one file and settles its caller's promise. Never rejects. */
type Turn = () => Promise<void>;

/** Files waiting, by workspace, in the order each workspace first queued. */
const waiting = new Map<string, Turn[]>();
/** Files each workspace has waiting or running. */
const held = new Map<string, number>();
/**
 * When each workspace still holding files was last served, as a turn number.
 * The one served longest ago goes next, and one not yet served goes first, so
 * a file waits behind at most one file from each other busy workspace, never
 * behind another workspace's whole backlog.
 */
const servedAt = new Map<string, number>();
let turnsServed = 0;
let waitingCount = 0;
let running = false;

export function extractInChild<K extends IsolatedExtractionKind>(
  kind: K,
  buffer: Buffer,
  workspaceId: string
): Promise<IsolatedExtractionByKind[K]> {
  const mine = held.get(workspaceId) ?? 0;
  if (mine >= MAX_FILES_PER_WORKSPACE) {
    return refuse(
      kind,
      workspaceId,
      `This workspace already has ${MAX_FILES_PER_WORKSPACE} files being read. Try again when they finish.`
    );
  }
  if (waitingCount >= MAX_FILES_WAITING) {
    return refuse(
      kind,
      workspaceId,
      'Too many files are being read right now. Try again in a minute.'
    );
  }

  held.set(workspaceId, mine + 1);
  waitingCount += 1;
  return new Promise((resolve, reject) => {
    const turn: Turn = () => runChild(kind, buffer).then(resolve, reject);
    const line = waiting.get(workspaceId);
    if (line) line.push(turn);
    else waiting.set(workspaceId, [turn]);
    startNext();
  });
}

function refuse(
  kind: IsolatedExtractionKind,
  workspaceId: string,
  message: string
): Promise<never> {
  logger.warn('Refused a file: the extraction line is full', {
    kind,
    workspaceId,
    held: held.get(workspaceId) ?? 0,
    waiting: waitingCount,
  });
  return Promise.reject(new ExtractionBusyError(message));
}

/** Give the child slot, if it is free, to the workspace served longest ago. */
function startNext(): void {
  if (running) return;
  let workspaceId: string | null = null;
  let oldest = Infinity;
  for (const id of waiting.keys()) {
    const at = servedAt.get(id) ?? 0;
    if (at < oldest) {
      oldest = at;
      workspaceId = id;
    }
  }
  if (workspaceId === null) return;
  const served = workspaceId;

  // No line in the map is ever empty.
  const [turn, ...rest] = waiting.get(served) ?? [];
  if (rest.length > 0) waiting.set(served, rest);
  else waiting.delete(served);
  waitingCount -= 1;
  turnsServed += 1;
  servedAt.set(served, turnsServed);
  running = true;

  void turn().finally(() => {
    running = false;
    const left = (held.get(served) ?? 1) - 1;
    if (left > 0) {
      held.set(served, left);
    } else {
      held.delete(served);
      servedAt.delete(served);
    }
    startNext();
  });
}

function runChild<K extends IsolatedExtractionKind>(
  kind: K,
  buffer: Buffer
): Promise<IsolatedExtractionByKind[K]> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        `--max-old-space-size=${HEAP_LIMIT_MB}`,
        ...loaderFlags(kind),
        '-e',
        CHILD_SOURCE,
        kind,
        MODULES[kind],
        String(RSS_LIMIT_BYTES),
        PAGE_READER,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv() }
    );

    const out: Buffer[] = [];
    let outBytes = 0;
    let stderr = '';
    let refusal: string | null = null;

    const timer = setTimeout(() => {
      refusal = `timed out after ${TIMEOUT_MS} ms`;
      child.kill('SIGKILL');
    }, TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_OUTPUT_BYTES) {
        refusal = `output passed ${MAX_OUTPUT_BYTES} bytes`;
        child.kill('SIGKILL');
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    // A child that dies mid-write closes the pipe; that is reported by `close`.
    child.stdin.on('error', () => undefined);
    child.stdin.end(buffer);

    child.on('error', (error) => {
      clearTimeout(timer);
      reject(
        new IsolatedExtractionError(
          `Could not start the parser: ${error.message}`
        )
      );
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code !== 0 || refusal !== null) {
        logger.warn('Refused a file the extraction child could not finish', {
          kind,
          bytes: buffer.length,
          code,
          signal,
          reason:
            refusal ?? (signal === 'SIGKILL' ? 'memory limit' : 'crashed'),
          stderr: stderr.slice(0, 500),
        });
        reject(new IsolatedExtractionError(TOO_BIG));
        return;
      }

      let message: { result?: IsolatedExtractionByKind[K]; error?: string };
      try {
        message = JSON.parse(
          Buffer.concat(out).toString('utf8')
        ) as typeof message;
      } catch {
        reject(new IsolatedExtractionError('The parser returned no result'));
        return;
      }
      if (message.result === undefined) {
        reject(
          new IsolatedExtractionError(message.error ?? 'The parser failed')
        );
        return;
      }
      resolve(message.result);
    });
  });
}
