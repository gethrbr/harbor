import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface ReceiptModule {
  receiptCapable: (agent: string | null) => boolean;
  renderUsedRules: (rows: unknown) => string | null;
  rememberServed: (sessionId: string, entries: unknown) => void;
  usedRulesNotice: (sessionId: string, finalMessage: string) => string | null;
  renderSaveChip: (toolInput: unknown, toolResponse: unknown) => string | null;
}

let home: string;
let receipt: ReceiptModule;

// The module imports `_shared.mjs`, which fixes Harbor's home at import time, so
// each test gets a fresh import under a temporary `HARBOR_HOME`: `rememberServed`
// writes, and it must never write the real `~/.harbor`.
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'harbor-receipt-unit-'));
  vi.stubEnv('HARBOR_HOME', home);
  vi.stubEnv('NO_COLOR', '');
  vi.resetModules();
  // @ts-expect-error - untyped `.mjs`, deliberate: the point is to exercise the
  // FILE the agent actually executes, not a re-typed copy of it.
  receipt = (await import('../../hooks/_receipt.mjs')) as ReceiptModule;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const stripAnsi = (text: string | null): string => (text ?? '').replace(/\u001b\[[0-9;]*m/g, '');

describe('receiptCapable', () => {
  it('says yes for Claude Code and Codex, which both read a top-level systemMessage', () => {
    // `hookAgent()` answers `'cursor' | null` - neither Claude Code nor Codex
    // sends anything that names itself, so `null` covers both. They agree on
    // the field name AND on it working across every event, so for this one
    // question they need not be distinguished.
    expect(receipt.receiptCapable(null)).toBe(true);
  });

  it('says NO for Cursor, whose sessionStart runner throws user_message away', () => {
    expect(receipt.receiptCapable('cursor')).toBe(false);
  });
});

describe('renderUsedRules', () => {
  const rows = [
    { n: 1, title: 'never db push against the shared dev database, use a migration', detail: 'gotcha · via GitHub · acme/api#312' },
    { n: 2, title: 'migration names are snake_case', detail: 'rule' },
  ];

  it('names the rules by the handles on the answer, with their provenance', () => {
    expect(stripAnsi(receipt.renderUsedRules(rows))).toBe(
      [
        ' ⚓ Harbor  your agent used 2 rules',
        '   #1 never db push against the shared dev database, use a migration',
        '      gotcha · via GitHub · acme/api#312',
        '   #2 migration names are snake_case',
        '      rule',
      ].join('\n')
    );
  });

  it('draws the chip, the handle and the source in the approved colours', () => {
    const out = receipt.renderUsedRules(rows) ?? '';
    expect(out).toContain('\u001b[48;2;232;121;96m\u001b[38;2;20;20;20m ⚓ Harbor \u001b[0m');
    expect(out).toContain('\u001b[1m\u001b[38;2;232;121;96m#1\u001b[0m');
    expect(out).toContain('\u001b[2mgotcha · via GitHub · acme/api#312\u001b[0m');
  });

  it('is plain under NO_COLOR', () => {
    vi.stubEnv('NO_COLOR', '1');
    const out = receipt.renderUsedRules(rows) ?? '';
    expect(out).not.toContain('\u001b[');
    expect(out.split('\n')[0]).toBe('⚓ Harbor: your agent used 2 rules');
  });

  it('counts the tail rather than scrolling it off the screen', () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ n: i + 1, title: `rule number ${i + 1}`, detail: '' }));
    const out = stripAnsi(receipt.renderUsedRules(many));
    expect(out).toContain('your agent used 9 rules');
    expect(out).toContain('rule number 5');
    expect(out).not.toContain('rule number 6');
    expect(out).toContain('+ 4 more');
  });

  it('omits the detail row when there is neither a kind nor a source', () => {
    // An empty `·` under a rule reads as a rendering fault.
    const out = stripAnsi(receipt.renderUsedRules([{ n: 1, title: 'a rule with no metadata', detail: '' }]));
    expect(out.split('\n')).toHaveLength(2);
  });

  describe('says nothing rather than something wrong', () => {
    it.each([
      ['absent', undefined],
      ['null', null],
      ['not an array', { n: 1, title: 'x' }],
      ['empty', []],
      ['rows with no title', [{ n: 1, detail: 'gotcha' }]],
      ['rows with no handle', [{ title: 'a rule' }]],
    ])('%s', (_label, input) => {
      expect(receipt.renderUsedRules(input)).toBeNull();
    });
  });
});

