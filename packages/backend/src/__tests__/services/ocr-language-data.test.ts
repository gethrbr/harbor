import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, sep } from 'path';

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

import {
  ocrWorkerOptions,
  TextExtractionService,
} from '@/services/text-extraction.service';

const WS = 'cmpsg6fq00007p97zbaqway56';

/**
 * Text in images is read with the English model shipped in
 * @tesseract.js-data/eng, never downloaded from cdn.jsdelivr.net.
 */
describe('OCR language data ships with the app', () => {
  let dir = '';

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'harbor-ocr-data-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    mockRecognize.mockReset();
    mockRecognize.mockResolvedValue({ data: { text: 'ok', confidence: 90 } });
  });

  it('points tesseract at a local folder that holds the English model', () => {
    const options = ocrWorkerOptions();
    expect(options.langPath).not.toMatch(/^[a-z]+:\/\//i);
    expect(options.langPath).toContain(
      `${sep}@tesseract.js-data${sep}eng${sep}4.0.0_best_int`
    );
    expect(existsSync(join(options.langPath, 'eng.traineddata.gz'))).toBe(true);
    expect(options).toMatchObject({ cacheMethod: 'none', gzip: true });
  });

  it('creates the OCR worker with the local path', async () => {
    const file = join(dir, 'shot.png');
    writeFileSync(
      file,
      await sharp({
        create: { width: 32, height: 32, channels: 3, background: '#ffffff' },
      })
        .png()
        .toBuffer()
    );

    const res = await new TextExtractionService().extractText(
      file,
      'image/png',
      WS
    );

    expect(res).toMatchObject({ success: true, text: 'ok' });
    expect(mockRecognize).toHaveBeenCalledTimes(1);
    expect(mockRecognize).toHaveBeenCalledWith(
      file,
      'eng',
      expect.objectContaining({
        langPath: ocrWorkerOptions().langPath,
        cacheMethod: 'none',
      })
    );
  });
});
