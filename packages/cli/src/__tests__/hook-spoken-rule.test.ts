// A rule the person states, caught the turn it is said (`hooks/_spoken-rule.mjs`), imported
// from the source tree. Pins the tiers, the hidden note, the yes to a proposed rule, the
// fingerprints that vouch for the person's words, and the rule note on disk.

import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  OLD_CURSOR_NOTICE,
  RULE_LINE_MAX_CHARS,
  askedRuleIn,
  classifierBar,
  classifierReads,
  classifyLine,
  cursorDropsNotes,
  isProseLine,
  isShortYes,
  normalizeRuleLine,
  oldCursorNoticeDue,
  pickedQuoteHashes,
  pickedSave,
  planRuleNote,
  promptLines,
  quotedFrom,
  readRuleNote,
  renderRuleFollowUp,
  renderRuleNote,
  ruleFeatures,
  ruleHint,
  ruleNotePathFor,
  ruleScore,
  ruleStatedLines,
  statedLineHash,
  statedLineHashes,
  statedLineWords,
  writeRuleNote,
} from '../hooks/_spoken-rule.mjs';

const HARBOR = join(homedir(), '.harbor');

afterEach(() => {
  rmSync(join(HARBOR, 'capture'), { recursive: true, force: true });
  rmSync(join(HARBOR, 'cursor-note-told'), { force: true });
});

describe('promptLines', () => {
  it('keeps typed lines, bullets stripped, and drops fences, tag blocks, quotes and host lines', () => {
    const prompt = [
      'first line',
      '```',
      'never use var',
      '```',
      '<pasted_content>',
      'never push',
      '</pasted_content>',
      '<b>inline tag closes</b>',
      '> quoted reply',
      '- bullet rule',
      '2) numbered   rule',
      '[Request interrupted by user]',
      '',
      'x'.repeat(RULE_LINE_MAX_CHARS + 1),
    ].join('\r\n');
    expect(promptLines(prompt)).toEqual(['first line', 'bullet rule', 'numbered rule']);
    expect(promptLines('')).toEqual([]);
    expect(promptLines(undefined)).toEqual([]);
  });
});

describe('classifyLine', () => {
  it.each([
    ['remember: deploys go through CI', 'tight', 'explicit'],
    ['harbor, save this', 'tight', 'explicit'],
    ['save that to harbor', 'tight', 'explicit'],
    ['we never push to master', 'tight', 'strict'],
    ['we always use pnpm, right?', 'loose', 'question'],
    ['i prefer tabs', 'loose', 'weak'],
    ['should not this be faster?', 'loose', 'question'],
    ['run the linter before you commit', 'loose', 'shape'],
    ['תמיד להריץ בדיקות', 'loose', 'hebrew'],
    ['caches have an explicit expiry', 'loose', 'classifier'],
  ])('%s is %s (%s)', (line, tier, why) => {
    expect(classifyLine(line)).toEqual({ tier, why });
  });

  it('reads nothing into a report, or into a statement when the classifier is off', () => {
    expect(classifyLine('the cache served stale prices for an hour')).toBeNull();
    expect(classifyLine('caches have an explicit expiry', { classifier: false })).toBeNull();
  });
});

