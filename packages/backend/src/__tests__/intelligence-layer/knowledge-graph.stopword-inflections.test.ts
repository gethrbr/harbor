import {
  defaultTokenize,
  stripTrailingDigits,
} from '@/services/knowledge-graph.service';

// Same submodule import the service uses: `natural`'s umbrella entry pulls in
// afinn-165 (ESM), which Jest cannot transform.
/* eslint-disable @typescript-eslint/no-require-imports */
const PorterStemmer: {
  stem: (word: string) => string;
} = require('natural/lib/natural/stemmers/porter_stemmer');
/* eslint-enable @typescript-eslint/no-require-imports */

/** The private `stemmedTokenize` of the service, which is what gates read. */
const stemmedTokenize = (text: string): string[] =>
  defaultTokenize(text)
    .map((t) => PorterStemmer.stem(stripTrailingDigits(t)))
    .filter(Boolean);

describe('stopword list vs the stemmer', () => {
  // Forms measured leaking over all 1,494 recorded `session_retrieval_logs`
  // rows, paired with the listed word each one stems into.
  const LEAKED: ReadonlyArray<readonly [string, string]> = [
    ['says', 'say'],
    ['saying', 'say'],
    ['works', 'work'],
    ['working', 'work'],
    ['worked', 'work'],
    ['needs', 'need'],
    ['needed', 'need'],
    ['needing', 'need'],
    ['gets', 'get'],
    ['getting', 'get'],
    ['makes', 'make'],
    ['making', 'make'],
    ['takes', 'take'],
    ['comes', 'come'],
    ['coming', 'come'],
    ['having', 'have'],
    ['doing', 'do'],
    ['trying', 'try'],
    ['thinking', 'think'],
    ['lets', 'let'],
    ['thats', 'that'],
    ['owns', 'own'],
    ['backs', 'back'],
    ['backed', 'back'],
    ['ones', 'one'],
    ['yours', 'your'],
  ];

  it.each(LEAKED)(
    '%s is stopworded, because its base %s already is',
    (inflection, base) => {
      expect(defaultTokenize(base)).toEqual([]);
      expect(defaultTokenize(inflection)).toEqual([]);
    }
  );

  it.each(['settings', 'setting', 'sets'])(
    '%s SURVIVES, even though it stems into the stopword `set`',
    (form) => {
      expect(defaultTokenize('set')).toEqual([]);
      expect(defaultTokenize(form)).toEqual([form]);
    }
  );

  it('the live turn no longer offers `sai` as a query term', () => {
    const terms = stemmedTokenize(
      'i think we both know its a bad feature and not what make someone saying wiw i need harbor'
    );
    expect(terms).not.toContain('sai');
    expect(
      stemmedTokenize('Customer-facing copy says "source", never "connector"')
    ).not.toContain('sai');
  });

  it('the owned residual: `thanks that worked` keeps no answerable term', () => {
    expect(stemmedTokenize('thanks that worked')).toEqual(['thank']);
  });
});
