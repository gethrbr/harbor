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

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import zlib from 'zlib';

import { TextExtractionService } from '@/services/text-extraction.service';

jest.setTimeout(120_000);

interface ZipEntry {
  name: string;
  data: Buffer;
  method: 0 | 8;
  size: number;
  crc: number;
}

/** A stored (uncompressed) entry. */
function stored(name: string, text: string): ZipEntry {
  const data = Buffer.from(text);
  return { name, data, method: 0, size: data.length, crc: zlib.crc32(data) };
}

/** A deflated entry: `head`, then `chunk` × `times`, then `tail`, streamed. */
async function deflated(
  name: string,
  head: string,
  chunk: string,
  times: number,
  tail: string,
  raw = true
): Promise<ZipEntry> {
  const deflate = raw
    ? zlib.createDeflateRaw({ level: 9 })
    : zlib.createDeflate({ level: 9 });
  const parts: Buffer[] = [];
  deflate.on('data', (part: Buffer) => parts.push(part));
  const ended = new Promise((done) => deflate.on('end', done));
  const block = Buffer.from(
    chunk.repeat(Math.max(1, Math.floor((1 << 20) / chunk.length)))
  );
  let crc = zlib.crc32(head);
  deflate.write(head);
  for (let i = 0; i < times; i++) {
    // Respect backpressure, or the whole bomb queues up in this process.
    if (!deflate.write(block))
      await new Promise((done) => deflate.once('drain', done));
    crc = zlib.crc32(block, crc);
  }
  deflate.end(tail);
  crc = zlib.crc32(tail, crc);
  await ended;
  const size = head.length + block.length * times + tail.length;
  return { name, data: Buffer.concat(parts), method: 8, size, crc };
}

