// `harbor <verb> --help` prints that command's part of the help, and a mistyped
// command names the nearest real one.

import { describe, expect, it } from 'vitest';

import { KNOWN_FLAGS, helpForVerb, mistypedFlag, suggestVerb } from '../help-text.js';
import { LOCAL_USAGE, parseArgs } from '../index.js';

const HELP = `harbor: test

  harbor init            connect your agents
                        (--local signs in here)
  harbor guardrail test [rule]
                        how often each rule would have fired
  harbor guardrails      what stops an agent
  harbor off             pause this repo

Points somewhere.
`;

describe('one command\'s help', () => {
  it('takes the entry and the lines under it', () => {
    expect(helpForVerb(HELP, 'init')).toBe(
      '  harbor init            connect your agents\n                        (--local signs in here)\n'
    );
  });

  it('keeps a command apart from a longer one that starts the same', () => {
    expect(helpForVerb(HELP, 'guardrail')).toContain('guardrail test [rule]');
    expect(helpForVerb(HELP, 'guardrail')).not.toContain('what stops an agent');
    expect(helpForVerb(HELP, 'guardrails')).toBe('  harbor guardrails      what stops an agent\n');
  });

  it('stops at the footer', () => {
    expect(helpForVerb(HELP, 'off')).toBe('  harbor off             pause this repo\n');
  });

  it('is null for a command the help does not list', () => {
    expect(helpForVerb(HELP, 'workspaces')).toBeNull();
  });

  it('is asked for by --help after a command', () => {
    expect(parseArgs(['init', '--help']).flags.helpFor).toBe('init');
    expect(parseArgs(['--help']).flags.helpFor).toBeUndefined();
    expect(parseArgs(['nope', '--help']).flags.helpFor).toBeUndefined();
  });
});

describe('a mistyped command', () => {
  const VERBS = ['init', 'doctor', 'status', 'rules', 'review', 'local', 'uninstall'];

  it('names the command one or two keys away', () => {
    expect(suggestVerb('dctor', VERBS)).toBe('doctor');
    expect(suggestVerb('staus', VERBS)).toBe('status');
    expect(suggestVerb('Rulse', VERBS)).toBe('rules');
  });

  it('names the only command a prefix fits', () => {
    expect(suggestVerb('unin', VERBS)).toBe('uninstall');
  });

  it('names nothing when nothing is close', () => {
    expect(suggestVerb('xyzzy', VERBS)).toBeNull();
    expect(suggestVerb('re', VERBS)).toBeNull();
  });
});

describe('a mistyped flag', () => {
  it('names the flag one or two keys away', () => {
    expect(mistypedFlag(parseArgs(['status', '--josn']).flags)).toEqual({ typed: 'josn', meant: 'json' });
    expect(mistypedFlag(parseArgs(['help', '--clod']).flags)).toEqual({ typed: 'clod', meant: 'cloud' });
    expect(mistypedFlag(parseArgs(['local', '--dokcer']).flags)).toEqual({ typed: 'dokcer', meant: 'docker' });
  });

  it('leaves real flags, one-letter flags and far-off unknown flags alone', () => {
    expect(mistypedFlag(parseArgs(['status', '--json', '-h']).flags)).toBeNull();
    expect(mistypedFlag(parseArgs(['init', '--no-cursor', '--server', 'http://x']).flags)).toBeNull();
    expect(mistypedFlag(parseArgs(['status', '--something-new']).flags)).toBeNull();
  });

  it('knows every flag the help names', () => {
    const named = [...LOCAL_USAGE.matchAll(/(?<![\w-])--([a-z][a-z0-9-]+)/g)].map((m) => m[1]!);
    expect(named.filter((flag) => !KNOWN_FLAGS.includes(flag))).toEqual([]);
  });
});
