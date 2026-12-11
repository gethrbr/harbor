// The lookup channel (`hooks/_lookup.mjs`): which names a search command asks Harbor about,
// and the local limits that keep it quiet. Imported in process from the hook source; the
// state lives under a temporary `HARBOR_HOME` read at call time.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LOOKUP_LIMITS,
  claimLookup,
  lookupTermsFromCommand,
  noteLookup,
  patternFromSearchArgv,
  termStillRare,
  termsFromPattern,
} from '../hooks/_lookup.mjs';

const CWD = '/repo';

describe('termsFromPattern', () => {
  it('keeps identifier-shaped names: snake, dotted, camel and KEY-LIKE constants', () => {
    expect(termsFromPattern('MAX_RETRY_COUNT')).toEqual(['MAX_RETRY_COUNT']);
    expect(termsFromPattern('config.apiBase')).toEqual(['config.apiBase']);
    expect(termsFromPattern('noteToolLookup')).toEqual(['noteToolLookup']);
    expect(termsFromPattern('HTTP-2XX')).toEqual(['HTTP-2XX']);
  });

  it('drops plain words, short and long tokens, and secret shapes', () => {
    expect(termsFromPattern('harbor')).toEqual([]);
    expect(termsFromPattern('a_b')).toEqual([]);
    expect(termsFromPattern(`x_${'a'.repeat(70)}`)).toEqual([]);
    expect(termsFromPattern('ghp_tokenLikeValue')).toEqual([]);
    expect(termsFromPattern('eyJhbGciOiJIUzI1NiJ9_payload')).toEqual([]);
  });

  it('reads each arm of an alternation and strips regex syntax', () => {
    expect(termsFromPattern('^(fooBar|baz_qux)\\s*=')).toEqual(['fooBar', 'baz_qux']);
    expect(termsFromPattern('(?:readUsableAuth)\\(')).toEqual([]);
    expect(termsFromPattern('readUsableAuth\\(')).toEqual(['readUsableAuth']);
  });

  it('stops at three terms', () => {
    expect(termsFromPattern('aaBb|ccDd|eeFf|ggHh')).toEqual(['aaBb', 'ccDd', 'eeFf']);
  });

  it('reads nothing from an empty, oversized or non-string pattern', () => {
    expect(termsFromPattern('')).toEqual([]);
    expect(termsFromPattern('fooBar'.repeat(80))).toEqual([]);
    expect(termsFromPattern(undefined)).toEqual([]);
  });
});

describe('patternFromSearchArgv', () => {
  it('takes the first positional of a file search', () => {
    expect(patternFromSearchArgv('rg', ['-n', 'fooBar', 'src'])).toBe('fooBar');
    expect(patternFromSearchArgv('grep', ['-rn', 'fooBar', '.'])).toBe('fooBar');
  });

  it('joins every -e and --regexp value', () => {
    expect(patternFromSearchArgv('rg', ['-e', 'a', '--regexp=b', '--regexp', 'c', 'src'])).toBe('a|b|c');
    expect(patternFromSearchArgv('grep', ['-rne', 'x', 'src'])).toBe('x');
  });

  it('skips the values of flags that take one, per program', () => {
    expect(patternFromSearchArgv('rg', ['--type', 'ts', '-A', '3', 'name', 'src'])).toBe('name');
    expect(patternFromSearchArgv('rg', ['--color', 'never', 'name'])).toBe('name');
    expect(patternFromSearchArgv('grep', ['--color', 'name', 'src'])).toBe('name');
    expect(patternFromSearchArgv('rg', ['-T', 'js', 'name'])).toBe('name');
    expect(patternFromSearchArgv('grep', ['-r', '-T', 'name', 'src'])).toBe('name');
    expect(patternFromSearchArgv('ag', ['-G', 'ts$', 'name'])).toBe('name');
    expect(patternFromSearchArgv('unknown', ['-m', '1', 'name', 'f'])).toBe('name');
  });

  it('reads everything after -- as positional', () => {
    expect(patternFromSearchArgv('rg', ['--', '-dashed', 'src'])).toBe('-dashed');
  });

  it('treats a grep with no path and no recursion as a pipe filter', () => {
    expect(patternFromSearchArgv('grep', ['-i', 'name'])).toBeNull();
    expect(patternFromSearchArgv('rg', ['name'])).toBe('name');
  });

  it('reads a long recursive flag as a file search, as it does -r', () => {
    // `grep --recursive name` searches the folder it runs in, exactly like `grep -r name`.
    expect(patternFromSearchArgv('grep', ['-r', 'name'])).toBe('name');
    expect(patternFromSearchArgv('grep', ['--recursive', 'name'])).toBe('name');
    expect(patternFromSearchArgv('grep', ['--dereference-recursive', 'name'])).toBe('name');
  });

  it('returns null when there is no pattern', () => {
    expect(patternFromSearchArgv('rg', ['-n'])).toBeNull();
    expect(patternFromSearchArgv('rg', ['-e'])).toBeNull();
  });
});

