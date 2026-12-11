/**
 * What a capture may carry as evidence, and when a rule keeps the person's
 * weight because it says what the person said: the shape checks on the
 * evidence, the fuzzy "captured as stated" match with its negation and
 * direction guards, and the remembered fingerprints that attest a quote.
 */
import {
  readCaptureEvidence,
  readStoredEvidence,
} from '@/lib/kg/capture-evidence';
import {
  __resetStatedLinesForTests,
  attestStatedBy,
  capturedAsStated,
  capturedWithinStated,
  rememberStatedLines,
  statedLineHash,
  statedLineWords,
  wasStated,
} from '@/lib/kg/stated-by';

const OWNER = { workspaceId: 'ws-1', userId: 'user-1' };

describe('readCaptureEvidence', () => {
  it('answers undefined for nothing, and for evidence that trims to nothing', () => {
    expect(readCaptureEvidence(undefined)).toBeUndefined();
    expect(readCaptureEvidence(null)).toBeUndefined();
    expect(
      readCaptureEvidence({ files: ['  '], statedBy: ' ' })
    ).toBeUndefined();
  });

  it('keeps trimmed entries of each field', () => {
    expect(
      readCaptureEvidence({
        files: [' src/app.ts ', ''],
        snippets: ['const x = 1;'],
        atomIds: ['atom-1'],
        statedBy: '  use pnpm  ',
      })
    ).toEqual({
      files: ['src/app.ts'],
      snippets: ['const x = 1;'],
      atomIds: ['atom-1'],
      statedBy: 'use pnpm',
    });
  });

  it.each([
    ['an array', [], 'evidence must be an object'],
    ['a string', 'x', 'evidence must be an object'],
    [
      'a field that is not an array',
      { files: 'a.ts' },
      'evidence.files must be an array of strings',
    ],
    [
      'an entry that is not a string',
      { atomIds: [1] },
      'evidence.atomIds must be an array of strings',
    ],
    [
      'too many entries',
      { snippets: ['a', 'b', 'c', 'd', 'e', 'f'] },
      'evidence.snippets accepts at most 5 entries',
    ],
    [
      'an entry too long',
      { files: ['x'.repeat(1001)] },
      'evidence.files entries are limited to 1000 characters',
    ],
    [
      'a statedBy that is not a string',
      { statedBy: 3 },
      'evidence.statedBy must be a string',
    ],
    [
      'a statedBy too long',
      { statedBy: 'x'.repeat(2001) },
      'evidence.statedBy is limited to 2000 characters',
    ],
  ])('refuses %s with a 400', (_label, value, message) => {
    expect(() => readCaptureEvidence(value)).toThrow(
      expect.objectContaining({
        statusCode: 400,
        message: expect.stringContaining(message),
      })
    );
  });
});

describe('readStoredEvidence', () => {
  it('reads what it can from a stored row and drops the rest', () => {
    expect(
      readStoredEvidence({
        files: ['a.ts', 3, ''],
        snippets: 'not a list',
        statedBy: 'said it',
      })
    ).toEqual({
      files: ['a.ts'],
      statedBy: 'said it',
    });
    expect(readStoredEvidence({ statedBy: ' ' })).toBeNull();
    expect(readStoredEvidence([])).toBeNull();
    expect(readStoredEvidence(null)).toBeNull();
  });
});

describe('capturedAsStated', () => {
  it('matches a rule that says what the person said in other words', () => {
    expect(
      capturedAsStated(
        'Always use pnpm for installing packages',
        'use pnpm when installing packages'
      )
    ).toBe(true);
  });

  it('matches when the person answered the agent with a leading "no"', () => {
    expect(
      capturedAsStated(
        'Run the migrations with the deploy script',
        'No, run the migrations with the deploy script'
      )
    ).toBe(true);
  });

  it('refuses a rule that flips a negation', () => {
    expect(
      capturedAsStated('Commit the lockfile', "Don't commit the lockfile")
    ).toBe(false);
  });

  it('refuses a rule that flips a direction', () => {
    expect(
      capturedAsStated(
        'Run the linter before the tests',
        'Run the linter after the tests'
      )
    ).toBe(false);
  });

  it('refuses a rule that shares too few words, or has none', () => {
    expect(
      capturedAsStated(
        'Deploy on Tuesdays',
        'Write tests for every handler in the backend'
      )
    ).toBe(false);
    expect(capturedAsStated('the and', 'use pnpm')).toBe(false);
  });
});

describe('capturedWithinStated', () => {
  it('holds only when the rule is a run of the words the person said', () => {
    expect(capturedWithinStated('use pnpm', 'use pnpm')).toBe(true);
    expect(capturedWithinStated('pnpm use', 'use pnpm')).toBe(false);
    expect(capturedWithinStated('Deploy on Tuesdays', 'use pnpm')).toBe(false);
  });
});

describe('stated line fingerprints', () => {
  beforeEach(() => {
    __resetStatedLinesForTests();
  });

  it('folds case, accents and punctuation before hashing', () => {
    expect(statedLineWords('Café, USE pnpm!')).toBe('cafe use pnpm');
    expect(statedLineHash('Use pnpm!')).toBe(statedLineHash('use   PNPM'));
    expect(statedLineHash('?!')).toBeNull();
  });

  it('remembers a quoted line for its owner only, and ignores a malformed hash', async () => {
    const hash = statedLineHash('use pnpm') as string;
    await rememberStatedLines(OWNER, [hash, 'not-a-hash']);

    expect(await wasStated(OWNER, 'Use pnpm.')).toBe(true);
    expect(
      await wasStated({ ...OWNER, userId: 'someone-else' }, 'use pnpm')
    ).toBe(false);
    expect(await wasStated(OWNER, '...')).toBe(false);
  });

  it('forgets a line once its day has passed', async () => {
    const realNow = Date.now;
    const start = realNow();
    try {
      Date.now = () => start;
      await rememberStatedLines(OWNER, [
        statedLineHash('ship on fridays') as string,
      ]);
      Date.now = () => start + 25 * 60 * 60 * 1000;

      expect(await wasStated(OWNER, 'ship on fridays')).toBe(false);
    } finally {
      Date.now = realNow;
    }
  });
});

describe('attestStatedBy', () => {
  beforeEach(() => {
    __resetStatedLinesForTests();
  });

  it('leaves evidence with no quote alone', async () => {
    expect(await attestStatedBy(undefined, OWNER)).toEqual({
      evidence: undefined,
      check: null,
    });
    expect(await attestStatedBy({ files: ['a.ts'] }, OWNER)).toEqual({
      evidence: { files: ['a.ts'] },
      check: null,
    });
  });

  it('attests a quote the person was seen to say', async () => {
    await rememberStatedLines(OWNER, [statedLineHash('use pnpm') as string]);

    const result = await attestStatedBy({ statedBy: 'use pnpm' }, OWNER);

    expect(result).toEqual({
      evidence: { statedBy: 'use pnpm' },
      check: 'attested',
    });
  });

  it('moves an unseen quote to the snippets, when there is room', async () => {
    expect(await attestStatedBy({ statedBy: 'use pnpm' }, OWNER)).toEqual({
      evidence: { snippets: ['use pnpm'] },
      check: 'unattested',
    });

    const full = { snippets: ['1', '2', '3', '4', '5'], statedBy: 'use pnpm' };
    expect(await attestStatedBy(full, OWNER)).toEqual({
      evidence: { snippets: ['1', '2', '3', '4', '5'] },
      check: 'unattested',
    });
  });
});
