/**
 * Sheets and slides as Markdown.
 */
import { sheetsToText, slidesToText } from '@/lib/knowledge/office-text';

describe('sheetsToText', () => {
  it('writes a heading per sheet and a line per row, empty rows and trailing cells dropped', () => {
    // A sheet row is sparse: an empty cell is a hole, not an undefined.
    // eslint-disable-next-line no-sparse-arrays
    const sparse = ['pnpm', , 'always', '', ''];

    const text = sheetsToText([
      {
        name: 'Tools',
        rows: [['tool', 'note', 'rule'], sparse, [], ['', '  ']],
        csv: '',
      },
      { name: 'Empty', rows: [[], ['']], csv: '' },
      {
        name: 'Dates',
        rows: [['freeze', new Date(Date.UTC(2026, 11, 20))]],
        csv: '',
      },
    ]);

    expect(text).toBe(
      '## Tools\n\ntool | note | rule\npnpm |  | always\n\n## Dates\n\nfreeze | 2026-12-20'
    );
  });
});

describe('slidesToText', () => {
  it('writes a heading per slide, its text, then its notes, and leaves out a slide with no words', () => {
    const text = slidesToText([
      {
        title: 'Rates',
        text: ['Per space, not per usage.'],
        notes: ['Buyers budget by headcount.'],
      },
      { title: null, text: [], notes: [] },
      {
        title: null,
        text: ['Refunds over $500 need two approvers.'],
        notes: [],
      },
    ]);

    expect(text).toBe(
      [
        '## Slide 1: Rates',
        'Per space, not per usage.',
        'Notes: Buyers budget by headcount.',
        '## Slide 3',
        'Refunds over $500 need two approvers.',
      ].join('\n\n')
    );
  });

  it('reads a deck of pictures as empty, so the upload is refused', () => {
    expect(slidesToText([{ title: null, text: [], notes: [] }])).toBe('');
  });
});
