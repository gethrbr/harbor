jest.mock('@/lib/utils/db', () => ({ prisma: {} }));
jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const extractInChildMock = jest.fn();
jest.mock('@/lib/utils/isolated-extraction', () => ({
  ...jest.requireActual('@/lib/utils/isolated-extraction'),
  extractInChild: (...args: unknown[]) => extractInChildMock(...args),
}));

import { ExtractionBusyError } from '@/lib/utils/isolated-extraction';
import { TextExtractionService } from '@/services/text-extraction.service';

const WS = 'cmpsg6fq00007p97zbaqway56';

describe('TextExtractionService.extractTextFromBuffer', () => {
  const service = new TextExtractionService();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reads markdown by extension even when the MIME type is generic', async () => {
    const buf = Buffer.from('# Title\nUse pnpm not npm.', 'utf-8');
    const res = await service.extractTextFromBuffer(
      buf,
      'application/octet-stream',
      'CLAUDE.md',
      WS
    );
    expect(res.success).toBe(true);
    expect(res.text).toContain('Use pnpm not npm.');
  });

  it('reads plain text', async () => {
    const buf = Buffer.from('  hello world  ', 'utf-8');
    const res = await service.extractTextFromBuffer(
      buf,
      'text/plain',
      'a.txt',
      WS
    );
    expect(res.success).toBe(true);
    expect(res.text).toBe('hello world');
  });

  it('reads CSV and drops blank lines', async () => {
    const buf = Buffer.from('a,b\n1,2\n\n3,4\n', 'utf-8');
    const res = await service.extractTextFromBuffer(
      buf,
      'text/csv',
      'data.csv',
      WS
    );
    expect(res.success).toBe(true);
    expect(res.text).toBe('a,b\n1,2\n3,4');
    expect(res.metadata?.rows).toBe(3);
  });

  it('routes .pdf to the pdf child and trims the result', async () => {
    extractInChildMock.mockResolvedValue({
      text: '  extracted pdf text  ',
      pages: 2,
    });
    const res = await service.extractTextFromBuffer(
      Buffer.from('%PDF-1.4'),
      'application/pdf',
      'doc.pdf',
      WS
    );
    expect(extractInChildMock).toHaveBeenCalledWith(
      'pdf',
      expect.any(Buffer),
      WS
    );
    expect(res.success).toBe(true);
    expect(res.text).toBe('extracted pdf text');
    expect(res.metadata?.pages).toBe(2);
  });

  it('routes .docx to the docx child, which returns text, not HTML', async () => {
    // Mammoth's HTML is read by the page reader in the child, so the
    // heading arrives as Markdown and no markup is parsed here.
    extractInChildMock.mockResolvedValue({
      text: '# Handbook\n\nword doc text',
      messages: [],
    });
    const res = await service.extractTextFromBuffer(
      Buffer.from('PK'),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'handbook.docx',
      WS
    );
    expect(extractInChildMock).toHaveBeenCalledWith(
      'docx',
      expect.any(Buffer),
      WS
    );
    expect(res.success).toBe(true);
    expect(res.text).toBe('# Handbook\n\nword doc text');
  });

  it('rejects unsupported types', async () => {
    const res = await service.extractTextFromBuffer(
      Buffer.from('...'),
      'image/png',
      'pic.png',
      WS
    );
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/Unsupported file type/);
  });

  it('surfaces a parser failure as an unsuccessful result', async () => {
    extractInChildMock.mockRejectedValue(new Error('corrupt pdf'));
    const res = await service.extractTextFromBuffer(
      Buffer.from('%PDF'),
      'application/pdf',
      'broken.pdf',
      WS
    );
    expect(res.success).toBe(false);
    expect(res.error).toContain('corrupt pdf');
  });

  it('lets a full extraction line through as a 429, not a bad file', async () => {
    // A failed result would reach the client as a 400 "could not read this
    // file", for a file that is fine.
    const busy = new ExtractionBusyError('Try again when they finish.');
    extractInChildMock.mockRejectedValue(busy);
    await expect(
      service.extractTextFromBuffer(
        Buffer.from('%PDF'),
        'application/pdf',
        'fine.pdf',
        WS
      )
    ).rejects.toMatchObject({ statusCode: 429, code: 'EXTRACTION_BUSY' });
  });
});
