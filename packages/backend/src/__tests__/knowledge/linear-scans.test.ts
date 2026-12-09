/**
 * The scans that replaced regexes CodeQL flagged as quadratic (js/polynomial-redos) and the
 * two-row edit distance: same answers as before, and fast on the inputs that were slow.
 */
import { linkedNoteFiles } from '@/knowledge/checks';
import { cutRulesFile } from '@/knowledge/cut';
import { withoutTrailing } from '@/knowledge/text';
import { levenshteinSimilarity } from '@/lib/utils/string-similarity';

describe('withoutTrailing', () => {
  it('drops only the run at the end', () => {
    expect(withoutTrailing('/a/b///', '/')).toBe('/a/b');
    expect(withoutTrailing('/a//b', '/')).toBe('/a//b');
    expect(withoutTrailing('////', '/')).toBe('');
    expect(withoutTrailing('', '/')).toBe('');
  });

  it('is fast on a long run that is not at the end', () => {
    const text = `${'/'.repeat(200_000)}x`;
    const started = Date.now();
    expect(withoutTrailing(text, '/')).toBe(text);
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe('linkedNoteFiles', () => {
  it('reads each note a MEMORY.md line links to', () => {
    expect(
      linkedNoteFiles('- [Never stash](stash.md) - see [Roles](./roles.md#top)')
    ).toEqual(['stash.md', 'roles.md']);
    expect(linkedNoteFiles('- [Spaced]( deploy.md )')).toEqual(['deploy.md']);
  });

  it('skips links that are not a note in the same folder', () => {
    expect(
      linkedNoteFiles(
        '[a](https://x.dev/a.md) [b](sub/b.md) [c](c.txt) [d](#d.md) [e](e.md'
      )
    ).toEqual([]);
  });

  it('is fast on many `](` with no note', () => {
    const line = '](a'.repeat(50_000);
    const started = Date.now();
    expect(linkedNoteFiles(line)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('cutRulesFile keeps the file ending', () => {
  const long = (n: number): string =>
    Array.from(
      { length: n },
      (_, i) => `- Prefer option ${i} for the build cache.`
    ).join('\n');

  it('ends with one newline when the file did', () => {
    const text = `# Rules\n\nOpening.\n\n## Style\n${long(12)}\n\n\n`;
    expect(cutRulesFile(text).after.endsWith('\n')).toBe(true);
    expect(cutRulesFile(text).after.endsWith('\n\n')).toBe(false);
  });

  it('ends without a newline when the file did', () => {
    const text = `# Rules\n\nOpening.\n\n## Style\n${long(12)}`;
    expect(cutRulesFile(text).after.endsWith('\n')).toBe(false);
  });
});

describe('levenshteinSimilarity in two rows', () => {
  it('gives the textbook distances', () => {
    expect(levenshteinSimilarity('kitten', 'sitting')).toBeCloseTo(1 - 3 / 7);
    expect(levenshteinSimilarity('', 'abc')).toBe(0);
    expect(levenshteinSimilarity('abc', 'abc')).toBe(1);
    expect(levenshteinSimilarity('flaw', 'lawn')).toBeCloseTo(1 - 2 / 4);
  });

  it('compares two long texts without a table of every pair', () => {
    const a = 'a'.repeat(5_000);
    const b = 'b'.repeat(5_000);
    expect(levenshteinSimilarity(a, b)).toBe(0);
  });
});
