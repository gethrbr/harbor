import {
  TRUNCATION_MARKER,
  chunkMemoryFile,
  truncateAtomBody,
} from '@/lib/kg/atom-body';
import { KG_LIMITS } from '@/lib/types/knowledge-graph';

const MAX = KG_LIMITS.MAX_BODY_CHARS;

/** `n` distinct words, so a cut word cannot hide behind a repeated one. */
function words(n: number, from = 0): string {
  return Array.from({ length: n }, (_, i) => `word${from + i}`).join(' ');
}

function headingOnly(text: string): boolean {
  return text
    .split('\n')
    .every((line) => !line.trim() || /^#{1,6}\s/.test(line.trim()));
}

/**
 * The chunker this module replaced, logic unchanged. Every memory-chunk atom on
 * dev and prod was numbered by it, so it is the oracle for id stability.
 */
function legacyChunkMemoryFile(content: string): string[] {
  let text = content;
  const fmMatch = text.match(/^---\n[\s\S]*?\n---\n/);
  if (fmMatch) {
    text = text.slice(fmMatch[0].length);
  }
  const sections = text.split(/\n## /).map((s, i) => (i === 0 ? s : `## ${s}`));
  const chunks: string[] = [];
  for (const section of sections) {
    if (section.length <= MAX) {
      chunks.push(section.trim());
    } else {
      let current = '';
      for (const para of section.split('\n\n')) {
        if (current.length + para.length + 2 > MAX && current.length > 0) {
          chunks.push(current.trim());
          current = para;
        } else {
          current = current ? `${current}\n\n${para}` : para;
        }
      }
      if (current.trim()) chunks.push(current.trim());
    }
  }
  return chunks.filter((c) => c.length >= KG_LIMITS.MIN_BODY_CHARS);
}

describe('truncateAtomBody', () => {
  it('CONTROL: returns a body that fits unchanged, marker and all', () => {
    const body = `${words(20)}.`;
    expect(truncateAtomBody(body)).toBe(body);
    const exact = 'a'.repeat(MAX);
    expect(truncateAtomBody(exact)).toBe(exact);
  });

  it('cuts at the last sentence end and marks the cut (J4)', () => {
    const first = `${words(60)}.`; // ~500 chars, past the half-budget floor
    const second = `${words(60, 60)}.`; // would cross 800
    const out = truncateAtomBody(`${first} ${second}`);

    expect(out).toBe(`${first}${TRUNCATION_MARKER}`);
    expect(out.length).toBeLessThanOrEqual(MAX);
  });

  it('never leaves half a word when there is no late sentence end', () => {
    const body = `Short opener. ${words(200)}`;
    const out = truncateAtomBody(body);
    const kept = out.slice(0, -TRUNCATION_MARKER.length);

    expect(out.endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(out.length).toBeLessThanOrEqual(MAX);
    // The cut sits on a word boundary of the input. "Every kept word occurs in
    // the input" is not enough: `word111` cut to `word11` also occurs.
    expect(body.startsWith(kept)).toBe(true);
    expect(body[kept.length]).toMatch(/\s/);
    // And the early sentence end was not taken: that would drop ~700 chars.
    expect(out.length).toBeGreaterThan(MAX / 2);
  });

  it('treats a line break as a boundary, so a list item is kept whole', () => {
    const items = Array.from(
      { length: 40 },
      (_, i) => `- item ${i}: ${words(3, i * 3)}`
    ).join('\n');
    const out = truncateAtomBody(items);
    const lines = out.slice(0, -TRUNCATION_MARKER.length).split('\n');

    expect(items.split('\n')).toEqual(expect.arrayContaining(lines));
  });

  it('hard-cuts a run with no boundary at all, still within the budget', () => {
    const out = truncateAtomBody('x'.repeat(5000));
    expect(out).toBe(
      `${'x'.repeat(MAX - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`
    );
  });

  it('never ends on half an emoji', () => {
    const out = truncateAtomBody(`a${'😀'.repeat(500)}`);
    expect(out.length).toBeLessThanOrEqual(MAX);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it('never exceeds the budget, whatever the length', () => {
    for (const len of [MAX + 1, MAX + 2, 1200, 7999]) {
      const body = `${words(2000)}. `.slice(0, len);
      expect(truncateAtomBody(body).length).toBeLessThanOrEqual(MAX);
    }
  });
});

describe('chunkMemoryFile', () => {
  const INCIDENT_TITLE = '# ingest-worker - incident review, Q1';
  const timeline =
    '## Timeline\nThe ingest queue backed up at 09:00 when the consumer lost its lease, ' +
    'and the on-call engineer restarted the worker pool.';
  const deployHeading = '## Deploy procedure for the ingest worker fleet';
  // Past MIN_BODY_CHARS on purpose: the length floor drops a short heading on
  // its own, so a test built on one would pass with the guard deleted.
  const appendix = '### Appendix: rollback commands for the ingest worker';
  const releaseNotes = [
    '# payments-service - release notes, Q3',
    '',
    '## Highlights',
    '',
    '## Refunds',
    'Refund webhooks are idempotent on the provider event id, so a retried delivery is a no-op.',
  ].join('\n');

  it('carries a title-only preamble into the first section (J7)', () => {
    // The shape the demo seeder writes, and the one served as a bare fact. The
    // title held slot 0, so the section keeps the `_1` it already has.
    expect(chunkMemoryFile(`${INCIDENT_TITLE}\n\n${timeline}`)).toEqual([
      { text: `${INCIDENT_TITLE}\n\n${timeline}`, index: 1 },
    ]);
  });

  it('never costs a section its tail to make room for the title', () => {
    // Title + section = 812 chars. Carried, the write-time cut would drop the
    // section's last sentence; a missing title is cheaper than a missing fact.
    const section = `## Timeline\n${'a'.repeat(760)}.`;
    expect(chunkMemoryFile(`${INCIDENT_TITLE}\n\n${section}`)).toEqual([
      { text: section, index: 1 },
    ]);
  });

  it('never emits a chunk that is only headings', () => {
    const chunks = chunkMemoryFile(releaseNotes);

    expect(chunks.map((c) => c.index)).toEqual([1]);
    expect(chunks[0]?.text).toMatch(
      /^# payments-service - release notes, Q3\n\n## Refunds\n/
    );
    for (const c of chunks) expect(headingOnly(c.text)).toBe(false);
  });

  it('drops a heading that cannot fit beside its paragraph, keeping the paragraph whole', () => {
    // 47 + 780 > 800. Flushing the heading alone would make a title-only
    // chunk; carrying it would cut the paragraph.
    const paragraph = 'a'.repeat(780);
    const chunks = chunkMemoryFile(
      [deployHeading, paragraph, words(80)].join('\n\n')
    );

    expect(chunks).toEqual([
      { text: paragraph, index: 1 },
      { text: words(80), index: 2 },
    ]);
  });

  it('drops a heading left over at the end of a long section', () => {
    const body = words(120); // ~850 chars, so the section is packed
    expect(
      chunkMemoryFile(['## Runbook', body, appendix].join('\n\n'))
    ).toEqual([{ text: body, index: 0 }]);
  });

  it('CONTROL: a title under the length floor never held a slot', () => {
    expect(chunkMemoryFile(`# Notes\n\n${timeline}`)).toEqual([
      { text: `# Notes\n\n${timeline}`, index: 0 },
    ]);
  });

  it('CONTROL: a preamble with prose under its title stays its own chunk', () => {
    const intro =
      '# Architecture\n\nThe backend is an Express monolith talking to Postgres through Prisma.';
    expect(chunkMemoryFile(`${intro}\n${timeline}`)).toEqual([
      { text: intro, index: 0 },
      { text: timeline, index: 1 },
    ]);
  });

  it('CONTROL: strips frontmatter and keeps a headingless file whole', () => {
    const body =
      'The backend is an Express monolith. Services talk over an internal event bus.';
    expect(chunkMemoryFile(`---\nscope: space\n---\n${body}`)).toEqual([
      { text: body, index: 0 },
    ]);
  });

  it('CONTROL: still drops a chunk under the minimum length', () => {
    expect(chunkMemoryFile('## A\ntiny')).toEqual([]);
  });

  describe('against the chunker every stored atom was numbered by', () => {
    const files: Record<string, string> = {
      incident: `${INCIDENT_TITLE}\n\n${timeline}`,
      titleThatDoesNotFit: `${INCIDENT_TITLE}\n\n## Timeline\n${'a'.repeat(760)}.`,
      releaseNotes,
      headingThatDoesNotFit: [deployHeading, 'a'.repeat(780), words(80)].join(
        '\n\n'
      ),
      runbookTail: ['## Runbook', words(120), appendix].join('\n\n'),
      mixed: [
        INCIDENT_TITLE,
        '',
        '## Context',
        'The ingest worker consumes the events topic and writes to the warehouse.',
        '',
        '## Known issues we have not written up yet',
        '',
        [deployHeading, 'a'.repeat(780), words(80)].join('\n\n'),
        '',
        timeline,
      ].join('\n'),
    };

    it.each(Object.entries(files))(
      '%s: every chunk keeps its slot, every real legacy chunk survives',
      (_name: string, file: string) => {
        const legacy = legacyChunkMemoryFile(file);
        const chunks = chunkMemoryFile(file);

        for (const { text, index } of chunks) {
          const was = legacy[index];
          expect(was).toBeDefined();
          expect(text === was || text.endsWith(`\n\n${was}`)).toBe(true);
        }
        legacy.forEach((was, index) => {
          if (headingOnly(was)) return;
          expect(chunks.some((c) => c.index === index)).toBe(true);
        });
      }
    );
  });
});
