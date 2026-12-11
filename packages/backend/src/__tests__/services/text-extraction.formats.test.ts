/**
 * What an upload of each type
 * reaches the model as, through the REAL parsers in their child process.
 *
 * The files are built here with JSZip and SheetJS, the way Word, PowerPoint
 * and Excel write them: a part per slide, a rels file pointing at the notes,
 * slides listed in the deck's own order.
 */
import JSZip from 'jszip';

import { TextExtractionService } from '@/services/text-extraction.service';

jest.setTimeout(60_000);

const service = new TextExtractionService();
const WS = 'cmpsg6fq00007p97zbaqway56';

const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PPTX_MIME =
  'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const zipOf = (parts: Record<string, string>): Promise<Buffer> => {
  const zip = new JSZip();
  for (const [name, body] of Object.entries(parts)) zip.file(name, body);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
};

const W =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const wordParagraph = (text: string, style?: string): string =>
  `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

async function docx(body: string): Promise<Buffer> {
  return zipOf({
    '[Content_Types].xml':
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels':
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<?xml version="1.0"?><w:document ${W}><w:body>${body}</w:body></w:document>`,
  });
}

const P =
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const R =
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

/** A shape: an optional placeholder type, then one paragraph per entry. */
const shape = (paragraphs: string[], placeholder?: string): string =>
  `<p:sp><p:nvSpPr><p:cNvPr id="1" name="s"/><p:cNvSpPr/><p:nvPr>${
    placeholder ? `<p:ph type="${placeholder}"/>` : ''
  }</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>${paragraphs
    .map((text) => `<a:p><a:r><a:t>${text}</a:t></a:r></a:p>`)
    .join('')}</p:txBody></p:sp>`;

const slide = (shapes: string): string =>
  `<?xml version="1.0"?><p:sld ${P} ${A} ${R}><p:cSld><p:spTree>${shapes}</p:spTree></p:cSld></p:sld>`;

const rels = (entries: Array<[string, string, string]>): string =>
  `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries
    .map(
      ([id, type, target]) =>
        `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`
    )
    .join('')}</Relationships>`;

describe('Word: headings, lists and tables survive', () => {
  it('reads heading styles as Markdown headings, so a long file splits at them', async () => {
    const file = await docx(
      wordParagraph('Payments runbook', 'Heading1') +
        wordParagraph('Refunds', 'Heading2') +
        wordParagraph('Refunds over $500 need a second approver.') +
        '<w:tbl><w:tr><w:tc>' +
        wordParagraph('Tier') +
        '</w:tc><w:tc>' +
        wordParagraph('Approver') +
        '</w:tc></w:tr></w:tbl>'
    );

    const result = await service.extractTextFromBuffer(
      file,
      DOCX_MIME,
      'runbook.docx',
      WS
    );

    expect(result).toMatchObject({ success: true });
    expect(result.text).toBe(
      '# Payments runbook\n\n## Refunds\n\nRefunds over $500 need a second approver.\n\nTier | Approver'
    );
  });
});