describe('the classifier inputs', () => {
  it('normalises case, quotes, digits and spaces', () => {
    expect(normalizeRuleLine('  Don’t   Bump v12 ')).toBe("don't bump v00");
  });

  it('hashes a line into distinct buckets inside the table', () => {
    const buckets = ruleFeatures('every route has an error state', 1024);
    expect(new Set(buckets).size).toBe(buckets.length);
    expect(buckets.every((b) => b >= 0 && b < 1024)).toBe(true);
    expect(ruleFeatures('', 1024).length).toBeGreaterThan(0);
  });

  it('scores rules high and reports low, between 0 and 1', () => {
    expect(ruleScore('feature flags live in config not code')).toBeGreaterThan(0.5);
    expect(ruleScore('the cache served stale prices for an hour')).toBeLessThan(0.3);
  });

  it('reads only prose statements that do not open like steering', () => {
    expect(isProseLine('every route has an error state')).toBe(true);
    expect(isProseLine('too short')).toBe(false);
    expect(isProseLine('see https://example.com for this')).toBe(false);
    expect(isProseLine('the steps are as follows:')).toBe(false);
    expect(isProseLine('look in src/hooks/x.mjs now')).toBe(false);
    expect(isProseLine('TypeError cannot read property')).toBe(false);
    expect(isProseLine('1 2 3 4 5 6 7 8 9')).toBe(false);
    expect(classifierReads('every route has an error state')).toBe(true);
    expect(classifierReads('does every route have an error state?')).toBe(false);
    expect(classifierReads('ok so every route has an error state')).toBe(false);
  });

  it('holds Hebrew lines to their own bar', () => {
    expect(classifierBar('english line', { threshold: 0.3, hebrewThreshold: 0.4 })).toBe(0.3);
    expect(classifierBar('שורה בעברית', { threshold: 0.3, hebrewThreshold: 0.4 })).toBe(0.4);
    expect(classifierBar('שורה בעברית', { threshold: 0.3 })).toBe(0.3);
  });
});

describe('ruleStatedLines', () => {
  it('lists each matching line with its tier', () => {
    expect(ruleStatedLines('fix the login\nwe never push to master\nfrom now on use pnpm?')).toEqual([
      { line: 'we never push to master', tier: 'tight', why: 'strict' },
      { line: 'from now on use pnpm?', tier: 'loose', why: 'question' },
    ]);
  });

  it('does not run the classifier on a long paste, while the regex arms still read it', () => {
    const paste = ['caches have an explicit expiry', 'a', 'b', 'c', 'd', 'e', 'we never push to master'].join('\n');
    expect(ruleStatedLines(paste).map((m) => m.why)).toEqual(['strict']);
  });
});

describe('renderRuleNote', () => {
  it('is null with nothing matched', () => {
    expect(renderRuleNote([])).toBeNull();
    expect(renderRuleNote(null)).toBeNull();
  });

  it('quotes at most three lines, flattened and cut', () => {
    const note = renderRuleNote([{ line: 'a "b" `c`' }, { line: 'x'.repeat(300) }, { line: 'three' }, { line: 'four' }]);
    expect(note).toMatch(/^<harbor_rule_note>\nThis message may state a standing rule: "a 'b' 'c'" "x+…" "three"\./);
    expect(note).not.toContain('four');
    expect(note).toContain('pass the quoted line exactly as the person typed it');
    expect(note?.endsWith('</harbor_rule_note>')).toBe(true);
  });

  it('words the lead for a yes and for a carried line', () => {
    expect(renderRuleNote([{ line: 'r' }], { confirmed: true })).toContain("The person just said yes to a standing rule you proposed: \"r\".");
    expect(renderRuleNote([{ line: 'r' }], { confirmed: true })).toContain("pass the person's reply exactly as they typed it");
    expect(renderRuleNote([{ line: 'r' }], { carried: true })).toContain('An earlier message, or this one, may state a standing rule');
  });
});

describe('askedRuleIn and isShortYes', () => {
  it('finds the last question that asks to keep a rule, skipping an if-so follow-up', () => {
    expect(askedRuleIn('Fixed it. Should I save that as a convention? If so, add why?')).toBe('Should I save that as a convention?');
    expect(askedRuleIn('Should "clients come from openapi.yaml" be a repo convention?')).toBe(
      'Should "clients come from openapi.yaml" be a repo convention?',
    );
  });

  it('is null for a question about this turn, a long one, or none', () => {
    expect(askedRuleIn('Should I save that as a convention? Should I run the tests?')).toBeNull();
    expect(askedRuleIn('Should I follow the naming convention?')).toBeNull();
    expect(askedRuleIn(`Should I save ${'x '.repeat(200)}as a rule?`)).toBeNull();
    expect(askedRuleIn('All done.')).toBeNull();
    expect(askedRuleIn(5)).toBeNull();
  });

  it('reads a short yes in English or Hebrew, never a yes and a paragraph', () => {
    expect(isShortYes('yes')).toBe(true);
    expect(isShortYes('Sure, go ahead.')).toBe(true);
    expect(isShortYes('כן')).toBe(true);
    expect(isShortYes('yes and then also rewrite the whole login page with a new layout')).toBe(false);
    expect(isShortYes('yesterday')).toBe(false);
    expect(isShortYes(null)).toBe(false);
  });
});