describe('lookupTermsFromCommand', () => {
  it('finds a search inside a pipeline and through git grep', () => {
    expect(lookupTermsFromCommand('cd src && rg -n fooBarBaz | head -5', CWD)).toEqual(['fooBarBaz']);
    expect(lookupTermsFromCommand('git grep -n api_base -- src', CWD)).toEqual(['api_base']);
  });

  it('drops regex escapes before resolving', () => {
    expect(lookupTermsFromCommand('rg "\\bkg_atoms\\b" src', CWD)).toEqual(['kg_atoms']);
  });

  it('stops at three terms across commands and skips repeats', () => {
    expect(lookupTermsFromCommand('rg aaBb src; rg aaBb src; rg "ccDd|eeFf|ggHh" src', CWD)).toEqual(['aaBb', 'ccDd', 'eeFf']);
  });

  it('reads nothing from a non-search, a pipe filter or a non-string', () => {
    expect(lookupTermsFromCommand('ls fooBar', CWD)).toEqual([]);
    expect(lookupTermsFromCommand('cat f | grep fooBar', CWD)).toEqual([]);
    expect(lookupTermsFromCommand('rg -n', CWD)).toEqual([]);
    expect(lookupTermsFromCommand('', CWD)).toEqual([]);
    expect(lookupTermsFromCommand(null, CWD)).toEqual([]);
  });
});

describe('the local limits', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'harbor-lookup-'));
    vi.stubEnv('HARBOR_HOME', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it(`turns a term into a topic once ${LOOKUP_LIMITS.STOPLIST_SESSIONS} sessions asked for it`, () => {
    const answers = Array.from({ length: LOOKUP_LIMITS.STOPLIST_SESSIONS }, (_, index) => termStillRare('fooBar', `s${index}`));
    expect(answers).toEqual([true, true, true, true, false]);
    expect(termStillRare('fooBar', 's4')).toBe(false);
    expect(termStillRare('otherTerm', 's0')).toBe(true);
  });

  it('counts the same session once', () => {
    expect(termStillRare('fooBar', 'same')).toBe(true);
    expect(termStillRare('fooBar', 'same')).toBe(true);
    const stored = JSON.parse(readFileSync(join(home, 'lookups', 'terms.json'), 'utf8')) as Record<string, string[]>;
    expect(stored.fooBar).toEqual(['same']);
  });

  it('starts over from a damaged stoplist', () => {
    termStillRare('fooBar', 's0');
    writeFileSync(join(home, 'lookups', 'terms.json'), '{not json');
    expect(termStillRare('fooBar', 's1')).toBe(true);
  });

  it('caps the stoplist at 2000 terms, dropping the oldest', () => {
    termStillRare('first', 's');
    const seen: Record<string, string[]> = {};
    for (let index = 0; index < 2000; index += 1) seen[`t${index}`] = ['s'];
    writeFileSync(join(home, 'lookups', 'terms.json'), JSON.stringify({ first: ['s'], ...seen }));
    termStillRare('newest', 's');
    const stored = JSON.parse(readFileSync(join(home, 'lookups', 'terms.json'), 'utf8')) as Record<string, string[]>;
    expect(Object.keys(stored)).toHaveLength(2000);
    expect(stored.first).toBeUndefined();
    expect(stored.t0).toBeUndefined();
    expect(stored.newest).toEqual(['s']);
  });

  it('claims a term once per session', () => {
    expect(claimLookup('s', 'fooBar')).toBe(true);
    expect(claimLookup('s', 'fooBar')).toBe(false);
    expect(claimLookup('other/session', 'fooBar')).toBe(true);
  });

  it(`stops after ${LOOKUP_LIMITS.MAX_LOOKUPS_PER_SESSION} lookups in a session`, () => {
    const claims = Array.from({ length: LOOKUP_LIMITS.MAX_LOOKUPS_PER_SESSION + 1 }, (_, index) => claimLookup('busy', `t${index}`));
    expect(claims.filter(Boolean)).toHaveLength(LOOKUP_LIMITS.MAX_LOOKUPS_PER_SESSION);
    expect(claims.at(-1)).toBe(false);
  });

  it(`suspends after ${LOOKUP_LIMITS.LOOKUP_MISS_BACKOFF} empty answers in a row, and a hit resets the run`, () => {
    for (let index = 0; index < LOOKUP_LIMITS.LOOKUP_MISS_BACKOFF - 1; index += 1) noteLookup('quiet', false);
    noteLookup('quiet', true);
    expect(claimLookup('quiet', 'a')).toBe(true);
    for (let index = 0; index < LOOKUP_LIMITS.LOOKUP_MISS_BACKOFF; index += 1) noteLookup('quiet', false);
    expect(claimLookup('quiet', 'b')).toBe(false);
  });
});
