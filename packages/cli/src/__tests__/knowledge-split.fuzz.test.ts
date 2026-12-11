// Property tests for the readers of rules and memory files (CLAUDE.md, AGENTS.md, memory
// notes, SKILL.md frontmatter). These files come from any repo the person clones, so the
// readers must take any text without throwing, answer the same every time, and keep the
// shape their callers rely on: normalized text, real line numbers, file order.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { readFrontmatter } from '../context-budget.js';
import { MEMORY_TYPES } from '../knowledge/contract.js';
import { itemId, noteMemoryType, normalizeText, splitRules, type SplitRule } from '../knowledge/split.js';

/** One line of markdown, built from the pieces the splitter treats specially. */
const markdownLine: fc.Arbitrary<string> = fc
  .array(
    fc.oneof(
      fc.constantFrom(
        '- ',
        '* ',
        '1. ',
        '  - ',
        '- [ ] ',
        '# ',
        '## ',
        '#',
        '> ',
        '|',
        ' | ',
        '|---|',
        '---',
        '***',
        '```',
        '~~~',
        '````',
        '<!--',
        '-->',
        '@docs/a.md',
        '[a](b.md)',
        '[[slug]]',
        'type: feedback',
        'description: x',
        ' ',
        '\t',
        '\r'
      ),
      fc.stringMatching(/^[A-Za-z0-9 .,:'"`]{1,12}$/),
      fc.string({ maxLength: 6 })
    ),
    { maxLength: 6 }
  )
  .map((parts) => parts.join(''));

const markdown: fc.Arbitrary<string> = fc.array(markdownLine, { maxLength: 30 }).map((lines) => lines.join('\n'));

/** A line inside a fence that does not close it. */
const codeLine: fc.Arbitrary<string> = markdownLine.filter((line) => !/^\s*(`{3,}|~{3,})/.test(line));

/** A frontmatter line that does not end the block. */
const yamlLine: fc.Arbitrary<string> = markdownLine.filter((line) => line.trim() !== '---' && !line.includes('\r'));

/** The rules again with every line number moved down by `by`. */
const shifted = (rules: readonly SplitRule[], by: number): SplitRule[] =>
  rules.map((rule) => ({
    ...rule,
    line: rule.line + by,
    ...(rule.endLine === undefined ? {} : { endLine: rule.endLine + by }),
  }));

describe('splitRules: any text', () => {
  it('never throws, and gives the same answer twice', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), markdown), (text) => {
        expect(splitRules(text)).toEqual(splitRules(text));
        expect(splitRules(text, { skipLinkRows: true })).toEqual(splitRules(text, { skipLinkRows: true }));
      })
    );
  });

  it('gives normalized text on real lines, in file order', () => {
    fc.assert(
      fc.property(markdown, (text) => {
        const lineCount = text.replace(/\r\n?/g, '\n').split('\n').length;
        let previous = 0;
        for (const rule of splitRules(text)) {
          expect(rule.text).not.toBe('');
          expect(rule.text).toBe(normalizeText(rule.text));
          expect(rule.line).toBeGreaterThan(previous);
          expect(rule.line).toBeLessThanOrEqual(lineCount);
          if (rule.endLine !== undefined) {
            expect(rule.endLine).toBeGreaterThan(rule.line);
            expect(rule.endLine).toBeLessThanOrEqual(lineCount);
          }
          if (rule.heading !== null) expect(rule.heading).toBe(normalizeText(rule.heading));
          previous = rule.endLine ?? rule.line;
        }
      })
    );
  });

  it('reads Windows and old Mac line endings as Unix ones', () => {
    fc.assert(
      fc.property(fc.array(markdownLine.map((line) => line.replace(/\r/g, '')), { maxLength: 20 }), (lines) => {
        const unix = splitRules(lines.join('\n'));
        expect(splitRules(lines.join('\r\n'))).toEqual(unix);
        expect(splitRules(lines.join('\r'))).toEqual(unix);
      })
    );
  });

  it('finds no rule in a fenced code block: one before the file moves the rules down only', () => {
    fc.assert(
      fc.property(
        markdown,
        fc.constantFrom('```', '~~~', '````'),
        fc.array(codeLine, { maxLength: 8 }),
        (text, fence, code) => {
          fc.pre(text.replace(/\r\n?/g, '\n').split('\n')[0]?.trim() !== '---');
          const block = [fence, ...code.map((line) => line.replace(/\r/g, '')), fence];
          expect(splitRules(`${block.join('\n')}\n${text}`)).toEqual(shifted(splitRules(text), block.length));
        }
      )
    );
  });

  it('finds no rule in frontmatter: adding it moves the rules down only', () => {
    fc.assert(
      fc.property(markdown, fc.array(yamlLine, { maxLength: 8 }), (text, yaml) => {
        fc.pre(text.replace(/\r\n?/g, '\n').split('\n')[0]?.trim() !== '---');
        const front = ['---', ...yaml, '---'];
        expect(splitRules(`${front.join('\n')}\n${text}`)).toEqual(shifted(splitRules(text), front.length));
      })
    );
  });
});

