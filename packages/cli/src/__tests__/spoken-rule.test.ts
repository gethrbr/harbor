import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  RULE_LINE_MAX_CHARS,
  askedRuleIn,
  classifierBar,
  classifierReads,
  classifyLine,
  cursorDropsNotes,
  isShortYes,
  isProseLine,
  pickedQuoteHashes,
  pickedSave,
  promptLines,
  quotedFrom,
  renderRuleNote,
  ruleScore,
  ruleStatedLines,
  statedLineHash,
  statedLineHashes,
  statedLineWords,
  // @ts-expect-error: a plain `.mjs` with no types, imported on purpose: the
  // point is to exercise the FILE the hook actually executes.
} from '../../hooks/_spoken-rule.mjs';
// @ts-expect-error: generated `.mjs`, no types.
import { RULE_MODEL } from '../../hooks/_rule-weights.mjs';

type Tier = 'tight' | 'loose';
interface Match {
  line: string;
  tier: Tier;
  why: string;
}

const lines = promptLines as (prompt: string) => string[];
const classify = classifyLine as (line: string, options?: { classifier?: boolean }) => { tier: Tier; why: string } | null;
const stated = ruleStatedLines as (prompt: string) => Match[];
const note = renderRuleNote as (
  matches: ReadonlyArray<{ line: string }>,
  options?: { confirmed?: boolean; carried?: boolean }
) => string | null;
const prose = isProseLine as (line: string) => boolean;
const reads = classifierReads as (line: string) => boolean;
const bar = classifierBar as (line: string, model?: { threshold: number; hebrewThreshold?: number }) => number;
const score = ruleScore as (line: string) => number;
const lineCap = RULE_LINE_MAX_CHARS as number;
const asked = askedRuleIn as (agentText: string) => string | null;
const shortYes = isShortYes as (prompt: string) => boolean;
const model = RULE_MODEL as { dims: number; threshold: number; hebrewThreshold: number; weights: string };

interface Gold {
  rules: Record<string, string[]>;
  not_rules: Record<string, string[]>;
}
const gold = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/spoken-rules-gold.json', import.meta.url)), 'utf8')
) as Gold;

/** The trainer's split: every fifth line of each list is held out. */
function heldOut(lists: Record<string, string[]>): Array<{ list: string; text: string }> {
  return Object.entries(lists).flatMap(([list, rows]) =>
    rows.filter((_, i) => i % 5 === 4).map((text) => ({ list, text }))
  );
}

describe('gate 1: recall on the held-out gold lines', () => {
  const held = heldOut(gold.rules);

  it('both tiers together catch at least 98 of the 108 held-out rules', () => {
    expect(held).toHaveLength(108);
    const caught = held.filter((row) => classify(row.text) !== null);
    expect(caught.length).toBeGreaterThanOrEqual(98);
  });

  it('catches every held-out strict, explicit, question-shaped and Hebrew line', () => {
    const missed = held
      .filter((row) => row.list !== 'en_paraphrase')
      .filter((row) => classify(row.text) === null)
      .map((row) => `[${row.list}] ${row.text}`);
    expect(missed).toEqual([]);
  });

  // The tier that blocks has its own bar: above 9 of 10 on the strict shapes.
  it('the tight tier alone catches more than 9 of 10 held-out strict lines', () => {
    const strict = held.filter((row) => row.list === 'en_strict');
    const tight = strict.filter((row) => classify(row.text)?.tier === 'tight');
    expect(tight.length / strict.length).toBeGreaterThan(0.9);
  });
});

