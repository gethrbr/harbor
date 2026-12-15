/**
 * The images a person put in their messages, in `harbor thread`. The list says what each
 * image is, never its bytes; `--image <ref>` prints one image's bytes, and only an image
 * one of the person's messages in that thread holds. Every test runs in scratch folders
 * (HARBOR_HOME, CLAUDE_CONFIG_DIR and CODEX_HOME each point at its own), never the
 * person's own.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chatFromCodexLines, chatFromLines, renderThread, runThread, runThreadImage } from '../commands/thread.js';
import { THREAD_IMAGE_MAX_BYTES, imageSize, readImage } from '../commands/thread-images.js';
import { main } from '../index.js';

let home: string;
let claude: string;
let codex: string;
let files: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'harbor-thimg-'));
  claude = mkdtempSync(join(tmpdir(), 'harbor-thimg-claude-'));
  codex = mkdtempSync(join(tmpdir(), 'harbor-thimg-codex-'));
  files = mkdtempSync(join(tmpdir(), 'harbor-thimg-files-'));
  vi.stubEnv('HARBOR_HOME', home);
  vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
  vi.stubEnv('CODEX_HOME', codex);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of [home, claude, codex, files]) rmSync(dir, { recursive: true, force: true });
});

const T = (minute: number): string => `2026-12-10T09:${String(minute).padStart(2, '0')}:00.000Z`;

/** The head of a PNG: its signature and IHDR, enough for the type and size. */
function png(width: number, height: number, extra = 16): Buffer {
  const head = Buffer.alloc(24 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(head, 0);
  head.write('IHDR', 12, 'ascii');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
}

/** A JPEG head: SOI, an APP0 segment, then a baseline frame header. */
function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

const SHOT = png(640, 480);
const user = (content: unknown, minute: number, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ type: 'user', sessionId: 's1', timestamp: T(minute), message: { role: 'user', content }, ...extra });
const assistant = (said: string, minute: number): string =>
  JSON.stringify({ type: 'assistant', sessionId: 's1', timestamp: T(minute), message: { role: 'assistant', model: 'claude-opus', content: [{ type: 'text', text: said }] } });
const imageBlock = (data: Buffer, mediaType = 'image/png'): Record<string, unknown> => ({
  type: 'image',
  source: { type: 'base64', media_type: mediaType, data: data.toString('base64') },
});

function writeTranscript(id: string, rows: readonly string[]): void {
  const dir = join(claude, 'projects', '-work-shop');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), `${rows.join('\n')}\n`);
}

const cxUser = (parts: readonly unknown[], minute: number): string =>
  JSON.stringify({
    timestamp: T(minute),
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: parts.map((p) => (typeof p === 'string' ? { type: 'input_text', text: p } : p)) },
  });

function writeRollout(id: string, rows: readonly string[]): void {
  const dir = join(codex, 'sessions', '2026', '12', '10');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `rollout-2026-12-10T11-00-00-${id}.jsonl`), `${rows.join('\n')}\n`);
}

const REF = /^[0-9a-f]{32}$/;

