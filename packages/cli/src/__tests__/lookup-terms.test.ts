/**
 * What a search command gives the lookup
 * channel, and the local limits that keep it quiet. Runs the BUILT module.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  LOOKUP_LIMITS,
  claimLookup,
  lookupTermsFromCommand,
  noteLookup,
  patternFromSearchArgv,
  termStillRare,
  termsFromPattern,
  // @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
  // test exercises the built hook module itself.
} from '../../hooks/_lookup.mjs';

const CWD = '/tmp';

describe('lookup terms · what a search command asks for', () => {
  it('reads the identifier a grep-family search looks for', () => {
    expect(lookupTermsFromCommand('rg -n "PLAN_COST_CEILING" packages/', CWD)).toEqual([
      'PLAN_COST_CEILING',
    ]);
    expect(lookupTermsFromCommand('grep -rn claimFiredKey packages/cli/src | head -20', CWD)).toEqual([
      'claimFiredKey',
    ]);
    expect(lookupTermsFromCommand('git grep -n toolContext -- packages/backend', CWD)).toEqual([
      'toolContext',
    ]);
    expect(lookupTermsFromCommand('rg -e sessionOrdinalAssigner -e noteToolLookup src', CWD)).toEqual([
      'sessionOrdinalAssigner',
      'noteToolLookup',
    ]);
    expect(lookupTermsFromCommand('rg "claimFiredKey|noteToolLookup" src', CWD)).toEqual([
      'claimFiredKey',
      'noteToolLookup',
    ]);
    expect(lookupTermsFromCommand('rg "\\bkg_atoms\\b" packages', CWD)).toEqual(['kg_atoms']);
  });

  it('ignores a grep used as a pipe filter, a non-search command and plain words', () => {
    expect(lookupTermsFromCommand('git status | grep modified', CWD)).toEqual([]);
    expect(lookupTermsFromCommand('cat package.json | grep -i PLAN_COST_CEILING', CWD)).toEqual([]);
    expect(lookupTermsFromCommand('npm test', CWD)).toEqual([]);
    expect(lookupTermsFromCommand('grep -r harbor src', CWD)).toEqual([]);
    expect(lookupTermsFromCommand('rg -e foo -e "bar baz" --type ts', CWD)).toEqual([]);
    expect(lookupTermsFromCommand('rg --type ts -A 3 TODO src', CWD)).toEqual([]);
  });

  it('never lets a secret-shaped token travel', () => {
    expect(termsFromPattern('AKIAIOSFODNN7EXAMPLE_KEY')).toEqual([]);
    expect(termsFromPattern('ghp_abcDEF123456789_tokenValue')).toEqual([]);
    expect(termsFromPattern('deadbeefdeadbeefdeadbeefdeadbeef_v2')).toEqual([]);
    expect(termsFromPattern('sk-live_abcdefghijklmnop')).toEqual([]);
  });

  it('caps the terms and keeps the pattern order', () => {
    const terms = termsFromPattern('aa_bb|cc_dd|ee_ff|gg_hh');
    expect(terms).toEqual(['aa_bb', 'cc_dd', 'ee_ff']);
    expect(terms).toHaveLength(LOOKUP_LIMITS.MAX_TERMS_PER_LOOKUP);
  });

  it('reads the pattern past value flags and honours --', () => {
    expect(patternFromSearchArgv('rg', ['-g', '*.ts', '-C', '2', 'my_name', 'src'])).toBe('my_name');
    expect(patternFromSearchArgv('grep', ['-rn', '--include=*.ts', 'my_name', '.'])).toBe('my_name');
    expect(patternFromSearchArgv('grep', ['-n', 'my_name'])).toBeNull();
    expect(patternFromSearchArgv('rg', ['--', '-my_name'])).toBe('-my_name');
  });

  it("reads grep's switches as switches, and rg's same letters as values", () => {
    expect(patternFromSearchArgv('grep', ['-r', 'PLAN_COST_CEILING', 'src'])).toBe('PLAN_COST_CEILING');
    expect(patternFromSearchArgv('grep', ['-E', 'PLAN_COST_CEILING|claimFiredKey', '-r', '.'])).toBe(
      'PLAN_COST_CEILING|claimFiredKey',
    );
    expect(patternFromSearchArgv('grep', ['-T', 'claimFiredKey', '-r', 'src'])).toBe('claimFiredKey');
    expect(patternFromSearchArgv('grep', ['-rn', 'claimFiredKey', '.'])).toBe('claimFiredKey');
    expect(patternFromSearchArgv('grep', ['-e', 'claimFiredKey', '-r', 'src'])).toBe('claimFiredKey');
    expect(patternFromSearchArgv('grep', ['-rne', 'claimFiredKey', 'src'])).toBe('claimFiredKey');
    expect(patternFromSearchArgv('grep', ['-A', '3', 'claimFiredKey', 'file.ts'])).toBe('claimFiredKey');
    expect(patternFromSearchArgv('grep', ['-rA3', 'claimFiredKey', 'src'])).toBe('claimFiredKey');
    expect(patternFromSearchArgv('grep', ['--color', 'claimFiredKey', '-r', 'src'])).toBe('claimFiredKey');
    expect(patternFromSearchArgv('rg', ['-T', 'js', 'claimFiredKey'])).toBe('claimFiredKey');
    expect(patternFromSearchArgv('rg', ['claimFiredKey'])).toBe('claimFiredKey');
    expect(patternFromSearchArgv('rg', ['--color', 'never', '-E', 'utf8', 'claimFiredKey'])).toBe(
      'claimFiredKey',
    );
    expect(lookupTermsFromCommand('grep -r PLAN_COST_CEILING src', CWD)).toEqual(['PLAN_COST_CEILING']);
    expect(lookupTermsFromCommand('git grep -E "claimFiredKey|noteToolLookup"', CWD)).toEqual([
      'claimFiredKey',
      'noteToolLookup',
    ]);
  });
});

describe('lookup terms · the local limits', () => {
  let home = '';
  const saved = process.env.HARBOR_HOME;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'harbor-lookup-home-'));
    process.env.HARBOR_HOME = home;
  });

  afterEach(async () => {
    if (saved === undefined) delete process.env.HARBOR_HOME;
    else process.env.HARBOR_HOME = saved;
    await rm(home, { recursive: true, force: true });
  });

  it('asks a term once per session, at most the session cap, and stops after a run of misses', () => {
    expect(claimLookup('s1', 'alpha_one')).toBe(true);
    expect(claimLookup('s1', 'alpha_one')).toBe(false);
    for (let i = 1; i < LOOKUP_LIMITS.MAX_LOOKUPS_PER_SESSION; i++) {
      expect(claimLookup('s1', `term_${i}`)).toBe(true);
    }
    expect(claimLookup('s1', 'one_too_many')).toBe(false);
    expect(claimLookup('s2', 'alpha_one')).toBe(true);

    for (let i = 0; i < LOOKUP_LIMITS.LOOKUP_MISS_BACKOFF; i++) noteLookup('s3', false);
    expect(claimLookup('s3', 'after_misses')).toBe(false);
    noteLookup('s4', false);
    noteLookup('s4', true);
    expect(claimLookup('s4', 'after_a_hit')).toBe(true);
  });

  it('silences a term once enough distinct sessions have asked for it', () => {
    const n = LOOKUP_LIMITS.STOPLIST_SESSIONS;
    for (let i = 1; i < n; i++) expect(termStillRare('common_name', `s${i}`)).toBe(true);
    expect(termStillRare('common_name', `s${n}`)).toBe(false);
    expect(termStillRare('common_name', 's1')).toBe(false);
    expect(termStillRare('rare_name', 's1')).toBe(true);
  });
});