describe('precision on the gold non-rules', () => {
  // Task steering is the bulk of what a person types. A tight hit there is a Stop
  // follow-up on "make this blue".
  it('no task line is tight', () => {
    const tight = gold.not_rules.en_task.filter((text) => classify(text)?.tier === 'tight');
    expect(tight).toEqual([]);
  });

  // The two near-miss lists (`en_near_miss`, `he`) are the rule words used about
  // something else, written to be caught; they are what the agent's judgement is
  // for. Everything else is steering, chat, bug reports, pasted output and market
  // talk, and little of it should cost a note.
  it('flags few of the held-out non-rule lines outside the near-miss lists', () => {
    const { en_near_miss: _nearMiss, he: _hebrewNearMiss, ...rest } = gold.not_rules;
    const held = heldOut(rest);
    const flagged = held.filter((row) => classify(row.text) !== null);
    // 19 of 158 when written; 30 of 188 since the English bar came down to catch
    // paraphrases, with 39 hard state lines added that mirror the rules' topics. The
    // gate on real prompts is the local replay (under 60 loose), which held at 53.
    expect(flagged.length / held.length).toBeLessThan(0.17);
  });

  // The local replay is almost all English, so it cannot bound Hebrew chat; this does.
  it('flags at most 3 of the 20 held-out Hebrew chat lines', () => {
    const held = heldOut({ he_chat: gold.not_rules.he_chat });
    expect(held).toHaveLength(20);
    expect(held.filter((row) => classify(row.text) !== null).length).toBeLessThanOrEqual(3);
  });
});

describe('promptLines', () => {
  it('splits per line and drops a code fence, a tag block and a quote', () => {
    const prompt = [
      'we always run lint before committing',
      '```',
      'never push this line, it is code',
      '```',
      '<pasted_content>',
      'we always use yarn, said the pasted doc',
      '</pasted_content>',
      '> we never deploy on fridays, someone wrote',
      'fix the header',
    ].join('\n');
    expect(lines(prompt)).toEqual(['we always run lint before committing', 'fix the header']);
  });

  it('drops host lines and a line longer than the cap', () => {
    const long = `we always ${'x'.repeat(lineCap)}`;
    expect(lines(['<command-name>/compact</command-name>', 'Stop hook feedback: run it', long, 'ok go'].join('\n'))).toEqual(['ok go']);
  });

  it('strips a list bullet, so three rules in one message read as three', () => {
    expect(lines('- we always squash\n* never commit .env\n2. from now on use pnpm')).toEqual([
      'we always squash',
      'never commit .env',
      'from now on use pnpm',
    ]);
  });

  it('handles CRLF and an empty prompt', () => {
    expect(lines('ok\r\nwe always squash\r\n')).toEqual(['ok', 'we always squash']);
    expect(lines('')).toEqual([]);
  });
});

describe('the two tiers', () => {
  it('an explicit ask is tight', () => {
    expect(classify('remember: migrations go in their own pr')).toEqual({ tier: 'tight', why: 'explicit' });
    expect(classify('harbor, remember that we deploy on tuesdays')).toEqual({ tier: 'tight', why: 'explicit' });
    expect(classify('save this to harbor')).toEqual({ tier: 'tight', why: 'explicit' });
  });

  it('remember and harbor lead only with a colon or when spoken to', () => {
    expect(classify('remember when we fixed this last month')?.why).not.toBe('explicit');
    expect(classify('harbor is down again')?.why).not.toBe('explicit');
    expect(classify('harbor: 2 of its 8 tools were never called')?.why).not.toBe('explicit');
  });

  it('a strong strict arm is tight, and drops to loose inside a question', () => {
    expect(classify('we always run ./gradlew test before committing')).toEqual({ tier: 'tight', why: 'strict' });
    expect(classify('we always use pnpm here, remember?')).toEqual({ tier: 'loose', why: 'question' });
  });

  it('a weak strict arm is loose', () => {
    expect(classify('i prefer tabs in this repo')).toEqual({ tier: 'loose', why: 'weak' });
  });

  it('the added English shapes are loose, the miss that started the plan among them', () => {
    expect(classify('before you commit run the gradle tests')).toEqual({ tier: 'loose', why: 'shape' });
    expect(classify('going forward the gateway handles auth')).toEqual({ tier: 'loose', why: 'shape' });
  });

  it('Hebrew matches with prefix letters glued on and no question mark', () => {
    expect(classify('ושתמיד יהיה טסט לכל באג')).toEqual({ tier: 'loose', why: 'hebrew' });
    expect(classify('מעכשיו עובדים עם pnpm')).toEqual({ tier: 'loose', why: 'hebrew' });
    expect(classify('אל תעשה פוש בלי טסטים')).toEqual({ tier: 'loose', why: 'hebrew' });
    // The boundary before the word is read by hand: נתמיד ("we will persist") is
    // the rule word behind a letter that is not a prefix. The regex arms' own
    // answer, so a retrained classifier cannot make or break it.
    expect(classify('אנחנו נתמיד בזה', { classifier: false })).toBeNull();
  });

  it('the classifier reads a paraphrase with no rule word', () => {
    expect(classify('commits need green tests')).toEqual({ tier: 'loose', why: 'classifier' });
  });

  it('the classifier does not read a question', () => {
    const line = 'do commits need green tests here?';
    expect(classify(line)).toBeNull();
  });

  it('task steering and a bug report match nothing', () => {
    expect(classify('make this button blue')).toBeNull();
    expect(classify('the api returns 500 when the token is missing')).toBeNull();
  });
});

