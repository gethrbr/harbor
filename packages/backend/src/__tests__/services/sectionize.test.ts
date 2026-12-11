/**
 * The sectioning policy that turns a long document or a rules file into
 * distill-sized units: heading splits, the merge floor, the char ceiling, the
 * per-page cap, front matter, fences, and the rules packer with its counts.
 */

import logger from '@/lib/utils/logger';
import {
  MAX_ENDING_CHARS,
  MAX_LEAD_CHARS,
  MAX_RULES_SECTIONS,
  MAX_SECTION_CHARS,
  MAX_SECTIONS_PER_PAGE,
  MAX_TITLE_CHARS,
  MIN_SECTION_CHARS,
  RULES_PER_SECTION,
  markdownToNodes,
  rulesFileVerbatim,
  sectionizeMarkdown,
  sectionizeNodes,
  sectionizeRules,
  sectionizeRulesFile,
  withoutHarborLines,
} from '@/services/sources/distill/sectionize';

jest.mock('@/lib/utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

const warn = logger.warn as jest.Mock;

/** A paragraph of roughly `chars` characters of plain words. */
function prose(chars: number, word = 'lorem'): string {
  const unit = `${word} `;
  return unit
    .repeat(Math.ceil(chars / unit.length))
    .slice(0, chars)
    .trim();
}

beforeEach(() => warn.mockClear());

describe('markdownToNodes', () => {
  it('makes only # and ## into section boundaries', () => {
    const nodes = markdownToNodes('# One\ntext\n## Two\n### Three\nmore');
    expect(nodes).toEqual([
      { heading: 1, text: 'One' },
      { heading: null, text: 'text' },
      { heading: 2, text: 'Two' },
      { heading: null, text: '### Three' },
      { heading: null, text: 'more' },
    ]);
  });

  it('ignores headings inside fenced code', () => {
    const nodes = markdownToNodes(
      '```sh\n# a comment\n```\n~~~\n## also code\n~~~'
    );
    expect(nodes.every((node) => node.heading === null)).toBe(true);
  });
});

describe('sectionizeMarkdown', () => {
  it('returns nothing for an empty document', () => {
    expect(sectionizeMarkdown('', 'Empty', 'docs/empty.md')).toEqual([]);
  });

  it('keeps a short document as one section prefixed with its title', () => {
    const sections = sectionizeMarkdown('# Intro\nshort body', 'Plan', 'p.md');
    expect(sections).toHaveLength(1);
    expect(sections[0]).toEqual({
      index: 0,
      heading: 'Intro',
      text: '# Plan\n\n## Intro\n\nshort body',
      lead: null,
      ending: null,
    });
  });

  it('strips YAML front matter', () => {
    const sections = sectionizeMarkdown(
      '---\ntitle: x\nowner: y\n---\nThe body.',
      'Doc',
      'd.md'
    );
    expect(sections[0].text).toBe('# Doc\n\nThe body.');
  });

  it('drops a document that is only front matter', () => {
    expect(sectionizeMarkdown('---\na: b\n---', 'Doc', 'd.md')).toEqual([]);
  });

  it('leaves unterminated front matter as text', () => {
    const sections = sectionizeMarkdown('---\nnot closed', 'Doc', 'd.md');
    expect(sections[0].text).toContain('not closed');
  });

  it('splits on headings once each section clears the floor, with lead and ending', () => {
    const md = [
      '## Alpha',
      prose(MIN_SECTION_CHARS + 50, 'alpha'),
      '## Beta',
      prose(MIN_SECTION_CHARS + 50, 'beta'),
      '## Gamma',
      prose(MIN_SECTION_CHARS + 50, 'gamma'),
    ].join('\n');
    const sections = sectionizeMarkdown(md, 'T', 't.md');
    expect(sections.map((section) => section.heading)).toEqual([
      'Alpha',
      'Beta',
      'Gamma',
    ]);
    expect(sections[0].lead).toBeNull();
    expect(sections[1].lead).toContain('## Alpha');
    expect(sections[2].ending).toBeNull();
    expect(sections[0].ending).toContain('gamma');
    expect(sections[0].ending?.length).toBeLessThanOrEqual(MAX_ENDING_CHARS);
    expect(sections[1].lead?.length).toBeLessThanOrEqual(MAX_LEAD_CHARS);
  });

  it('merges a short section forward into the next', () => {
    const md = [
      '## Links',
      '- a',
      '## Body',
      prose(MIN_SECTION_CHARS + 10),
    ].join('\n');
    const sections = sectionizeMarkdown(md, 'T', 't.md');
    expect(sections).toHaveLength(1);
    expect(sections[0].heading).toBe('Links');
    expect(sections[0].text.indexOf('## Links')).toBeLessThan(
      sections[0].text.indexOf('## Body')
    );
  });

  it('merges a short last section backward into the one before', () => {
    const md = [
      '## Body',
      prose(MIN_SECTION_CHARS + 10),
      '## Tail',
      'bye',
    ].join('\n');
    const sections = sectionizeMarkdown(md, 'T', 't.md');
    expect(sections).toHaveLength(1);
    expect(sections[0].heading).toBe('Body');
    expect(sections[0].text.endsWith('## Tail\n\nbye')).toBe(true);
  });

  it('splits an oversized section at paragraphs and repeats its heading', () => {
    const paragraphs = Array.from({ length: 6 }, (_, at) =>
      prose(3_000, `p${at}`)
    ).join('\n\n');
    const sections = sectionizeMarkdown(`## Big\n${paragraphs}`, 'T', 't.md');
    expect(sections.length).toBeGreaterThan(1);
    for (const section of sections) {
      expect(section.heading).toBe('Big');
      expect(section.text.length).toBeLessThanOrEqual(
        MAX_SECTION_CHARS + 2 + 'T'.length + 2
      );
    }
    expect(sections[1].text).toContain('## Big\n');
  });

  it('hard-slices a single paragraph longer than the ceiling and keeps every char', () => {
    const giant = 'x'.repeat(MAX_SECTION_CHARS * 2 + 100);
    const sections = sectionizeMarkdown(giant, 'T', 't.md');
    expect(sections.length).toBe(3);
    const kept = sections
      .map((section) => section.text.replace('# T\n\n', ''))
      .join('');
    expect(kept.length).toBe(giant.length);
  });

  it('packs many small-enough sections down to the ceiling without losing text', () => {
    const count = MAX_SECTIONS_PER_PAGE + 4;
    const md = Array.from(
      { length: count },
      (_, at) => `## S${at}\n${prose(MIN_SECTION_CHARS + 20, `w${at}`)}`
    ).join('\n');
    const sections = sectionizeMarkdown(md, 'T', 't.md');
    expect(sections).toHaveLength(MAX_SECTIONS_PER_PAGE);
    const all = sections.map((section) => section.text).join('\n');
    for (let at = 0; at < count; at += 1) expect(all).toContain(`## S${at}`);
    expect(warn).not.toHaveBeenCalled();
  });

  it('refills by line when neighbours are too big to merge whole', () => {
    // Each section is just over half the ceiling, so no two fit together, but
    // the whole page still fits in the cap when filled line by line.
    const count = MAX_SECTIONS_PER_PAGE + 1;
    const body = (at: number): string =>
      Array.from({ length: 13 }, () => prose(500, `r${at}`)).join('\n');
    const md = Array.from(
      { length: count },
      (_, at) => `## R${at}\n${body(at)}`
    ).join('\n');
    const sections = sectionizeMarkdown(md, 'T', 't.md');
    expect(sections.length).toBeLessThanOrEqual(MAX_SECTIONS_PER_PAGE);
    expect(warn).not.toHaveBeenCalled();
    const all = sections.map((section) => section.text).join('\n');
    expect(all).toContain(`## R${count - 1}`);
  });

  it('keeps the opening and the ending of a page too big to fit and logs the cut', () => {
    const count = MAX_SECTIONS_PER_PAGE * 3;
    const md = Array.from(
      { length: count },
      (_, at) => `## H${at}\n${prose(MAX_SECTION_CHARS - 100, `h${at}`)}`
    ).join('\n');
    const sections = sectionizeMarkdown(md, 'T', 'big.md', 'drive-doc');
    expect(sections).toHaveLength(MAX_SECTIONS_PER_PAGE);
    expect(sections[0].text).toContain('## H0');
    expect(sections[sections.length - 1].text.endsWith(`h${count - 1}`)).toBe(
      true
    );
    expect(warn).toHaveBeenCalledWith(
      '[drive-doc] page exceeded the section ceiling: truncated',
      expect.objectContaining({ path: 'big.md', kept: MAX_SECTIONS_PER_PAGE })
    );
  });

  it('bounds the title it prefixes', () => {
    const title = 't'.repeat(MAX_TITLE_CHARS + 50);
    const [section] = sectionizeMarkdown('body', title, 'x.md');
    expect(
      section.text.startsWith(`# ${'t'.repeat(MAX_TITLE_CHARS)}\n\n`)
    ).toBe(true);
  });
});

describe('sectionizeNodes', () => {
  it('treats an empty heading as an unnamed section', () => {
    const sections = sectionizeNodes(
      [
        { heading: 1, text: '' },
        { heading: null, text: 'body' },
      ],
      'T',
      { logLabel: 'notion', logContext: { pageId: 'p1' } }
    );
    expect(sections).toEqual([
      expect.objectContaining({ heading: null, text: '# T\n\nbody' }),
    ]);
  });
});

describe('withoutHarborLines', () => {
  it('drops the lines Harbor writes and keeps the repo rules', () => {
    const md = [
      '- Use pnpm.',
      '- Team documents are in `.claude/docs/` and are kept fresh.',
      'Before work, search Harbor with `harbor_get_knowledge`.',
      '- Docs live in docs/.',
    ].join('\n');
    expect(withoutHarborLines(md)).toBe('- Use pnpm.\n- Docs live in docs/.');
  });
});

describe('sectionizeRulesFile', () => {
  it('returns nothing for an empty rules file', () => {
    expect(sectionizeRulesFile('', 'CLAUDE.md', 'CLAUDE.md')).toEqual({
      sections: [],
      rulesRead: 0,
      rulesNotRead: 0,
    });
  });

  it('packs rules six to a section and repeats the topic heading', () => {
    const rules = Array.from(
      { length: RULES_PER_SECTION + 2 },
      (_, at) => `- Rule number ${at} is a real rule.`
    );
    const md = ['## TypeScript', ...rules].join('\n');
    const result = sectionizeRulesFile(md, 'CLAUDE.md', 'CLAUDE.md');
    expect(result.rulesRead).toBe(RULES_PER_SECTION + 2);
    expect(result.rulesNotRead).toBe(0);
    expect(result.sections).toHaveLength(2);
    expect(result.sections[0].heading).toBe('TypeScript');
    expect(result.sections[1].heading).toBe('TypeScript');
    // The second section does not open with the heading, so it is prefixed.
    expect(result.sections[1].text).toContain(
      '## TypeScript\n\n- Rule number 6'
    );
  });

  it('keeps sub-bullets and fenced snippets with their rule', () => {
    const md = [
      '- Never use any.',
      '  - prefer unknown',
      '  - or generics',
      '- Run checks:',
      '```sh',
      '# not a heading',
      '- not a rule',
      '```',
    ].join('\n');
    const result = sectionizeRulesFile(md, 'R', 'r.md');
    expect(result.rulesRead).toBe(2);
  });

  it('folds a bare heading into the rule after it', () => {
    const md = '## Git\n\n- Commit small.\n\n## Empty\n';
    const result = sectionizeRulesFile(md, 'R', 'r.md');
    expect(result.rulesRead).toBe(1);
    expect(result.sections[0].text).toContain('## Git');
    expect(result.sections[0].text).toContain('## Empty');
  });

  it('keeps a file of only headings as one unit', () => {
    const result = sectionizeRulesFile('# A\n## B', 'R', 'r.md');
    expect(result.rulesRead).toBe(1);
    expect(result.sections).toHaveLength(1);
  });

  it('cuts rules past the ceiling, counts them and logs it', () => {
    const total = MAX_RULES_SECTIONS * RULES_PER_SECTION + 5;
    const md = Array.from(
      { length: total },
      (_, at) => `- Rule ${at} applies.`
    ).join('\n');
    const result = sectionizeRulesFile(md, 'R', 'AGENTS.md', 'gitlab-rules');
    expect(result.sections).toHaveLength(MAX_RULES_SECTIONS);
    expect(result.rulesRead).toBe(MAX_RULES_SECTIONS * RULES_PER_SECTION);
    expect(result.rulesNotRead).toBe(5);
    expect(warn).toHaveBeenCalledWith(
      '[gitlab-rules] rules file exceeded the rules ceiling, the rest was not read',
      expect.objectContaining({ path: 'AGENTS.md', rulesNotRead: 5 })
    );
  });

  it('splits a section of huge rules into calls and counts the rules once', () => {
    const md = Array.from(
      { length: 3 },
      (_, at) => `- ${prose(MAX_SECTION_CHARS / 2, `big${at}`)}`
    ).join('\n');
    const result = sectionizeRulesFile(md, 'R', 'r.md');
    expect(result.sections.length).toBeGreaterThan(1);
    expect(result.rulesRead).toBe(3);
    expect(result.rulesNotRead).toBe(0);
  });

  it('is what sectionizeRules returns as sections', () => {
    const md = '- Always write tests first.';
    expect(sectionizeRules(md, 'R', 'r.md')).toEqual(
      sectionizeRulesFile(md, 'R', 'r.md').sections
    );
  });
});

describe('rulesFileVerbatim', () => {
  it('files each rule as one line with its topic first and bold removed', () => {
    const md = [
      '# Project',
      '## Testing',
      '- Run **pnpm test** before',
      '  every push to main.',
      '',
      '> Quoted rules keep their words',
      '> across lines too.',
    ].join('\n');
    const { rules, rulesNotRead } = rulesFileVerbatim(md);
    expect(rulesNotRead).toBe(0);
    expect(rules.map((rule) => rule.text)).toEqual([
      'Testing: Run pnpm test before every push to main.',
      'Testing: Quoted rules keep their words across lines too.',
    ]);
    expect(rules[0].quote).toContain('## Testing');
  });

  it('strips a numbered heading prefix from the topic', () => {
    const { rules } = rulesFileVerbatim(
      '## 2. Style\n- Prefer named exports always.'
    );
    expect(rules[0].text).toBe('Style: Prefer named exports always.');
  });

  it('skips rules too short to carry meaning', () => {
    const { rules } = rulesFileVerbatim(
      '- TODO\n- See below\n- Use early returns always.'
    );
    expect(rules.map((rule) => rule.text)).toEqual([
      'Use early returns always.',
    ]);
  });

  it('reports how many rules sit past the ceiling', () => {
    const total = MAX_RULES_SECTIONS * RULES_PER_SECTION + 3;
    const md = Array.from(
      { length: total },
      (_, at) => `- Rule ${at} is a long enough rule.`
    ).join('\n');
    const { rules, rulesNotRead } = rulesFileVerbatim(md);
    expect(rules).toHaveLength(MAX_RULES_SECTIONS * RULES_PER_SECTION);
    expect(rulesNotRead).toBe(3);
  });
});