function zip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt32LE(e.crc >>> 0, 14);
    local.writeUInt32LE(e.data.length, 18);
    local.writeUInt32LE(e.size >>> 0, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, e.data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(e.method, 10);
    central.writeUInt32LE(e.crc >>> 0, 16);
    central.writeUInt32LE(e.data.length, 20);
    central.writeUInt32LE(e.size >>> 0, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + e.data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const DOC_HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}"><w:body>`;
const DOC_TAIL = '</w:body></w:document>';
const PARAGRAPH = (text: string): string =>
  `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

/** A .docx: `[Content_Types].xml`, `_rels/.rels`, and the given document part. */
function docx(document: ZipEntry): Buffer {
  return zip([
    stored(
      '[Content_Types].xml',
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
    ),
    stored(
      '_rels/.rels',
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
    ),
    document,
  ]);
}

/** A one-page PDF whose content stream is `contents`, FlateDecoded. */
function pdf(contents: Buffer): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  const offsets: number[] = [];
  let length = chunks[0].length;
  objects.forEach((body, i) => {
    offsets.push(length);
    const chunk =
      body === null
        ? Buffer.concat([
            Buffer.from(
              `${i + 1} 0 obj\n<< /Length ${contents.length} /Filter /FlateDecode >>\nstream\n`
            ),
            contents,
            Buffer.from('\nendstream\nendobj\n'),
          ])
        : Buffer.from(`${i + 1} 0 obj\n${body}\nendobj\n`);
    chunks.push(chunk);
    length += chunk.length;
  });
  const xref =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  chunks.push(Buffer.from(xref));
  return Buffer.concat(chunks);
}

const TEXT_OP = 'BT /F1 12 Tf 72 712 Td (a) Tj ET\n';

/** Peak RSS of THIS process while `work` runs, above where it started. */
async function peakGrowth<T>(
  work: () => Promise<T>
): Promise<{ result: T; growthMb: number }> {
  const start = process.memoryUsage.rss();
  let peak = start;
  const sampler = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage.rss());
  }, 10);
  try {
    const result = await work();
    return {
      result,
      growthMb: (Math.max(peak, process.memoryUsage.rss()) - start) / 1e6,
    };
  } finally {
    clearInterval(sampler);
  }
}

const service = new TextExtractionService();
const WS = 'cmpsg6fq00007p97zbaqway56';
const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

describe('upload extraction bombs', () => {
  describe('real small files still read', () => {
    it('reads a .docx', async () => {
      const file = docx(
        await deflated(
          'word/document.xml',
          DOC_HEAD,
          PARAGRAPH('Use pnpm not npm.'),
          1,
          DOC_TAIL
        )
      );
      const res = await service.extractTextFromBuffer(
        file,
        DOCX_MIME,
        'notes.docx',
        WS
      );
      expect(res).toMatchObject({ success: true });
      expect(res.text).toContain('Use pnpm not npm.');
    });

    it('reads a .pdf', async () => {
      const file = pdf(
        zlib.deflateSync('BT /F1 12 Tf 72 712 Td (Use pnpm not npm.) Tj ET')
      );
      const res = await service.extractTextFromBuffer(
        file,
        'application/pdf',
        'notes.pdf',
        WS
      );
      expect(res).toMatchObject({ success: true, metadata: { pages: 1 } });
      expect(res.text).toContain('Use pnpm not npm.');
    });

    it('reads an .xlsx through the attachment path', async () => {
      const XLSX = jest.requireActual<typeof import('xlsx')>('xlsx');
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(
        book,
        XLSX.utils.aoa_to_sheet([
          ['tool', 'rule'],
          ['pnpm', 'always'],
        ]),
        'Rules'
      );
      const dir = mkdtempSync(join(tmpdir(), 'harbor-xlsx-'));
      try {
        const path = join(dir, 'rules.xlsx');
        writeFileSync(
          path,
          XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer
        );
        const res = await service.extractText(
          path,
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          WS
        );
        expect(res).toMatchObject({ success: true });
        expect(res.text).toContain('pnpm,always');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("a .docx's HTML is read in the child and comes back as text", async () => {
    // About 20,000 paragraphs: half a megabyte of HTML out of mammoth.
    const file = docx(
      await deflated(
        'word/document.xml',
        DOC_HEAD,
        PARAGRAPH('Use pnpm not npm.'),
        1,
        DOC_TAIL
      )
    );
    parseCalls.count = 0;

    const { result, growthMb } = await peakGrowth(() =>
      service.extractTextFromBuffer(file, DOCX_MIME, 'handbook.docx', WS)
    );

    expect(result).toMatchObject({ success: true });
    expect(result.text?.startsWith('Use pnpm not npm.\n\nUse pnpm')).toBe(true);
    expect(parseCalls.count).toBe(0);
    expect(growthMb).toBeLessThan(150);
  });

  describe('a bomb is refused, and this process never pays for it', () => {
    it('a PDF stream that inflates to 1.5 GB of whitespace', async () => {
      const stream = await deflated('', '', ' '.repeat(64), 1500, '', false);
      const { result, growthMb } = await peakGrowth(() =>
        service.extractTextFromBuffer(
          pdf(stream.data),
          'application/pdf',
          'q3.pdf',
          WS
        )
      );
      expect(result).toMatchObject({ success: false });
      expect(growthMb).toBeLessThan(150);
    });

    it('a PDF stream that inflates to 200 MB of text operators', async () => {
      const stream = await deflated('', '', TEXT_OP, 200, '', false);
      const { result, growthMb } = await peakGrowth(() =>
        service.extractTextFromBuffer(
          pdf(stream.data),
          'application/pdf',
          'q3.pdf',
          WS
        )
      );
      expect(result).toMatchObject({ success: false });
      expect(growthMb).toBeLessThan(150);
    });

    it('a .docx whose document unpacks to 100 MB of paragraphs', async () => {
      const file = docx(
        await deflated(
          'word/document.xml',
          DOC_HEAD,
          PARAGRAPH('a'),
          100,
          DOC_TAIL
        )
      );
      expect(file.length).toBeLessThan(1_000_000);
      const { result, growthMb } = await peakGrowth(() =>
        service.extractTextFromBuffer(file, DOCX_MIME, 'onboarding.docx', WS)
      );
      expect(result).toMatchObject({
        success: false,
        error: 'This file is too large or complex to read',
      });
      expect(growthMb).toBeLessThan(150);
    });

    it('a .pptx whose slide unpacks to 200 MB of paragraphs', async () => {
      // A deck is a zip like a .docx, read by JSZip in the same child.
      const file = zip([
        await deflated(
          'ppt/slides/slide1.xml',
          '<p:sld><p:cSld><p:spTree><p:sp><p:txBody>',
          '<a:p><a:r><a:t>a</a:t></a:r></a:p>',
          200,
          '</p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
        ),
      ]);
      expect(file.length).toBeLessThan(1_000_000);
      const { result, growthMb } = await peakGrowth(() =>
        service.extractTextFromBuffer(
          file,
          'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          'all-hands.pptx',
          WS
        )
      );
      expect(result).toMatchObject({
        success: false,
        error: 'This file is too large or complex to read',
      });
      expect(growthMb).toBeLessThan(150);
    });

    it('the same .docx through the agent-attachment path', async () => {
      const file = docx(
        await deflated(
          'word/document.xml',
          DOC_HEAD,
          PARAGRAPH('a'),
          100,
          DOC_TAIL
        )
      );
      const dir = mkdtempSync(join(tmpdir(), 'harbor-docx-'));
      try {
        const path = join(dir, 'onboarding.docx');
        writeFileSync(path, file);
        const { result, growthMb } = await peakGrowth(() =>
          service.extractText(path, DOCX_MIME, WS)
        );
        expect(result).toMatchObject({ success: false });
        expect(growthMb).toBeLessThan(150);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
