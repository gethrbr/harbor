import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import zlib from 'zlib';

import sharp from 'sharp';

jest.mock('@/lib/utils/db', () => ({ prisma: {} }));
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const mockRecognize = jest.fn();
jest.mock('tesseract.js', () => ({
  recognize: (...args: unknown[]) => mockRecognize(...args),
}));

import { readImageHeader } from '@/lib/utils/image-header';
import {
  MAX_OCR_PIXELS,
  TextExtractionService,
} from '@/services/text-extraction.service';

const WS = 'cmpsg6fq00007p97zbaqway56';

function blank(width: number, height: number, background = '#ffffff') {
  return sharp({ create: { width, height, channels: 3, background } });
}

function withAlpha(width: number, height: number) {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 0.5 },
    },
  });
}

/** A PNG whose IHDR claims `side` x `side`. */
async function pngClaiming(side: number): Promise<Buffer> {
  const png = Buffer.from(await blank(16, 16).png().toBuffer());
  png.writeUInt32BE(side, 16);
  png.writeUInt32BE(side, 20);
  png.writeUInt32BE(zlib.crc32(png.subarray(12, 29)) >>> 0, 29);
  return png;
}

/** A JPEG whose frame header (SOF0, or SOF2 when progressive) claims `side`. */
async function jpegClaiming(
  side: number,
  progressive = false
): Promise<Buffer> {
  const jpeg = Buffer.from(
    await blank(16, 16).jpeg({ progressive }).toBuffer()
  );
  const sof = jpeg.indexOf(Buffer.from([0xff, progressive ? 0xc2 : 0xc0]));
  // The fixture is 16x16, so this is the frame header and not table data.
  expect([jpeg.readUInt16BE(sof + 5), jpeg.readUInt16BE(sof + 7)]).toEqual([
    16, 16,
  ]);
  jpeg.writeUInt16BE(side, sof + 5);
  jpeg.writeUInt16BE(side, sof + 7);
  return jpeg;
}

/**
 * A huge JPEG that opens with an EXIF segment carrying a small JPEG thumbnail.
 * A reader that looked inside the segment would see the thumbnail's 16x16.
 */
async function jpegBehindThumbnail(side: number): Promise<Buffer> {
  const image = await jpegClaiming(side);
  const thumbnail = await blank(16, 16).jpeg().toBuffer();
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), thumbnail]);
  const app1 = Buffer.alloc(4);
  app1.writeUInt16BE(0xffe1, 0);
  app1.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([
    image.subarray(0, 2),
    app1,
    payload,
    image.subarray(2),
  ]);
}

/** A lossy WebP whose VP8 frame header claims `side` x `side` (max 16383). */
async function webpClaiming(side: number): Promise<Buffer> {
  const webp = Buffer.from(await blank(16, 16).webp().toBuffer());
  expect(webp.toString('latin1', 12, 16)).toBe('VP8 ');
  webp.writeUInt16LE(side, 26);
  webp.writeUInt16LE(side, 28);
  return webp;
}

/** A lossless WebP whose VP8L header claims `side` x `side` (max 16384). */
async function losslessWebpClaiming(side: number): Promise<Buffer> {
  const webp = Buffer.from(
    await blank(16, 16).webp({ lossless: true }).toBuffer()
  );
  expect(webp.toString('latin1', 12, 16)).toBe('VP8L');
  const bits = webp.readUInt32LE(21);
  webp.writeUInt32LE(
    ((bits & 0xf0000000) | (side - 1) | ((side - 1) << 14)) >>> 0,
    21
  );
  return webp;
}

/** An extended WebP whose VP8X canvas claims `side` x `side`. */
async function extendedWebpClaiming(side: number): Promise<Buffer> {
  const webp = Buffer.from(await withAlpha(16, 16).webp().toBuffer());
  expect(webp.toString('latin1', 12, 16)).toBe('VP8X');
  webp.writeUIntLE(side - 1, 24, 3);
  webp.writeUIntLE(side - 1, 27, 3);
  return webp;
}

/** A GIF whose first frame claims `side` x `side`. */
async function gifFrameClaiming(side: number): Promise<Buffer> {
  const gif = Buffer.from(await blank(16, 16).gif().toBuffer());
  const descriptor = gif.indexOf(0x2c, 13);
  gif.writeUInt16LE(side, descriptor + 5);
  gif.writeUInt16LE(side, descriptor + 7);
  return gif;
}

/** A GIF whose logical screen claims `side` x `side`. */
async function gifScreenClaiming(side: number): Promise<Buffer> {
  const gif = Buffer.from(await blank(16, 16).gif().toBuffer());
  gif.writeUInt16LE(side, 6);
  gif.writeUInt16LE(side, 8);
  return gif;
}

/** Three distinct 3000x3000 frames: each under the limit, together over it. */
async function animatedGif(): Promise<Buffer> {
  const frames = await Promise.all(
    ['#ffffff', '#000000', '#ff0000'].map((background) =>
      blank(3000, 3000, background).png().toBuffer()
    )
  );
  return sharp(frames, { join: { animated: true } })
    .gif()
    .toBuffer();
}