describe('images in a Claude Code transcript', () => {
  const rows = [
    user([imageBlock(SHOT), { type: 'text', text: '[Image #1] why is this red' }], 0),
    assistant('The badge uses the error colour.', 1),
    // A message of an image alone is still the person's.
    user([imageBlock(jpeg(300, 200), 'image/jpeg')], 2),
    // A tool's screenshot goes back to the agent on a user line: never the person's.
    user([{ type: 'tool_result', tool_use_id: 't1', content: [imageBlock(SHOT)] }, imageBlock(SHOT)], 3),
    user([imageBlock(SHOT)], 4, { isMeta: true }),
  ];

  it('lists each image by what it is, never its bytes', async () => {
    const { messages } = await chatFromLines(rows);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toEqual({
      role: 'user',
      text: '[Image #1] why is this red',
      at: T(0),
      images: [{ ref: expect.stringMatching(REF), mediaType: 'image/png', bytes: SHOT.length, width: 640, height: 480 }],
    });
    expect(messages[1]).toEqual({ role: 'agent', text: 'The badge uses the error colour.', at: T(1) });
    expect(messages[2]).toMatchObject({ role: 'user', text: '', images: [{ mediaType: 'image/jpeg', width: 300, height: 200 }] });
    expect(JSON.stringify(messages)).not.toContain(SHOT.toString('base64'));
  });

  it('lists and prints an image in a message sent while the agent worked', async () => {
    const folded = JSON.stringify({
      type: 'attachment',
      timestamp: T(5),
      attachment: { type: 'queued_command', prompt: [imageBlock(SHOT), { type: 'text', text: 'this one' }] },
    });
    writeTranscript('s1', [...rows, folded]);
    const { thread } = await runThread('s1');
    const last = thread.messages.at(-1);
    expect(last).toMatchObject({ role: 'user', text: 'this one', steered: true, images: [{ mediaType: 'image/png', width: 640 }] });
    expect((await runThreadImage('s1', last?.images?.[0]?.ref ?? '')).image.data).toBe(SHOT.toString('base64'));
  });

  it('prints one image\'s bytes by its ref, and nothing for a ref not in the thread', async () => {
    writeTranscript('s1', rows);
    const { thread } = await runThread('s1');
    const ref = thread.messages[0]?.images?.[0]?.ref ?? '';
    const { image } = await runThreadImage('s1', ref);
    expect(image).toEqual({ ref, mediaType: 'image/png', bytes: SHOT.length, data: SHOT.toString('base64') });
    await expect(runThreadImage('s1', 'f'.repeat(32))).rejects.toThrow(`No image ${'f'.repeat(32)} in thread s1.`);
    await expect(runThreadImage('s1', '../../etc/passwd')).rejects.toThrow('That is not an image ref');
    await expect(runThreadImage('../s1', ref)).rejects.toThrow('That is not a thread id');
  });

  it('never answers the ref of an image on a tool result or a note', async () => {
    writeTranscript('s1', [user([{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }, imageBlock(png(9, 9))], 0), user([imageBlock(SHOT)], 1)]);
    const { thread } = await runThread('s1');
    const ref = thread.messages[0]?.images?.[0]?.ref ?? '';
    expect(thread.messages).toHaveLength(1);
    // The tool result's image hashes differently, and is not looked at.
    const toolRef = (await chatFromLines([user([imageBlock(png(9, 9))], 0)])).messages[0]?.images?.[0]?.ref ?? '';
    await expect(runThreadImage('s1', toolRef)).rejects.toThrow('No image');
    expect((await runThreadImage('s1', ref)).image.bytes).toBe(SHOT.length);
  });

  it('refuses an image that is not one of the four types, or over 10 MB', async () => {
    const notImage = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const big = Buffer.concat([png(1, 1), Buffer.alloc(THREAD_IMAGE_MAX_BYTES)]);
    writeTranscript('s1', [user([imageBlock(notImage, 'image/svg+xml'), imageBlock(big)], 0)]);
    const { thread } = await runThread('s1');
    const [svg, huge] = thread.messages[0]?.images ?? [];
    expect(svg).toMatchObject({ mediaType: 'image/svg+xml', bytes: notImage.length });
    expect(huge).toMatchObject({ mediaType: 'image/png', bytes: big.length });
    await expect(runThreadImage('s1', svg?.ref ?? '')).rejects.toThrow('not a PNG, JPEG, GIF or WebP');
    await expect(runThreadImage('s1', huge?.ref ?? '')).rejects.toThrow('over 10 MB');
  });

  it("shows a message Harbor's app sent with images and no words as the images alone", async () => {
    // The app gives the agent words beside an image you sent alone (desktop `imagesOnlyText`).
    // Shown, they read as yours, and the page, which sent none, drew the message twice.
    const { messages } = await chatFromLines([
      user([imageBlock(SHOT), { type: 'text', text: 'Look at the attached image.' }], 0),
      // Claude Code's note of where the image is: not the person's either.
      user([{ type: 'text', text: '[Image: source: /tmp/images/1.png]' }], 0, { isMeta: true }),
      assistant('I see the limits panel.', 1),
      user([imageBlock(SHOT), imageBlock(SHOT), { type: 'text', text: 'Look at the 2 attached images.' }], 2),
      // The same words typed by you, with no image, stay yours.
      user('Look at the attached image.', 3),
    ]);
    expect(messages.map((message) => [message.role, message.text, message.images?.length ?? 0])).toEqual([
      ['user', '', 1],
      ['agent', 'I see the limits panel.', 0],
      ['user', '', 2],
      ['user', 'Look at the attached image.', 0],
    ]);
  });

  it('says how many images a message carried in the terminal', async () => {
    writeTranscript('s1', rows);
    expect(renderThread(await runThread('s1')).split('\n')).toContain('You    (1 image) [Image #1] why is this red');
  });
});