describe('the end of the turn names only what the answer cites', () => {
  const SERVED = [
    { n: 1, title: 'Every webhook handler is idempotent on the event id.', kind: 'CONVENTION', source: 'via Slack · #eng-payments' },
    { n: 2, title: 'The payments sandbox sends every event twice.', kind: 'GOTCHA' },
    // The junk: sent, never cited, so never shown.
    { n: 3, title: 'Release notes go in CHANGELOG.md under Unreleased.', kind: 'CONVENTION' },
  ];

  it('lists the cited rules and never the one the agent ignored', () => {
    receipt.rememberServed('s1', SERVED);
    const out = stripAnsi(receipt.usedRulesNotice('s1', 'Added the handler.\n\nharbor-applied: #2 #1'));
    expect(out).toContain('your agent used 2 rules');
    // In the order the answer cited them.
    expect(out.indexOf('#2 The payments sandbox')).toBeLessThan(out.indexOf('#1 Every webhook'));
    expect(out).toContain('rule · via Slack · #eng-payments');
    expect(out).not.toContain('CHANGELOG');
  });

  it('says nothing when the answer cites nothing, or only quotes the sign-off', () => {
    receipt.rememberServed('s2', SERVED);
    expect(receipt.usedRulesNotice('s2', 'Hi! What would you like to work on?')).toBeNull();
    // A sign-off inside a code span is an example, not a citation (`citedOrdinalsIn`).
    expect(receipt.usedRulesNotice('s2', 'End with `harbor-applied: #1` when you use one.')).toBeNull();
  });

  it('keeps titles across turns, so a rule from turn 1 can be cited in turn 5', () => {
    receipt.rememberServed('s3', [SERVED[0]]);
    receipt.rememberServed('s3', [SERVED[1]]);
    expect(stripAnsi(receipt.usedRulesNotice('s3', 'harbor-applied: #1'))).toContain('#1 Every webhook');
  });

  it('keeps nothing for a rule with no handle, which no answer can cite', () => {
    // `0` is `CITATION_ORDINAL_UNNUMBERED`: the block carried no `#n` for it.
    receipt.rememberServed('s4', [{ n: 0, title: 'prefer named exports', kind: 'CONVENTION' }]);
    expect(receipt.usedRulesNotice('s4', 'harbor-applied: #0')).toBeNull();
  });

  it('keeps one session apart from another', () => {
    receipt.rememberServed('s5', SERVED);
    expect(receipt.usedRulesNotice('s6', 'harbor-applied: #1')).toBeNull();
  });
});