describe('ruleStatedLines', () => {
  it('returns every matching line with its tier', () => {
    const matches = stated('fix the header\nwe always squash merge\ncommits need green tests');
    expect(matches.map((m) => [m.line, m.tier])).toEqual([
      ['we always squash merge', 'tight'],
      ['commits need green tests', 'loose'],
    ]);
  });

  // A prompt of many lines is a paste. The regex arms still read it, because a rule
  // typed inside a long brief is still a rule; the classifier does not.
  it('skips the classifier on a prompt of more than six lines, not the regex', () => {
    const filler = ['fix the header', 'make it blue', 'run the tests', 'ok', 'then deploy', 'thanks'];
    const matches = stated([...filler, 'commits need green tests', 'we always squash merge'].join('\n'));
    expect(matches.map((m) => m.why)).toEqual(['strict']);
  });

  it('scores a six-line prompt in well under 5 ms', () => {
    const prompt = [
      'we always run the tests before committing',
      'fix the header',
      'the api returns json',
      'make it blue',
      'commits need green tests',
      'ok go',
    ].join('\n');
    stated(prompt);
    const runs = 200;
    const start = performance.now();
    for (let i = 0; i < runs; i++) stated(prompt);
    expect((performance.now() - start) / runs).toBeLessThan(5);
  });
});

describe('isProseLine and the model table', () => {
  it('keeps a typed sentence and drops a URL, a table row and a lead-in', () => {
    expect(prose('commits need green tests')).toBe(true);
    expect(prose('see https://example.com/docs for the setup')).toBe(false);
    expect(prose('| name | value | owner |')).toBe(false);
    expect(prose('here is what i found:')).toBe(false);
    expect(prose('ok go')).toBe(false);
    expect(prose("'/repo/docs/some_plan.md' lets go")).toBe(false);
    expect(prose('docs/company/some_plan.md lets start')).toBe(false);
    expect(prose('TypeError: x.run is not a function')).toBe(false);
  });

  it('reads statements, not questions or task steering', () => {
    expect(reads('caches have an explicit expiry')).toBe(true);
    expect(reads('release notes are written by whoever merges')).toBe(true);
    expect(reads('no business logic in the ui layer')).toBe(true);
    expect(reads('do commits need green tests here?')).toBe(false);
    expect(reads('ok so the cache is stale again')).toBe(false);
    expect(reads("let's open a pr for the cache fix")).toBe(false);
    expect(reads('run the cache tests one more time')).toBe(false);
    expect(reads('i think the cache is too aggressive')).toBe(false);
  });

  it('holds a Hebrew line to its own, higher bar', () => {
    const table = { threshold: 0.3, hebrewThreshold: 0.4 };
    expect(bar('caches have an explicit expiry', table)).toBe(0.3);
    expect(bar('לכל קאש יש תפוגה מפורשת', table)).toBe(0.4);
    expect(bar('caches have an expiry', { threshold: 0.3 })).toBe(0.3);
    expect(model.hebrewThreshold).toBeGreaterThan(model.threshold);
  });

  it('decodes one int8 weight per bucket and scores in 0..1', () => {
    expect(Buffer.from(model.weights, 'base64')).toHaveLength(model.dims);
    const value = score('commits need green tests');
    expect(value).toBeGreaterThanOrEqual(model.threshold);
    expect(value).toBeLessThanOrEqual(1);
    expect(score('make this button blue')).toBeLessThan(model.threshold);
  });
});