describe('images in a Codex rollout', () => {
  it('lists a pasted data URL and a local image file, and reads each by its ref', async () => {
    const shot = join(files, 'shot.png');
    writeFileSync(shot, SHOT);
    const id = 'cx-1';
    writeRollout(id, [
      cxUser(['<image name=[Image #1]>', { type: 'input_image', image_url: `data:image/png;base64,${png(10, 20).toString('base64')}` }, '</image>', 'what is wrong?'], 0),
      cxUser([{ type: 'input_image', image_url: shot }, 'and this one'], 1),
      cxUser([{ type: 'input_image', image_url: pathToFileURL(shot).href }], 2),
    ]);
    const { thread } = await runThread(id);
    expect(thread.messages.map((m) => m.text)).toEqual(['what is wrong?', 'and this one', '']);
    expect(thread.messages[0]?.images).toEqual([{ ref: expect.stringMatching(REF), mediaType: 'image/png', bytes: png(10, 20).length, width: 10, height: 20 }]);
    expect(thread.messages[1]?.images).toEqual([{ ref: expect.stringMatching(REF), mediaType: 'image/png', bytes: SHOT.length, width: 640, height: 480 }]);
    expect((await runThreadImage(id, thread.messages[0]?.images?.[0]?.ref ?? '')).image.data).toBe(png(10, 20).toString('base64'));
    expect((await runThreadImage(id, thread.messages[1]?.images?.[0]?.ref ?? '')).image.data).toBe(SHOT.toString('base64'));
    expect((await runThreadImage(id, thread.messages[2]?.images?.[0]?.ref ?? '')).image.data).toBe(SHOT.toString('base64'));
  });

  it('reads only image files that exist: a gone file, a fake one and a non-image path', async () => {
    const fake = join(files, 'notes.png');
    writeFileSync(fake, 'not an image at all');
    const gone = join(files, 'gone.png');
    const id = 'cx-2';
    writeRollout(id, [cxUser([{ type: 'input_image', image_url: gone }, { type: 'input_image', image_url: fake }, { type: 'input_image', image_url: '/etc/hosts' }, 'look'], 0)]);
    const images = (await runThread(id)).thread.messages[0]?.images ?? [];
    // A path that does not name an image is never listed, so it has no ref to ask for.
    expect(images).toHaveLength(2);
    expect(images[0]).toMatchObject({ mediaType: 'image/png', bytes: null });
    await expect(runThreadImage(id, images[0]?.ref ?? '')).rejects.toThrow('no longer on this computer');
    await expect(runThreadImage(id, images[1]?.ref ?? '')).rejects.toThrow('not a PNG, JPEG, GIF or WebP');
  });

  it('keeps a Codex message of an image alone', async () => {
    const { messages } = await chatFromCodexLines([cxUser([{ type: 'input_image', image_url: `data:image/gif;base64,${Buffer.from('GIF89a\x05\x00\x07\x00').toString('base64')}` }], 0)]);
    expect(messages).toEqual([{ role: 'user', text: '', at: T(0), images: [expect.objectContaining({ mediaType: 'image/gif', width: 5, height: 7 })] }]);
  });
});

describe('the command', () => {
  it('prints one image as JSON with --json, and as base64 without', async () => {
    writeTranscript('s1', [user([imageBlock(SHOT), { type: 'text', text: 'look' }], 0)]);
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    expect(await main(['thread', 's1', '--json'])).toBe(0);
    const listed = JSON.parse(out.join('')) as { thread: { messages: { images?: { ref: string }[] }[] } };
    const ref = listed.thread.messages[0]?.images?.[0]?.ref ?? '';
    out.length = 0;
    expect(await main(['thread', 's1', '--image', ref, '--json'])).toBe(0);
    expect(JSON.parse(out.join(''))).toEqual({ ok: true, image: { ref, mediaType: 'image/png', bytes: SHOT.length, data: SHOT.toString('base64') } });
    out.length = 0;
    expect(await main(['thread', 's1', '--image', ref])).toBe(0);
    expect(out.join('')).toBe(`${SHOT.toString('base64')}\n`);
  });
});

describe('sizes from the first bytes', () => {
  it('reads PNG, GIF, JPEG and WebP sizes, and nothing from bytes that are none', () => {
    expect(imageSize(png(3, 4))).toEqual({ width: 3, height: 4 });
    expect(imageSize(jpeg(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    const vp8x = Buffer.alloc(30);
    vp8x.write('RIFF', 0, 'ascii');
    vp8x.write('WEBPVP8X', 8, 'ascii');
    vp8x.writeUIntLE(99, 24, 3);
    vp8x.writeUIntLE(49, 27, 3);
    expect(imageSize(vp8x)).toEqual({ width: 100, height: 50 });
    expect(imageSize(Buffer.from('hello there, not an image'))).toBeNull();
  });

  it('never reads a file that is not one of the four types', async () => {
    const text = join(files, 'a.png');
    writeFileSync(text, 'plain words');
    await expect(readImage({ kind: 'path', path: text })).rejects.toThrow('not a PNG');
    await expect(readImage({ kind: 'path', path: files })).rejects.toThrow('no longer on this computer');
  });
});