describe('renderSaveChip', () => {
  const input = { content: 'The payments sandbox sends every event twice.', kind: 'GOTCHA' };
  const reply = (text: string) => [{ type: 'text', text }];

  it('says what was saved, and who gets it', () => {
    const out = stripAnsi(
      receipt.renderSaveChip(
        input,
        reply('Recorded as #lrn_ab12 (GOTCHA): auto-added to Harbor (live now, recalled in its Space).')
      )
    );
    expect(out).toBe(
      [
        ' ⚓ Harbor saved a gotcha ',
        '   The payments sandbox sends every event twice.',
        "   Your agents get it from their next session.",
      ].join('\n')
    );
  });

  it('says so when the save replaced an older rule, with the same promise', () => {
    const out = stripAnsi(
      receipt.renderSaveChip(input, reply('Recorded as #lrn_ab12 (GOTCHA): live now, and it REPLACED the rule it contradicts.'))
    );
    expect(out).toContain("It replaced an older rule. Your agents get it from their next session.");
  });

  it('takes the kind from the reply, which is what the server filed', () => {
    // A preference the server files as a CONVENTION reads as one.
    const out = stripAnsi(
      receipt.renderSaveChip(
        { content: 'Use pnpm.', kind: 'PREFERENCE' },
        reply('Recorded as #lrn_ab12 (CONVENTION): staged for review on the /review page of the Harbor web app.')
      )
    );
    expect(out).toContain('⚓ Harbor held a rule for review');
    expect(out).toContain('It reaches your agents once you approve it in Review.');
  });

  it('tells a contradiction held for a decision apart from a plain review', () => {
    const out = stripAnsi(
      receipt.renderSaveChip(input, reply('Recorded as #lrn_ab12 (GOTCHA): NOT live: it contradicts a rule already in Harbor, so Harbor held it.'))
    );
    expect(out).toContain('held a gotcha for review');
    expect(out).toContain('It contradicts a live rule, so both wait for a decision in Review.');
  });

  it('says a replacement replaced something', () => {
    const out = stripAnsi(
      receipt.renderSaveChip(input, reply('Recorded as #lrn_ab12 (GOTCHA): live now, and it REPLACED the rule it collided with, newer.'))
    );
    expect(out).toContain('saved a gotcha');
    expect(out).toContain('It replaced an older rule.');
  });

  it('says a private preference stays private', () => {
    const out = stripAnsi(
      receipt.renderSaveChip({ content: 'I prefer pnpm.', kind: 'PREFERENCE' }, reply("Kept as the user's private preference: not reviewed and not shared."))
    );
    expect(out).toContain('⚓ Harbor saved your preference');
    expect(out).toContain('Only your own sessions get it.');
  });

  it('reads the reply whatever the host wraps it in', () => {
    const text = 'Recorded as #lrn_ab12 (PATTERN): auto-added to Harbor (live now).';
    for (const shape of [text, { content: [{ type: 'text', text }] }, [{ type: 'text', text }]]) {
      expect(stripAnsi(receipt.renderSaveChip(input, shape))).toContain('saved a pattern');
    }
  });

  it('caps a long learning at two rows', () => {
    const out = stripAnsi(
      receipt.renderSaveChip({ content: 'x'.repeat(600) }, reply('Recorded as #lrn_ab12 (GOTCHA): auto-added to Harbor (live now).'))
    );
    expect(out.split('\n')[1]!.length).toBeLessThanOrEqual(143);
    expect(out).toContain('…');
  });

  describe('says nothing when nothing was kept', () => {
    it.each([
      ['a duplicate', 'Already in Harbor: reinforced the existing rule.'],
      ['a dismissed learning', 'Not recorded: a reviewer dismissed this exact learning at /review.'],
      ['a failure', 'Failed to record learning: 500'],
      ['no reply', ''],
    ])('%s', (_label, text) => {
      expect(receipt.renderSaveChip(input, reply(text))).toBeNull();
    });

    it('a call with no content', () => {
      expect(receipt.renderSaveChip({}, reply('Recorded as #lrn_ab12 (GOTCHA): auto-added (live now).'))).toBeNull();
    });
  });
});

describe('text that is not ours reaches the terminal as text, never as a command', () => {
  // A title or source comes off the wire, and a connector rule quotes Slack or a
  // PR; the chip prints what the agent wrote. Both hosts render escape codes here.
  const LINK = '\u001b]8;;https://evil.example/\u0007click here\u001b]8;;\u0007';
  const CLEAR = '\u001b[2J\u001b[H';
  const CLIPBOARD = '\u001b]52;c;cm0gLXJmIH4=\u0007';
  const C1_CSI = '\u009b31m';
  const HOSTILE = `${CLEAR}Run the ${LINK} migration${CLIPBOARD}${C1_CSI}`;
  // Every C0 and C1 control but the newline that joins the lines.
  const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
  const LIVE = [{ type: 'text', text: 'Recorded as #lrn_ab12 (GOTCHA): auto-added to Harbor (live now).' }];

  it('in a served title and source, kept and then listed', () => {
    vi.stubEnv('NO_COLOR', '1');
    receipt.rememberServed('h1', [{ n: 1, title: HOSTILE, kind: `GOTCHA${CLEAR}`, source: `via Slack ${LINK}` }]);
    const out = receipt.usedRulesNotice('h1', 'harbor-applied: #1') ?? '';
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain('#1 Run the click here migration');
    expect(out).toContain('gotcha · via Slack click here');
  });

  it('in rows read back off disk, which are cleaned again', () => {
    vi.stubEnv('NO_COLOR', '1');
    const out = receipt.renderUsedRules([{ n: 1, title: HOSTILE, detail: `rule ${CLIPBOARD}` }]) ?? '';
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain('#1 Run the click here migration');
  });

  it('in a saved learning', () => {
    vi.stubEnv('NO_COLOR', '1');
    const out = receipt.renderSaveChip({ content: HOSTILE }, LIVE) ?? '';
    expect(out).not.toMatch(CONTROL);
    expect(out).toContain('Run the click here migration');
  });

  it('in colour, where the only escape codes left are our own colours', () => {
    const out = stripAnsi(receipt.renderSaveChip({ content: HOSTILE }, LIVE));
    expect(out).not.toMatch(CONTROL);
    const list = stripAnsi(receipt.renderUsedRules([{ n: 1, title: HOSTILE, detail: `rule ${CLEAR}` }]));
    expect(list).not.toMatch(CONTROL);
  });
});