describe('renderRuleNote', () => {
  it('is null when nothing matched', () => {
    expect(note([])).toBeNull();
  });

  it('quotes up to three lines, flattened and capped, and carries every instruction', () => {
    const text = note([
      { line: 'we always use "pnpm"' },
      { line: `commits need green tests ${'and more '.repeat(40)}` },
      { line: 'never push to master' },
      { line: 'a fourth line' },
    ]);
    expect(text).not.toBeNull();
    const body = text as string;
    expect(body.startsWith('<harbor_rule_note>\n')).toBe(true);
    expect(body.endsWith('\n</harbor_rule_note>')).toBe(true);
    expect(body).toContain(`"we always use 'pnpm'"`);
    expect(body).toContain('…"');
    expect(body).not.toContain('a fourth line');
    for (const needed of [
      'harbor_record_learning',
      'typos fixed',
      'CONVENTION for "we", PREFERENCE for "I"',
      'statedBy',
      'one call per rule',
      'scope workspace',
      'name that rule',
      '"forget that"',
      'ignore this note',
    ]) {
      expect(body).toContain(needed);
    }
  });

  it('quotes the proposal when the person said yes to it', () => {
    const text = note([{ line: 'Want me to save that as a convention?' }], { confirmed: true });
    expect(text).toContain('The person just said yes to a standing rule you proposed: "Want me to save that as a convention?"');
  });

  // The server keeps a capture's `statedBy` only when it matches what the
  // hook saw typed, so the note asks for exactly that, and on a yes for the yes.
  it('asks for the words as typed: the quoted line, or the reply to a proposal', () => {
    expect(note([{ line: 'commits need green tests' }])).toContain(
      'pass the quoted line exactly as the person typed it, typos and all, as statedBy'
    );
    expect(note([{ line: 'Want me to save that as a convention?' }], { confirmed: true })).toContain(
      "pass the person's reply exactly as they typed it as statedBy"
    );
  });

  it('says so when the line was said a turn ago and nothing recorded it', () => {
    expect(note([{ line: 'commits need green tests' }], { carried: true })).toContain('nothing has recorded yet');
  });
});

