// Images in the box under a thread: kept in a scratch folder, checked, passed to each
// agent the way it takes them, and removed when the run ends. Every agent is a fake on
// a scratch PATH that prints back what it was given; no real agent ever runs.

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CHANNELS, mainCapabilities, type ThreadRunEvent, type ThreadSendRequest } from '../bridge.js';
import { checkAttachRequest, KeptImages, MAX_IMAGE_BYTES, sniffImageType, ThreadAttachments } from '../thread-attachments.js';
import { IMAGES_ONLY } from '../../../cli/src/commands/thread.js';
import { checkSendRequest, imagesOnlyText, STOPPED, ThreadRuns } from '../thread-runs.js';
import { fakeClaude } from './_fake-claude.js';

/** Every fake prints its argv, folder and stdin as one text line, the way its agent writes text. */
const ECHO = {
  claude: `say({ type: 'assistant', message: { content: [{ type: 'text', text: seen() }] } }); say({ type: 'result', is_error: false });`,
  codex: `say({ type: 'item.completed', item: { id: 'i', type: 'agent_message', text: seen() } }); say({ type: 'turn.completed' });`,
  'cursor-agent': `say({ type: 'assistant', message: { content: [{ type: 'text', text: seen() }] } }); say({ type: 'result', subtype: 'success', is_error: false });`,
  copilot: `say({ type: 'assistant.message', data: { content: seen() } }); say({ type: 'result', exitCode: 0 });`,
  gemini: `say({ type: 'message', role: 'assistant', content: seen() }); say({ type: 'result', status: 'success' });`,
  opencode: `say({ type: 'text', sessionID: 'ses_1', part: { type: 'text', text: seen() } });`,
} as const;

const PRELUDE = `
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
let stdin = '';
const seen = () => JSON.stringify({ argv: process.argv.slice(2), stdin });
const go = () => {
`;
const HANG = `
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 150));
setInterval(() => undefined, 1000);
`;