describe('PowerPoint', () => {
  it("reads slides in the deck's order, titles apart, with their speaker notes", async () => {
    const file = await zipOf({
      '[Content_Types].xml':
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
      'ppt/presentation.xml': `<?xml version="1.0"?><p:presentation ${P} ${R}><p:sldIdLst><p:sldId id="256" r:id="rId3"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`,
      // The deck lists slide2.xml first: it was moved to the front.
      'ppt/_rels/presentation.xml.rels': rels([
        ['rId2', 'slide', 'slides/slide1.xml'],
        ['rId3', 'slide', 'slides/slide2.xml'],
      ]),
      'ppt/slides/slide2.xml': slide(
        shape(['How we price'], 'ctrTitle') +
          shape(['Per space, not per usage.', 'Annual &amp; monthly'])
      ),
      'ppt/slides/slide1.xml': slide(
        shape(['Refunds'], 'title') +
          shape(['Over $500 needs a second approver.'])
      ),
      'ppt/slides/_rels/slide1.xml.rels': rels([
        ['rId1', 'notesSlide', '../notesSlides/notesSlide7.xml'],
      ]),
      'ppt/notesSlides/notesSlide7.xml': slide(
        shape([''], 'sldImg') +
          shape(['Finance asked for this after the March audit.'], 'body') +
          shape(['2'], 'sldNum')
      ),
    });

    const result = await service.extractTextFromBuffer(
      file,
      PPTX_MIME,
      'rates.pptx',
      WS
    );

    expect(result).toMatchObject({ success: true });
    expect(result.text).toBe(
      [
        '## Slide 1: How we price',
        'Per space, not per usage.\nAnnual & monthly',
        '## Slide 2: Refunds',
        'Over $500 needs a second approver.',
        'Notes: Finance asked for this after the March audit.',
      ].join('\n\n')
    );
  });

  it('reads a .pptx chat attachment too', async () => {
    const file = await zipOf({
      'ppt/slides/slide1.xml': slide(shape(['Ship on Tuesdays.'])),
    });
    const { mkdtempSync, rmSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const dir = mkdtempSync(join(tmpdir(), 'harbor-pptx-'));
    try {
      writeFileSync(join(dir, 'deck.pptx'), file);
      const result = await service.extractText(
        join(dir, 'deck.pptx'),
        PPTX_MIME,
        WS
      );
      expect(result).toMatchObject({
        success: true,
        text: '## Slide 1\n\nShip on Tuesdays.',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a file that is not a deck, with a reason', async () => {
    const result = await service.extractTextFromBuffer(
      Buffer.from('not a zip'),
      PPTX_MIME,
      'broken.pptx',
      WS
    );

    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
  });
});

describe('Excel', () => {
  it('reads each sheet as a heading and its rows as lines', async () => {
    const XLSX = jest.requireActual<typeof import('xlsx')>('xlsx');
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      book,
      XLSX.utils.aoa_to_sheet([
        ['tool', 'rule'],
        ['pnpm', 'always'],
        [],
        ['npm', 'never'],
      ]),
      'Rules'
    );

    const result = await service.extractTextFromBuffer(
      XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer,
      XLSX_MIME,
      'rules.xlsx',
      WS
    );

    expect(result).toMatchObject({
      success: true,
      text: '## Rules\n\ntool | rule\npnpm | always\nnpm | never',
    });
  });
});

describe('A saved web page', () => {
  it('reads it like a link: the page text, not its scripts or menu', async () => {
    const html =
      '<html><head><title>Runbook</title></head><body><nav>Home Docs</nav><main><h2>Deploys</h2><p>Deploys go out from master only.</p></main><script>var x = 1;</script></body></html>';

    const result = await service.extractTextFromBuffer(
      Buffer.from(html),
      'text/html',
      'runbook.html',
      WS
    );

    expect(result).toMatchObject({
      success: true,
      text: '## Deploys\n\nDeploys go out from master only.',
    });
  });

  it('decodes the page in the charset it names', async () => {
    const html =
      '<html><head><meta charset="iso-8859-1"></head><body><p>Café orders close at noon.</p></body></html>';

    const result = await service.extractTextFromBuffer(
      Buffer.from(html, 'latin1'),
      'application/octet-stream',
      'cafe.htm',
      WS
    );

    expect(result.text).toBe('Café orders close at noon.');
  });
});

describe('RTF', () => {
  it('reads every span, a line per paragraph', async () => {
    const rtf =
      '{\\rtf1\\ansi{\\fonttbl\\f0\\fswiss Helvetica;}\\f0\\pard Deploys go out {\\b from master} only.\\par Tag every release.\\par}';
    const { mkdtempSync, rmSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { join } = await import('path');
    const dir = mkdtempSync(join(tmpdir(), 'harbor-rtf-'));
    try {
      writeFileSync(join(dir, 'runbook.rtf'), rtf);
      const result = await service.extractText(
        join(dir, 'runbook.rtf'),
        'application/rtf',
        WS
      );
      expect(result).toMatchObject({
        success: true,
        text: 'Deploys go out from master only.\nTag every release.',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