describe('door 3: the agent asks, the person says yes', () => {
  it('finds the closing question about keeping a rule', () => {
    expect(asked('Done, all green.\nWant me to save that as a convention?')).toBe('Want me to save that as a convention?');
    expect(asked('Should I record "squash merge only" in Harbor?')).toBe('Should I record "squash merge only" in Harbor?');
    expect(asked('Shall I add this to the rules going forward?')).not.toBeNull();
  });

  // Claude Code asks and goes on, on the same line or with a list after.
  it('finds the question when the message goes on after it', () => {
    expect(asked('Noted.\n\nShould I save it to Harbor as a convention? If so, it would help to add why.')).toBe(
      'Should I save it to Harbor as a convention?'
    );
    expect(asked('Want me to keep that as a convention? It would help to know:\n- why 30 days\n- who owns the cron')).toBe(
      'Want me to keep that as a convention?'
    );
    expect(asked('Should this be a convention? For example: "no manual log cleanup." If you say yes, I\'ll record it.')).toBe(
      'Should this be a convention?'
    );
    expect(
      asked('Noted.\n\nDo you want me to save that to Harbor as a convention? If so, is there a reason, like "reseed on Monday"?')
    ).toBe('Do you want me to save that to Harbor as a convention?');
    expect(asked('**Would you like that saved as a rule?**')).toBe('Would you like that saved as a rule?');
    expect(asked('**Should I record "config comes from `remote.json` at startup" as a convention?** If yes, say why.')).toBe(
      'Should I record "config comes from `remote.json` at startup" as a convention?'
    );
    expect(asked('Should I save "branches are named `type/topic`, e.g. `fix/login`" as a convention?')).not.toBeNull();
    expect(
      asked('Should "the mobile app reads its strings from locales/en.json, never hard-coded in a screen" be a convention? If yes, say why.')
    ).not.toBeNull();
  });

  it('ignores a question about this turn, and a save question a later question replaced', () => {
    expect(asked('Should I run the tests again?')).toBeNull();
    expect(asked('Want me to save the file?')).toBeNull();
    expect(asked('Want me to save that as a convention?\nOr should I run the tests first?')).toBeNull();
    expect(asked('Should I follow the existing naming convention here?')).toBeNull();
    expect(asked('All done.')).toBeNull();
    expect(asked('')).toBeNull();
  });

  it('a short yes, English or Hebrew, and nothing longer', () => {
    for (const yes of ['yes', 'Yes.', 'yep', 'sure, do it', 'ok', 'go ahead', 'כן', 'כן, תשמור', 'סבבה']) {
      expect(shortYes(yes)).toBe(true);
    }
    for (const not of ['no', 'not yet', 'yesterday it broke', 'okay so first fix the header then move the save button and rerun']) {
      expect(shortYes(not)).toBe(false);
    }
  });
});

// Which Cursor drops the hidden note. Only a version we can read
// says so; anything else keeps the note, which is the default.
describe('cursorDropsNotes', () => {
  it('reads a Cursor below 3.17 as one that drops the note', () => {
    expect(cursorDropsNotes('3.16.9')).toBe(true);
    expect(cursorDropsNotes('2.6.22')).toBe(true);
    expect(cursorDropsNotes('1.7.0')).toBe(true);
  });

  it('reads 3.17 and later as one that takes it', () => {
    expect(cursorDropsNotes('3.17.0')).toBe(false);
    expect(cursorDropsNotes('3.17.21')).toBe(false);
    expect(cursorDropsNotes('4.0.1')).toBe(false);
  });

  it('never claims it for another host or a version it cannot read', () => {
    expect(cursorDropsNotes(undefined)).toBe(false);
    expect(cursorDropsNotes('')).toBe(false);
    expect(cursorDropsNotes('nightly')).toBe(false);
  });
});

describe('statedLineHash: the vectors the server shares', () => {
  it.each([
    [
      'We always run the tests before committing!',
      'we always run the tests before committing',
      'ff470218d54284a4a0a53ea9021c42ee84e12727803e2fd850ebabb3cfd53d48',
    ],
    [
      'אנחנו תמיד מריצים טסטים לפני קומיט',
      'אנחנו תמיד מריצים טסטים לפני קומיט',
      '52ab5255d1148831cd1739437afc37f0fd516c721aff127de504acb6d4f53462',
    ],
    ['Café rules: déjà vu', 'cafe rules deja vu', '518db013f1d4e84d746c09eaee47e55faacc472a22d6c8889bce5110ed4fcc47'],
  ])('%s', (line, words, hash) => {
    expect(statedLineWords(line)).toBe(words);
    expect(statedLineHash(line)).toBe(hash);
  });

  it('has nothing to vouch for in a line with no words', () => {
    expect(statedLineHash('!!! ...')).toBeNull();
  });
});