describe('stated-line fingerprints', () => {
  it('compare the words alone, whatever the punctuation or accents', () => {
    expect(statedLineWords('  Don’t PUSH -- to café! ')).toBe('don t push to cafe');
    expect(statedLineHash('We never push.')).toBe(statedLineHash('we never, push'));
    expect(statedLineHash('We never push.')).not.toBe(statedLineHash('we never pull'));
    expect(statedLineHash('...')).toBeNull();
    expect(statedLineHash('x')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('hash each line, its cut form, and each sentence of a line with several, capped at eight', () => {
    const long = `${'word '.repeat(60)}end`;
    expect(statedLineHashes([long])).toHaveLength(2);
    expect(statedLineHashes(['One rule. Two rule.'])).toEqual([
      statedLineHash('One rule. Two rule.'),
      statedLineHash('One rule.'),
      statedLineHash('Two rule.'),
    ]);
    expect(statedLineHashes(Array.from({ length: 12 }, (_, i) => `line ${i}`))).toHaveLength(8);
    expect(statedLineHashes(null)).toEqual([]);
  });
});

describe('door 3 by click', () => {
  const asked = 'Should I save that as a convention?';

  it('counts a pick that keeps the rule, and never a decline or an unrelated question', () => {
    expect(pickedSave([{ question: asked, answer: 'Save as a fact (Recommended)' }])).toBe(true);
    expect(pickedSave([{ question: asked, answer: "Don't save" }])).toBe(false);
    expect(pickedSave([{ question: asked, answer: '  ' }])).toBe(false);
    expect(pickedSave([{ question: 'Which colour?', answer: 'Blue' }])).toBe(false);
    expect(pickedSave(undefined)).toBe(false);
  });

  it('finds a quote of three words or more inside one typed line', () => {
    const typed = ['first line\nAPI clients come from openapi.yaml, always.'];
    expect(quotedFrom('clients come from openapi', typed)).toBe(true);
    expect(quotedFrom('clients come', typed)).toBe(false);
    expect(quotedFrom('clients came from openapi', typed)).toBe(false);
    expect(quotedFrom('clients come from openapi', null)).toBe(false);
  });

  it("fingerprints the save's quote only after a save pick and only when the person typed it", () => {
    const turn = { typed: ['API clients come from openapi.yaml'], answers: [{ question: asked, answer: 'Yes, save' }] };
    expect(pickedQuoteHashes('clients come from openapi.yaml', turn)).toEqual([statedLineHash('clients come from openapi.yaml')]);
    expect(pickedQuoteHashes('made up words here', turn)).toEqual([]);
    expect(pickedQuoteHashes('clients come from openapi.yaml', { ...turn, answers: [] })).toEqual([]);
    expect(pickedQuoteHashes(7, turn)).toEqual([]);
  });
});

describe('the Stop texts', () => {
  it('name the line, or the proposed rule the person said yes to', () => {
    expect(renderRuleFollowUp({ quote: 'we never push' })).toBe(
      'Harbor: the person said "we never push", which reads as a standing rule, and nothing recorded it. ' +
        'Record it with harbor_record_learning, or say in one line why it is not a rule.',
    );
    expect(renderRuleFollowUp({ quote: 'yes', proposed: 'deploys go via CI' }, { oldCursor: true })).toContain(
      `the person said yes to the rule you proposed ("deploys go via CI")`,
    );
    expect(renderRuleFollowUp({ quote: 'yes' }, { oldCursor: true }).endsWith(`"${OLD_CURSOR_NOTICE}"`)).toBe(true);
    expect(ruleHint({ quote: 'we never push' })).toBe('the person said "we never push" and nothing recorded it');
    expect(ruleHint({ quote: 'yes', proposed: 'p' })).toBe('the person said yes to your proposed rule "p" and nothing recorded it');
  });
});

describe('old Cursor', () => {
  it('drops notes below 3.17 only', () => {
    expect(cursorDropsNotes('3.16.9')).toBe(true);
    expect(cursorDropsNotes('2.99')).toBe(true);
    expect(cursorDropsNotes('3.17.0')).toBe(false);
    expect(cursorDropsNotes('4.0')).toBe(false);
    expect(cursorDropsNotes('nightly')).toBe(false);
    expect(cursorDropsNotes(undefined)).toBe(false);
  });

  it('is told once per machine', () => {
    expect(oldCursorNoticeDue('3.17')).toBe(false);
    expect(oldCursorNoticeDue('3.1')).toBe(true);
    expect(existsSync(join(HARBOR, 'cursor-note-told'))).toBe(true);
    expect(oldCursorNoticeDue('3.1')).toBe(false);
  });
});

describe('the rule note on disk', () => {
  it('merges patches, removes null keys and keeps createdAt', () => {
    expect(ruleNotePathFor('a/b')).toBe(join(HARBOR, 'capture', 'a_b.rule.json'));
    expect(readRuleNote('n1')).toBeNull();
    writeRuleNote('n1', { pendingRule: { quote: 'q' }, other: 1 });
    const first = readRuleNote('n1');
    writeRuleNote('n1', { other: null, extra: 2 });
    expect(readRuleNote('n1')).toEqual({ sessionId: 'n1', createdAt: first?.createdAt, pendingRule: { quote: 'q' }, extra: 2 });
  });

  it('ignores a missing session id', () => {
    writeRuleNote('', { x: 1 });
    expect(readRuleNote('')).toBeNull();
    expect(readRuleNote(undefined)).toBeNull();
  });
});

describe('planRuleNote', () => {
  it('writes nothing for a prompt with no rule and no note', () => {
    expect(planRuleNote('p0', '...')).toEqual({ text: null, hashes: [] });
    expect(existsSync(ruleNotePathFor('p0'))).toBe(false);
  });

  it('notes a stated rule, keeps the tight line pending, and remembers what was typed', () => {
    const plan = planRuleNote('p1', 'i prefer tabs\nwe never push to master');
    expect(plan.text).toContain('"i prefer tabs" "we never push to master"');
    expect(plan.hashes).toContain(statedLineHash('we never push to master'));
    const note = readRuleNote('p1');
    expect(note?.pendingRule).toMatchObject({ quote: 'we never push to master', tier: 'tight' });
    expect(note?.lastTyped?.hashes.length).toBeGreaterThan(0);
  });

  it('carries a line nothing recorded into the next note, once', () => {
    writeRuleNote('p2', { unrecordedRule: { quote: 'from now on use pnpm' } });
    const plan = planRuleNote('p2', 'fix the login page');
    expect(plan.text).toContain('An earlier message, or this one, may state a standing rule');
    expect(plan.text).toContain('"from now on use pnpm"');
    expect(readRuleNote('p2')).not.toHaveProperty('unrecordedRule');
  });

  it("on a yes to a fresh proposal, vouches for the reply and the person's previous prompt", () => {
    planRuleNote('p3', 'API clients come from openapi.yaml');
    const earlier = readRuleNote('p3')?.lastTyped?.hashes ?? [];
    writeRuleNote('p3', { askedRule: { quote: 'Should clients come from openapi.yaml be a convention?', at: new Date().toISOString() } });
    const plan = planRuleNote('p3', 'yes');
    expect(plan.text).toContain('The person just said yes to a standing rule you proposed');
    expect(plan.hashes).toEqual([statedLineHash('yes'), ...earlier]);
    const note = readRuleNote('p3');
    expect(note?.pendingRule).toMatchObject({ quote: 'yes', tier: 'tight', proposed: 'Should clients come from openapi.yaml be a convention?' });
    expect(note).not.toHaveProperty('askedRule');
    expect(note).not.toHaveProperty('lastTyped');
  });

  it('ignores a yes to a proposal over an hour old', () => {
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    writeRuleNote('p4', { askedRule: { quote: 'Save it as a rule?', at: old } });
    expect(planRuleNote('p4', 'yes').text).toBeNull();
    expect(readRuleNote('p4')).not.toHaveProperty('askedRule');
  });
});