/** The smallest PNG header: enough for the type check. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

let root = '';
let bin = '';
let cwd = '';
let imagesRoot = '';

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harbor-thread-images-')));
  bin = join(root, 'bin');
  cwd = join(root, 'shop');
  imagesRoot = join(root, 'images');
  mkdirSync(bin);
  mkdirSync(cwd);
  mkdirSync(imagesRoot);
  for (const [name, body] of Object.entries(ECHO)) {
    const script = join(bin, name);
    // Claude Code reads its message as a stream-json line on stdin, and more may follow.
    const claude = fakeClaude(`
const say = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const seen = () => JSON.stringify({ argv: process.argv.slice(2), stdin });
if (text.includes('hang')) { ${HANG} } else { ${body} }
`);
    // A message of "hang" keeps running until it is stopped, and takes a moment to exit.
    const source = name === 'claude' ? claude : `${PRELUDE}if (process.argv.join(' ').includes('hang')) { ${HANG} } else { ${body} }\n};
if (process.stdin.isTTY === undefined && !process.stdin.readableEnded) {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { stdin += chunk; });
  process.stdin.on('end', go);
  process.stdin.on('error', go);
} else go();
`;
    writeFileSync(script, `#!${process.execPath}\n${source}`);
    chmodSync(script, 0o755);
  }
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = (): NodeJS.ProcessEnv => ({ PATH: bin });

const request = (vendor: string, text: string, images: string[], more: Partial<ThreadSendRequest> = {}): ThreadSendRequest => ({
  id: 'chat-1',
  vendor,
  cwd,
  text,
  mode: 'ask',
  newChat: false,
  model: null,
  images,
  ...more,
});

function runToEnd(runs: ThreadRuns, send: ThreadSendRequest): Promise<ThreadRunEvent[]> {
  return new Promise((resolve, reject) => {
    const events: ThreadRunEvent[] = [];
    const reply = runs.send(send, (event) => {
      events.push(event);
      if (event.kind === 'done') resolve(events);
    });
    if (!reply.ok) reject(new Error(reply.error));
  });
}

function seenBy(events: ThreadRunEvent[]): { argv: string[]; stdin: string } {
  const text = events.find((event) => event.kind === 'text');
  if (text?.kind !== 'text') throw new Error(`no text in ${JSON.stringify(events)}`);
  return JSON.parse(text.text) as { argv: string[]; stdin: string };
}

const kept = (attachments: ThreadAttachments, ...images: Uint8Array[]): string[] => {
  const reply = attachments.attach(images.map((data) => ({ type: 'image/png', data })));
  if (!reply.ok) throw new Error(reply.error);
  return reply.paths;
};

/** Until the run's 'close' has removed its images: the done event can come first. */
async function gone(path: string): Promise<boolean> {
  for (let tries = 0; tries < 50 && existsSync(path); tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  return !existsSync(path);
}

describe('the images a message carries', () => {
  it('knows a PNG, JPEG, GIF and WebP by their first bytes, and nothing else', () => {
    expect(sniffImageType(PNG)).toBe('image/png');
    expect(sniffImageType(JPEG)).toBe('image/jpeg');
    expect(sniffImageType(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe('image/gif');
    expect(sniffImageType(WEBP)).toBe('image/webp');
    expect(sniffImageType(new TextEncoder().encode('<svg onload=alert(1)>'))).toBeNull();
  });

  it('turns away too many, too big, empty and wrong-typed images, whatever type the page claims', () => {
    expect(checkAttachRequest([])).toMatchObject({ error: expect.stringContaining('no image') });
    expect(checkAttachRequest(Array.from({ length: 6 }, () => ({ type: 'image/png', data: PNG })))).toMatchObject({
      error: 'A message can carry 5 images at most.',
    });
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(PNG);
    expect(checkAttachRequest([{ type: 'image/png', data: big }])).toMatchObject({ error: expect.stringContaining('over 10 MB') });
    expect(checkAttachRequest([{ type: 'image/png', data: new TextEncoder().encode('#!/bin/sh') }])).toMatchObject({
      error: 'Harbor attaches PNG, JPEG, GIF and WebP images only.',
    });
    expect(checkAttachRequest([{ type: 'image/png' }])).toMatchObject({ error: expect.stringContaining('without its bytes') });
    // The bytes decide the type, not what the page said.
    expect(checkAttachRequest([{ type: 'image/png', data: JPEG.buffer }])).toEqual([{ type: 'image/jpeg', data: JPEG }]);
  });

  it('writes each message to its own random folder with random names, by the real type', () => {
    const attachments = new ThreadAttachments(imagesRoot);
    const reply = attachments.attach([
      { type: 'image/png', data: PNG },
      { type: 'image/gif', data: JPEG },
    ]);
    if (!reply.ok) throw new Error(reply.error);
    const [png, jpg] = reply.paths;
    expect(png).toMatch(new RegExp(`^${imagesRoot}/[0-9a-f-]{36}/[0-9a-f-]{36}\\.png$`));
    expect(jpg).toMatch(/\.jpg$/);
    expect(dirname(png ?? '')).toBe(dirname(jpg ?? ''));
    const again = kept(attachments, PNG);
    expect(dirname(again[0] ?? '')).not.toBe(dirname(png ?? ''));
  });

  it('owns only the files it wrote, one folder down in its root', () => {
    const attachments = new ThreadAttachments(imagesRoot);
    const [path] = kept(attachments, PNG);
    expect(attachments.owns(path)).toBe(true);
    expect(attachments.owns(`${dirname(path ?? '')}/../${(path ?? '').split('/').slice(-2).join('/')}`)).toBe(true);
    const outside = join(cwd, 'secret.png');
    writeFileSync(outside, PNG);
    expect(attachments.owns(outside)).toBe(false);
    expect(attachments.owns(join(imagesRoot, '..', 'shop', 'secret.png'))).toBe(false);
    expect(attachments.owns('relative/x.png')).toBe(false);
    expect(attachments.owns(42)).toBe(false);
  });

  it('sweeps folders older than a day, and keeps fresh ones', () => {
    const attachments = new ThreadAttachments(imagesRoot);
    const [old] = kept(attachments, PNG);
    const [fresh] = kept(attachments, PNG);
    const dayAgo = (Date.now() - 25 * 60 * 60_000) / 1000;
    utimesSync(dirname(old ?? ''), dayAgo, dayAgo);
    attachments.sweep();
    expect(existsSync(old ?? '')).toBe(false);
    expect(existsSync(fresh ?? '')).toBe(true);
  });

  it('a send takes only images Harbor kept', () => {
    const attachments = new ThreadAttachments(imagesRoot);
    const [path] = kept(attachments, PNG);
    expect(checkSendRequest(request('codex', 'look', [path ?? '']), attachments)).toMatchObject({ images: [path] });
    const outside = join(cwd, 'secret.png');
    writeFileSync(outside, PNG);
    expect(checkSendRequest(request('codex', 'look', [outside]), attachments)).toMatchObject({
      error: expect.stringContaining('not one Harbor kept'),
    });
    // With no image folder at all, no image is taken.
    expect(checkSendRequest(request('codex', 'look', [path ?? '']))).toMatchObject({ error: expect.stringContaining('not one Harbor kept') });
    expect(checkSendRequest(request('codex', 'look', 'x' as unknown as string[]), attachments)).toMatchObject({
      error: expect.stringContaining('not a list'),
    });
    // An older page sends no images at all.
    const { images: _none, ...older } = request('codex', 'look', []);
    expect(checkSendRequest(older, attachments)).toMatchObject({ images: [] });
  });

  it('images with no words carry a short line of their own', () => {
    const attachments = new ThreadAttachments(imagesRoot);
    const paths = kept(attachments, PNG, PNG);
    expect(checkSendRequest(request('codex', '  ', paths), attachments)).toMatchObject({ text: 'Look at the 2 attached images.' });
    expect(checkSendRequest(request('codex', '  ', []), attachments)).toEqual({ error: 'Write a message first.' });
  });

  it('carry words the chat reader knows are not yours, so the chat shows the images alone', () => {
    // Changed here and not in the reader (cli thread.ts), the words showed as yours again.
    for (const count of [1, 2, 7]) expect(IMAGES_ONLY.test(imagesOnlyText(count))).toBe(true);
  });
});

describe('each agent gets the images its own way', () => {
  const runs = (): { runs: ThreadRuns; attachments: ThreadAttachments } => {
    const attachments = new ThreadAttachments(imagesRoot);
    return { runs: new ThreadRuns({ env: env(), attachments }), attachments };
  };

  it('Claude Code reads them as image blocks of one stream-json message on stdin', async () => {
    const { runs: r, attachments } = runs();
    const [path] = kept(attachments, PNG);
    const seen = seenBy(await runToEnd(r, request('claude', '-p what is this', [path ?? ''])));
    expect(seen.argv).toEqual(['-p', '--resume', 'chat-1', '--permission-mode', 'default', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--chrome', '--input-format', 'stream-json']);
    const line = JSON.parse(seen.stdin) as { type: string; session_id: string; message: { role: string; content: unknown[] } };
    // Only the run's own first line: stdin stays open for "Send now" until the turn ends.
    expect(line).toMatchObject({ type: 'user', session_id: 'chat-1', message: { role: 'user' } });
    expect(line.message.content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from(PNG).toString('base64') } },
      { type: 'text', text: '-p what is this' },
    ]);
    expect(await gone(path ?? '')).toBe(true);
  });

  it('Claude Code without images reads its words as one stream-json line too, never in the arguments', async () => {
    const { runs: r } = runs();
    const seen = seenBy(await runToEnd(r, request('claude', 'plain', [])));
    expect(seen.argv.slice(-2)).toEqual(['--input-format', 'stream-json']);
    expect(seen.argv).not.toContain('plain');
    expect(JSON.parse(seen.stdin)).toMatchObject({ type: 'user', message: { role: 'user', content: 'plain' }, session_id: 'chat-1' });
  });

  it('Codex takes --image=<file> before the session id, new chat or resumed', async () => {
    const { runs: r, attachments } = runs();
    const paths = kept(attachments, PNG, PNG);
    const resumed = seenBy(await runToEnd(r, request('codex', 'look', paths)));
    expect(resumed.argv).toEqual(['exec', 'resume', '--json', '-c', 'sandbox_mode="read-only"', ...paths.map((p) => `--image=${p}`), 'chat-1', '--', 'look']);
    const more = kept(attachments, PNG);
    const fresh = seenBy(await runToEnd(r, request('codex', 'look', more, { id: '3f2b8c1e-9a4d-4e7f-8b6a-1c2d3e4f5a6b', newChat: true })));
    expect(fresh.argv).toEqual(['exec', '--json', '-C', cwd, '-c', 'sandbox_mode="read-only"', `--image=${more[0]}`, '--', 'look']);
  });

  it('GitHub Copilot takes --attachment=<file>', async () => {
    const { runs: r, attachments } = runs();
    const [path] = kept(attachments, PNG);
    const seen = seenBy(await runToEnd(r, request('copilot', 'look', [path ?? ''])));
    expect(seen.argv).toContain(`--attachment=${path}`);
    expect(seen.argv.at(-1)).toBe('--prompt=look');
  });

  it('Gemini CLI gets the paths in the message and the folder in its workspace', async () => {
    const { runs: r, attachments } = runs();
    const [path] = kept(attachments, PNG);
    const seen = seenBy(await runToEnd(r, request('gemini', 'look', [path ?? ''])));
    expect(seen.argv).toContain(`--include-directories=${dirname(path ?? '')}`);
    expect(seen.argv.at(-1)).toBe(`--prompt=look\n\nImage attached at ${path}`);
  });

  it('Cursor and OpenCode get the paths in the message', async () => {
    const { runs: r, attachments } = runs();
    const [one] = kept(attachments, PNG);
    const cursor = seenBy(await runToEnd(r, request('cursor', 'look', [one ?? ''])));
    expect(cursor.argv.at(-1)).toBe(`look\n\nImage attached at ${one}`);
    const [two] = kept(attachments, PNG);
    const opencode = seenBy(await runToEnd(r, request('opencode', 'look', [two ?? ''], { id: 'ses_1' })));
    expect(opencode.stdin).toBe(`look\n\nImage attached at ${two}`);
  });
});

describe('Send now', () => {
  it('a send right after Stop waits for the stopped agent to exit, then runs', async () => {
    const r = new ThreadRuns({ env: env() });
    const stopped = new Promise<ThreadRunEvent>((resolve) => {
      const reply = r.send(request('claude', 'hang', []), (event) => {
        if (event.kind === 'done') resolve(event);
      });
      expect(reply.ok).toBe(true);
    });
    expect(r.stop('chat-1')).toEqual({ ok: true });
    expect(await stopped).toMatchObject({ ok: false, error: STOPPED });
    // Without waiting the agent is still exiting.
    expect(r.send(request('claude', 'too soon', []), () => undefined)).toMatchObject({ ok: false });
    await r.waitForExit('chat-1');
    const events = await runToEnd(r, request('claude', 'next', []));
    expect(JSON.parse(seenBy(events).stdin)).toMatchObject({ message: { content: 'next' } });
  });

  it('does not wait on a run that is still answering, or on none', async () => {
    const r = new ThreadRuns({ env: env() });
    await r.waitForExit('nothing-here');
    await r.waitForExit(undefined);
    r.send(request('claude', 'hang', []), () => undefined);
    const started = Date.now();
    await r.waitForExit('chat-1');
    expect(Date.now() - started).toBeLessThan(100);
    r.stopAll();
  });
});

describe('the attach channel', () => {
  it('is a channel main answers', () => {
    expect(CHANNELS.threadAttach).toBe('harbor:thread-attach');
    expect(mainCapabilities()).toContain('threadAttach');
  });

  it('leaves nothing behind once every run is over', async () => {
    const own = join(root, 'images-2');
    mkdirSync(own);
    const attachments = new ThreadAttachments(own);
    const r = new ThreadRuns({ env: env(), attachments });
    const [path] = kept(attachments, PNG);
    await runToEnd(r, request('codex', 'look', [path ?? '']));
    expect(await gone(path ?? '')).toBe(true);
    expect(readdirSync(own)).toEqual([]);
  });
});

describe('an agent that keeps no copy of an image', () => {
  const setup = (name: string): { runs: ThreadRuns; attachments: ThreadAttachments; keptRoot: string } => {
    const own = join(root, `${name}-temp`);
    const keptRoot = join(root, `${name}-kept`);
    mkdirSync(own);
    const attachments = new ThreadAttachments(own);
    return { runs: new ThreadRuns({ env: env(), attachments, keptImages: new KeptImages(keptRoot) }), attachments, keptRoot };
  };
  const keptPath = (keptRoot: string): string => join(keptRoot, `${createHash('sha256').update(PNG).digest('hex')}.png`);

  it('Cursor is handed the copy Harbor keeps, which outlives the run', async () => {
    const { runs: r, attachments, keptRoot } = setup('cursor');
    const [temp] = kept(attachments, PNG);
    const seen = seenBy(await runToEnd(r, request('cursor', 'look', [temp ?? ''])));
    expect(seen.argv.at(-1)).toBe(`look\n\nImage attached at ${keptPath(keptRoot)}`);
    expect(await gone(temp ?? '')).toBe(true);
    expect(readFileSync(keptPath(keptRoot))).toEqual(Buffer.from(PNG));
  });

  it('OpenCode gets the kept copy in the message and as --file, so it lands in its own database', async () => {
    const { runs: r, attachments, keptRoot } = setup('opencode');
    const [temp] = kept(attachments, PNG);
    const seen = seenBy(await runToEnd(r, request('opencode', 'look', [temp ?? ''], { id: 'ses_1' })));
    expect(seen.stdin).toBe(`look\n\nImage attached at ${keptPath(keptRoot)}`);
    expect(seen.argv.at(-1)).toBe(`--file=${keptPath(keptRoot)}`);
    expect(await gone(temp ?? '')).toBe(true);
    expect(existsSync(keptPath(keptRoot))).toBe(true);
  });

  it('Codex, which keeps its own, is handed the message\'s file as before', async () => {
    const { runs: r, attachments, keptRoot } = setup('codex');
    const [temp] = kept(attachments, PNG);
    const seen = seenBy(await runToEnd(r, request('codex', 'look', [temp ?? ''])));
    expect(seen.argv).toContain(`--image=${temp}`);
    expect(existsSync(keptRoot)).toBe(false);
  });
});

describe('the kept copies', () => {
  const png = (fill: number, size: number): Uint8Array => {
    const bytes = new Uint8Array(size).fill(fill);
    bytes.set(PNG.subarray(0, 8));
    return bytes;
  };
  const source = (name: string, data: Uint8Array): string => {
    const path = join(root, name);
    writeFileSync(path, data);
    return path;
  };

  it('keeps one copy per image, named by its hash, and marks it fresh on each use', () => {
    const store = new KeptImages(join(root, 'kept-once'));
    const first = store.keep(source('a.png', PNG));
    const again = store.keep(source('b.png', PNG));
    expect(again).toBe(first);
    expect(readdirSync(store.root)).toEqual([`${createHash('sha256').update(PNG).digest('hex')}.png`]);
  });

  it('removes the stalest copies once they pass the cap, never the one just kept', () => {
    const store = new KeptImages(join(root, 'kept-cap'), { maxBytes: 250 });
    const a = store.keep(source('c1.png', png(1, 100)));
    const b = store.keep(source('c2.png', png(2, 100)));
    utimesSync(a, new Date(1_000), new Date(1_000));
    utimesSync(b, new Date(2_000), new Date(2_000));
    const c = store.keep(source('c3.png', png(3, 100)));
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(true);
    expect(existsSync(c)).toBe(true);
    // One bigger than the whole cap is still kept for its run.
    const big = store.keep(source('c4.png', png(4, 300)));
    expect(existsSync(big)).toBe(true);
    expect(readdirSync(store.root)).toEqual([big.split('/').at(-1)]);
  });

  it('answers the path as given when it is not an image it can keep', () => {
    const store = new KeptImages(join(root, 'kept-not'));
    const fake = source('fake.png', new Uint8Array([1, 2, 3]));
    expect(store.keep(fake)).toBe(fake);
    expect(store.keep(join(root, 'missing.png'))).toBe(join(root, 'missing.png'));
    expect(store.keep(source('notes.txt', PNG))).toBe(join(root, 'notes.txt'));
  });
});