describe('statedLineHashes', () => {
  it('fingerprints each line once, and the cut form the note showed for a long one', () => {
    const long = `commits need green tests ${'and more '.repeat(30)}`;
    const hashes = statedLineHashes(['we always use "pnpm"', 'we always use `pnpm`', long]);

    expect(hashes).toHaveLength(3);
    expect(hashes[0]).toBe(statedLineHash('we always use pnpm'));
    expect(hashes).toContain(statedLineHash(long));
  });

  // An agent quoting the person often copies the one sentence the rule is in.
  it('fingerprints each sentence of a longer line too, after the whole lines', () => {
    const line = 'the e2e suite needs docker running first. no need to do anything now';
    const hashes = statedLineHashes([line]);

    expect(hashes[0]).toBe(statedLineHash(line));
    expect(hashes).toContain(statedLineHash('the e2e suite needs docker running first.'));
    expect(hashes).toContain(statedLineHash('no need to do anything now'));
  });

  it('sends at most eight, and nothing for a line with no words', () => {
    const lines = Array.from({ length: 12 }, (_, index) => `rule number ${index}`);

    expect(statedLineHashes(lines)).toHaveLength(8);
    expect(statedLineHashes(['...', ''])).toEqual([]);
  });
});

describe('door 3 by click: the person picks "save"', () => {
  const ASK = 'Should I save "staging is wiped every Sunday" to Harbor? Since it is how staging works, I would keep it as a fact.';
  const TYPED = ['fyi staging is wiped every sunday ask me if that should be a convention'];
  const QUOTE = 'fyi staging is wiped every sunday';

  it('reads a pick of any way to keep it as a yes, and a decline as none', () => {
    for (const answer of ['Save as a fact (Recommended)', 'Save as a convention', 'Yes, save it', 'Just this repo']) {
      expect(pickedSave([{ question: ASK, answer }])).toBe(true);
    }
    for (const answer of ["Don't save", 'Don’t save', 'No', 'No, skip it', 'Skip', 'Not now', 'Cancel', 'לא', '']) {
      expect(pickedSave([{ question: ASK, answer }])).toBe(false);
    }
  });

  it('reads no yes in a pick about something else', () => {
    expect(pickedSave([{ question: 'Which test runner should I use?', answer: 'Vitest' }])).toBe(false);
    expect(pickedSave([{ question: 'Should I follow the existing naming convention here?', answer: 'Yes' }])).toBe(false);
    expect(pickedSave([])).toBe(false);
    expect(pickedSave(undefined)).toBe(false);
  });

  it('finds a quote the person typed, whole or a run of three words or more', () => {
    expect(quotedFrom(QUOTE, TYPED)).toBe(true);
    expect(quotedFrom(TYPED[0], TYPED)).toBe(true);
    expect(quotedFrom('Staging is wiped, every Sunday!', TYPED)).toBe(true);
    expect(quotedFrom('wiped every sunday', ['an earlier line', ...TYPED])).toBe(true);
  });

  it('finds none the person did not type word for word, inside one line', () => {
    // A changed word, an added one, too few, and part of a word.
    expect(quotedFrom('staging is cleared every sunday', TYPED)).toBe(false);
    expect(quotedFrom('fyi staging is wiped every single sunday', TYPED)).toBe(false);
    expect(quotedFrom('every sunday', TYPED)).toBe(false);
    expect(quotedFrom('aging is wiped', TYPED)).toBe(false);
    // Across a line break is two things the person said, not one.
    expect(quotedFrom('wiped every sunday ask me', ['staging is wiped every sunday\nask me later'])).toBe(false);
    expect(quotedFrom(undefined, TYPED)).toBe(false);
  });

  it("fingerprints the quote, only after a yes, and never the agent's question", () => {
    const picks = [{ question: ASK, answer: 'Save as a fact (Recommended)' }];

    expect(pickedQuoteHashes(QUOTE, { typed: TYPED, answers: picks })).toEqual([statedLineHash(QUOTE)]);
    expect(pickedQuoteHashes(QUOTE, { typed: TYPED, answers: [{ question: ASK, answer: "Don't save" }] })).toEqual([]);
    expect(pickedQuoteHashes('staging is wiped every Sunday', { typed: ['save it as a fact'], answers: picks })).toEqual([]);
    expect(pickedQuoteHashes(undefined, { typed: TYPED, answers: picks })).toEqual([]);
  });
});
