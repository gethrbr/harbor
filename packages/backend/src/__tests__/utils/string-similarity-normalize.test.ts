import {
  levenshteinSimilarity,
  normalize,
} from '@/lib/utils/string-similarity';

const similarity = (a: string, b: string): number =>
  levenshteinSimilarity(normalize(a), normalize(b));

describe('normalize', () => {
  it('scores two unrelated Hebrew rules as different', () => {
    expect(
      similarity(
        'כל הודעת וובהוק חייבת להיות אידמפוטנטית לפי מזהה האירוע',
        'התמחור נקבע במודול התמחור בלבד ולא בצד הלקוח'
      )
    ).toBeLessThan(0.8);
  });

  it('still scores the same Hebrew rule, re-punctuated, as a duplicate', () => {
    expect(
      similarity(
        'אל תמזגו לענף הראשי ביום שישי.',
        'אל תמזגו לענף הראשי ביום שישי!'
      )
    ).toBe(1);
  });

  it('keeps CJK, Cyrillic and combining marks', () => {
    expect(normalize('部署は月曜日だけ。')).toBe('部署は月曜日だけ');
    expect(normalize('Деплой только по понедельникам!')).toBe(
      'деплой только по понедельникам'
    );
    expect(normalize('नमस्ते')).toBe('नमस्ते');
  });

  it('normalises ASCII to lowercase words with the punctuation dropped', () => {
    expect(normalize('  Never merge to main on Fridays!  ')).toBe(
      'never merge to main on fridays'
    );
    expect(normalize('Use `pnpm`, not npm (v9+).')).toBe('use pnpm not npm v9');
  });
});