/** A BMP header claiming 30000x30000. Tesseract reads BMP. */
function bmpClaiming(side: number): Buffer {
  const bmp = Buffer.alloc(54);
  bmp.write('BM', 0, 'latin1');
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(side, 18);
  bmp.writeInt32LE(side, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  return bmp;
}

describe('readImageHeader reads the declared size of real encoder output', () => {
  it.each([
    ['png', () => blank(2880, 1800).png().toBuffer(), 2880 * 1800],
    ['jpeg', () => blank(4032, 3024).jpeg().toBuffer(), 4032 * 3024],
    [
      'jpeg',
      () => blank(1200, 900).jpeg({ progressive: true }).toBuffer(),
      1200 * 900,
    ],
    // The logical screen and the one frame: 640x480 twice.
    ['gif', () => blank(640, 480).gif().toBuffer(), 2 * 640 * 480],
    ['webp', () => blank(1920, 1080).webp().toBuffer(), 1920 * 1080],
    [
      'webp',
      () => blank(800, 600).webp({ lossless: true }).toBuffer(),
      800 * 600,
    ],
    ['webp', () => withAlpha(800, 600).webp().toBuffer(), 800 * 600],
  ] as const)('%s, %#', async (format, build, pixels) => {
    expect(readImageHeader(await build())).toEqual({ format, pixels });
  });

  it('counts every GIF frame', async () => {
    expect(readImageHeader(await animatedGif())).toEqual({
      format: 'gif',
      pixels: 4 * 3000 * 3000,
    });
  });
});

describe('image OCR refuses a decompression bomb before decoding', () => {
  const service = new TextExtractionService();
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'harbor-ocr-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    mockRecognize.mockReset();
    mockRecognize.mockResolvedValue({
      data: { text: 'Use pnpm not npm.', confidence: 91 },
    });
  });

  async function ocr(name: string, bytes: Buffer, mimeType: string) {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return service.extractText(path, mimeType, WS);
  }

  it('still reads a real screenshot', async () => {
    const res = await ocr(
      'screenshot.png',
      await blank(2880, 1800).png().toBuffer(),
      'image/png'
    );
    expect(res).toMatchObject({ success: true, text: 'Use pnpm not npm.' });
    expect(mockRecognize).toHaveBeenCalledTimes(1);
  });

  it('still reads an image right at the limit', async () => {
    const side = Math.floor(Math.sqrt(MAX_OCR_PIXELS));
    const res = await ocr(
      'at-limit.jpg',
      await jpegClaiming(side),
      'image/jpeg'
    );
    expect(res).toMatchObject({ success: true });
    expect(mockRecognize).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a PNG claiming 15000x15000', () => pngClaiming(15_000), 'image/png'],
    ['a PNG claiming 30000x30000', () => pngClaiming(30_000), 'image/png'],
    ['a JPEG claiming 15000x15000', () => jpegClaiming(15_000), 'image/jpeg'],
    [
      'a progressive JPEG claiming 15000x15000',
      () => jpegClaiming(15_000, true),
      'image/jpeg',
    ],
    [
      'a JPEG claiming 15000x15000 behind a 16x16 EXIF thumbnail',
      () => jpegBehindThumbnail(15_000),
      'image/jpeg',
    ],
    ['a WebP claiming 16383x16383', () => webpClaiming(16_383), 'image/webp'],
    [
      'a lossless WebP claiming 16384x16384',
      () => losslessWebpClaiming(16_384),
      'image/webp',
    ],
    [
      'an extended WebP claiming 20000x20000',
      () => extendedWebpClaiming(20_000),
      'image/webp',
    ],
    [
      'a GIF whose frame claims 16000x16000',
      () => gifFrameClaiming(16_000),
      'image/gif',
    ],
    [
      'a GIF whose screen claims 65535x65535',
      () => gifScreenClaiming(65_535),
      'image/gif',
    ],
    ['three 9 MP GIF frames', animatedGif, 'image/gif'],
  ])('refuses %s without decoding it', async (_label, build, mimeType) => {
    const res = await ocr('bomb', await build(), mimeType);
    expect(res).toMatchObject({ success: false });
    expect(res.error).toMatch(/too large/);
    expect(mockRecognize).not.toHaveBeenCalled();
  });

  it.each([
    ['a BMP named as a PNG', () => bmpClaiming(30_000)],
    ['a TIFF named as a PNG', () => blank(16, 16).tiff().toBuffer()],
    [
      'a GIF that ends before its first frame',
      async () => (await blank(16, 16).gif().toBuffer()).subarray(0, 13),
    ],
    ['bytes that are no image at all', () => Buffer.from('not an image')],
  ])(
    'refuses %s: a size it cannot vouch for is not let through',
    async (_label, build) => {
      const res = await ocr('odd.png', await build(), 'image/png');
      expect(res).toMatchObject({ success: false });
      expect(mockRecognize).not.toHaveBeenCalled();
    }
  );
});