describe('noteMemoryType: the frontmatter type: line', () => {
  it('reads back any known kind, however it is cased or quoted', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...MEMORY_TYPES),
        fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }),
        fc.constantFrom('', '"', "'"),
        fc.constantFrom('', '  ', 'metadata:\n  '),
        fc.array(yamlLine.filter((line) => !/^\s*type:/.test(line)), { maxLength: 4 }),
        (kind, upper, quote, indent, others) => {
          const cased = [...kind].map((c, at) => (upper[at] === true ? c.toUpperCase() : c)).join('');
          const note = ['---', ...others, `${indent}type: ${quote}${cased}${quote}`, '---', '', 'Body'].join('\n');
          expect(noteMemoryType(note)).toBe(kind);
        }
      )
    );
  });

  it('never throws, and answers null or a known kind', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), markdown, markdown.map((text) => `---\n${text}`)), (text) => {
        const kind = noteMemoryType(text);
        expect(kind === null || (MEMORY_TYPES as readonly string[]).includes(kind)).toBe(true);
      })
    );
  });
});

describe('itemId: the id of a rule', () => {
  it('is 40 hex characters, and blind to case and to blank runs', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 20 }),
        fc.array(fc.tuple(fc.stringMatching(/^[A-Za-z0-9]{1,6}$/), fc.stringMatching(/^[ \t\n]{1,3}$/)), {
          minLength: 1,
          maxLength: 6,
        }),
        (path, words) => {
          const spaced = words.map(([word, gap]) => `${word}${gap}`).join('');
          const plain = words.map(([word]) => word).join(' ');
          expect(itemId(path, spaced)).toMatch(/^[0-9a-f]{40}$/);
          expect(itemId(path, spaced)).toBe(itemId(path, plain.toLowerCase()));
          expect(itemId(path, ` ${plain.toUpperCase()} `)).toBe(itemId(path, plain));
        }
      )
    );
  });

  it('a second copy of the same text gets its own id', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 20 }), fc.string({ maxLength: 40 }), fc.integer({ min: 2, max: 50 }), (path, text, n) => {
        expect(itemId(path, text, n)).not.toBe(itemId(path, text, 1));
      })
    );
  });
});

describe('readFrontmatter: a SKILL.md name and description', () => {
  it('never throws on any text', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), markdown, markdown.map((text) => `---\n${text}`)), (text) => {
        const read = readFrontmatter(text);
        expect(typeof read.name).toBe('string');
        expect(typeof read.description).toBe('string');
      })
    );
  });

  it('reads a description back whether it is written plain, single-quoted or double-quoted', () => {
    const descriptionText = fc
      .array(fc.oneof(fc.constantFrom("'", '"', '\\', ':', '#', ' '), fc.stringMatching(/^[A-Za-z0-9]{1,6}$/)), {
        minLength: 1,
        maxLength: 12,
      })
      .map((parts) => parts.join('').trim())
      .filter((text) => text !== '');
    fc.assert(
      fc.property(descriptionText, fc.constantFrom('double', 'single'), (description, style) => {
        const written =
          style === 'double' ? JSON.stringify(description) : `'${description.replace(/'/g, "''")}'`;
        const read = readFrontmatter(`---\nname: a-skill\ndescription: ${written}\n---\nBody\n`);
        expect(read).toEqual({ name: 'a-skill', description });
      })
    );
  });
});
