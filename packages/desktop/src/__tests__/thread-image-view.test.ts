// The images a person put in a thread's messages, shown in the chat: the app answers only
// a ref the CLI listed for that thread, never a path, and checks the bytes the CLI prints.
// The CLI is a fake `run`; nothing here reads a file.

import { describe, expect, it, vi } from 'vitest';

import { CHANNELS, mainCapabilities, type ThreadDetail } from '../bridge.js';
import { parseThread, type CliResult } from '../harbor-cli.js';
import { checkImageRequest, imageReply, readThreadImage, ThreadImageRefs } from '../thread-image-view.js';

const REF = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);

const listed = (threadId = 's1', ref = REF): ThreadDetail => ({
  id: threadId,
  vendor: 'claude',
  source: 'transcript',
  truncated: false,
  events: [],
  messages: [
    { role: 'user', text: 'why red', at: null, images: [{ ref, threadId, mediaType: 'image/png', bytes: PNG.length, width: 1, height: 1 }] },
  ],
});

const answer = (image: Record<string, unknown>): string => JSON.stringify({ ok: true, image: { ref: REF, mediaType: 'image/png', bytes: PNG.length, data: PNG.toString('base64'), ...image } });
const ran = (stdout: string, code = 0, stderr = ''): (() => Promise<CliResult>) => async () => ({ code, stdout, stderr });

describe('the thread\'s images in the CLI\'s answer', () => {
  it('keeps each image\'s documented fields, with the thread it is in', () => {
    const stdout = JSON.stringify({
      ok: true,
      thread: {
        id: 's1',
        vendor: 'claude',
        source: 'transcript',
        truncated: false,
        events: [],
        messages: [
          {
            role: 'user',
            text: '',
            at: null,
            images: [
              { ref: REF, mediaType: 'image/png', bytes: 15, width: 640, height: 480, data: 'never kept', path: '/secret.png' },
              { ref: 'not-a-ref', mediaType: 'image/png', bytes: 1, width: null, height: null },
              { ref: OTHER, mediaType: 'image/jpeg', bytes: null, width: null, height: null },
            ],
          },
          { role: 'agent', text: 'ok', at: null },
        ],
      },
    });
    expect(parseThread(stdout)?.messages).toEqual([
      {
        role: 'user',
        text: '',
        at: null,
        images: [
          { ref: REF, threadId: 's1', mediaType: 'image/png', bytes: 15, width: 640, height: 480 },
          { ref: OTHER, threadId: 's1', mediaType: 'image/jpeg', bytes: null, width: null, height: null },
        ],
      },
      { role: 'agent', text: 'ok', at: null },
    ]);
  });
});

describe('asking for one image', () => {
  it('has its own channel, which main answers', () => {
    expect(CHANNELS.threadImage).toBe('harbor:thread-image');
    expect(mainCapabilities()).toContain('threadImage');
  });

  it('takes only a thread id and a ref, never a path', () => {
    expect(checkImageRequest({ threadId: 's1', ref: REF })).toEqual({ threadId: 's1', ref: REF });
    expect(checkImageRequest({ threadId: '../s1', ref: REF })).toMatchObject({ error: expect.stringContaining('not a thread id') });
    expect(checkImageRequest({ threadId: 's1', ref: '/Users/me/secret.png' })).toMatchObject({ error: expect.stringContaining('not an image Harbor listed') });
    expect(checkImageRequest({ threadId: 's1', ref: REF.toUpperCase() })).toHaveProperty('error');
    expect(checkImageRequest(null)).toHaveProperty('error');
  });

  it('runs the CLI only for a ref that thread listed', async () => {
    const refs = new ThreadImageRefs();
    const run = vi.fn(ran(answer({})));
    expect(await readThreadImage(run, refs, { threadId: 's1', ref: REF })).toMatchObject({ ok: false, error: expect.stringContaining('Open the thread again') });
    refs.remember(listed());
    // Listed for s1, not for another thread.
    expect(await readThreadImage(run, refs, { threadId: 's2', ref: REF })).toMatchObject({ ok: false });
    expect(run).not.toHaveBeenCalled();
    expect(await readThreadImage(run, refs, { threadId: 's1', ref: REF })).toEqual({ ok: true, dataUrl: `data:image/png;base64,${PNG.toString('base64')}` });
    expect(run).toHaveBeenCalledWith(['thread', 's1', '--image', REF, '--json'], 30_000);
  });

  it('says the CLI\'s own reason when it cannot read the image', async () => {
    const refs = new ThreadImageRefs();
    refs.remember(listed());
    const run = ran('', 1, 'harbor: The image is over 10 MB, too big to show.\n');
    expect(await readThreadImage(run, refs, { threadId: 's1', ref: REF })).toEqual({ ok: false, error: 'The image is over 10 MB, too big to show.' });
    const throws = vi.fn(async (): Promise<CliResult> => {
      throw new Error('spawn failed');
    });
    expect(await readThreadImage(throws, refs, { threadId: 's1', ref: REF })).toMatchObject({ ok: false, error: expect.stringContaining('spawn failed') });
  });
});

describe('checking the bytes the CLI printed', () => {
  it('answers a data URL for an image of the type it says', () => {
    expect(imageReply(answer({}), REF)).toEqual({ ok: true, dataUrl: `data:image/png;base64,${PNG.toString('base64')}` });
  });

  it('refuses another type, bytes that are not the type said, another ref, and too many bytes', () => {
    expect(imageReply(answer({ mediaType: 'image/svg+xml' }), REF)).toMatchObject({ ok: false, error: expect.stringContaining('PNG, JPEG, GIF and WebP') });
    expect(imageReply(answer({ mediaType: 'image/jpeg' }), REF)).toMatchObject({ ok: false, error: expect.stringContaining('not the type it says') });
    expect(imageReply(answer({ data: Buffer.from('<svg/>').toString('base64') }), REF)).toMatchObject({ ok: false });
    expect(imageReply(answer({ ref: OTHER }), REF)).toMatchObject({ ok: false, error: expect.stringContaining('harbor update') });
    const big = Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]).toString('base64');
    expect(imageReply(answer({ data: big }), REF)).toMatchObject({ ok: false, error: expect.stringContaining('over 10 MB') });
    expect(imageReply('not json', REF)).toMatchObject({ ok: false });
  });
});
