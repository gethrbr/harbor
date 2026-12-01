import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inEditionWords } from '../lib/edition-words.js';
import { INSTRUCTIONS_BUDGET, buildServerInstructions } from '../server.js';

const FLAG = 'KG_CAPTURE_CONTRACT_ENABLED';
const LEGACY_LEAD = 'RECORD LEARNINGS AS YOU WORK: whenever you notice';

describe('buildServerInstructions: capture contract flag', () => {
  let prev: string | undefined;
  beforeEach(() => {
    prev = process.env[FLAG];
  });
  afterEach(() => {
    if (prev === undefined) delete process.env[FLAG];
    else process.env[FLAG] = prev;
  });

  describe('flag OFF (KG_CAPTURE_CONTRACT_ENABLED=false: kill-switch)', () => {
    beforeEach(() => {
      process.env[FLAG] = 'false';
    });

    it('serves the legacy one-liner block', () => {
      expect(buildServerInstructions()).toContain(LEGACY_LEAD);
    });

    it('does NOT carry the promoted contract directives', () => {
      const text = buildServerInstructions();
      expect(text).not.toContain('RECORD LEARNINGS AS YOU WORK: you extend');
      expect(text).not.toContain('One finding = one record');
      expect(text).not.toContain("DON'T re-record");
    });

    it('only the exact string "false" disables (any other value: incl. unset: stays on)', () => {
      for (const v of ['true', '1', 'TRUE', 'yes', '']) {
        process.env[FLAG] = v;
        expect(buildServerInstructions()).toContain('RECORD LEARNINGS AS YOU WORK: you extend');
      }
      delete process.env[FLAG];
      expect(buildServerInstructions()).toContain('RECORD LEARNINGS AS YOU WORK: you extend'); // default on
    });
  });

  describe('flag ON (un-blinded)', () => {
    beforeEach(() => {
      process.env[FLAG] = 'true';
    });

    it('serves the promoted operating contract', () => {
      const text = buildServerInstructions();
      expect(text).toContain('RECORD LEARNINGS AS YOU WORK: you extend');
      expect(text).toContain('Capture at the moment of insight');
      expect(text).toContain('One finding = one record');
      expect(text).toContain("DON'T re-record what's already known");
    });

    it('keeps all five trigger kinds (incl. FACT)', () => {
      const text = buildServerInstructions();
      for (const kind of [
        'CONVENTION',
        'PATTERN',
        'GOTCHA',
        'PREFERENCE',
        'FACT',
      ]) {
        expect(text).toContain(kind);
      }
    });

    it('teaches the company-brain breadth: FACT for cross-functional facts', () => {
      const text = buildServerInstructions();
      expect(text).toContain('cross-functional');
      expect(text).toMatch(/FACT/);
      // a decision keeps its rationale rather than dropping the "why"
      expect(text).toMatch(/rationale|because/i);
    });

    it('points at the "already in Harbor" reinforce reply', () => {
      expect(buildServerInstructions()).toContain('If the tool says "already in Harbor", stop.');
    });

    it('replaces (does not duplicate) the legacy one-liner phrasing', () => {
      expect(buildServerInstructions()).not.toContain(LEGACY_LEAD);
    });
  });

  describe('invariants across both variants', () => {
    it('always keeps scope + revoke guidance, and keeps it matching the tool', () => {
      for (const v of ['true', 'false']) {
        process.env[FLAG] = v;
        const text = buildServerInstructions();
        expect(text).toContain('OMIT `scope`');
        expect(text).toContain('harbor_revoke_learning');
        // The sentences that outlived the behaviour they described.
        expect(text).not.toContain('DEFAULT to passing');
        expect(text).not.toContain('stalls in staging');
      }
    });

    it('always keeps the get_knowledge + write-back sections', () => {
      for (const v of ['true', 'false']) {
        process.env[FLAG] = v;
        const text = buildServerInstructions();
        expect(text).toContain('BEFORE starting work on your code');
        expect(text).toContain('THERE ARE TWO WAYS TO WRITE BACK');
        expect(text).toContain('harbor_save_how_to');
      }
    });

    it('tells the agent to fetch when it cannot SEE a prior_knowledge block', () => {
      for (const v of ['true', 'false']) {
        process.env[FLAG] = v;
        const text = buildServerInstructions();
        expect(text).toContain('CHECK WHAT YOU CAN SEE RIGHT NOW');
        expect(text).toContain('If you CANNOT see one, call harbor_get_knowledge');
        expect(text).not.toContain('do not re-fetch');
        // And it must say why skipping the fetch is unsafe, or an editor may
        // remove it as redundant with the line above.
        expect(text).toMatch(/compacted or truncated/);
      }
    });

    // A block in view is one search, not a reason to stop asking.
    it('never tells an agent holding a block that it already has the answer', () => {
      for (const v of ['true', 'false']) {
        process.env[FLAG] = v;
        const text = buildServerInstructions();
        expect(text).not.toContain('IS that result');
        expect(text).toContain("is one search's result; search again for anything it missed");
      }
    });

    // Recall carries text written outside this repo, so the "older copies" line
    // names only the agent's own notes. A rules file or the user's words on that
    // list would let a recalled line replace them silently.
    it('lists only the agent own notes among the older copies', () => {
      for (const v of ['true', 'false']) {
        process.env[FLAG] = v;
        const text = buildServerInstructions();
        const line = text.split('\n').find((l) => l.includes('YOUR OWN NOTES ARE OLDER COPIES'));
        expect(line).toBeDefined();
        expect(line).toContain('a fact from your memory or your earlier answers');
        expect(line).not.toMatch(/rules file|past turn|the user/i);
      }
    });
  });
});

// In this edition's words, as the handshake sends them (`lib/edition-words.ts`).
function delivered(): string {
  return inEditionWords(buildServerInstructions());
}

describe('what the client actually receives', () => {
  const FLAG_STATES = ['true', 'false'];

  /** Every directive that must fit inside the client's budget, whichever variant is serving. */
  const LOAD_BEARING = [
    'BEFORE starting work on your',
    'YOUR OWN NOTES ARE OLDER COPIES',
    'CHECK WHAT YOU CAN SEE RIGHT NOW',
    'search again for anything it missed',
    'If you CANNOT see one, call harbor_get_knowledge',
    'compacted or truncated',
    'RECORD LEARNINGS AS YOU WORK',
    'CONVENTION',
    'PATTERN',
    'GOTCHA',
    'PREFERENCE',
    'OMIT `scope`',
    'harbor_revoke_learning',
    'THERE ARE TWO WAYS TO WRITE BACK',
    'harbor_save_how_to',
  ];

  it.each(FLAG_STATES)('fits the client budget with the flag %s', (value) => {
    process.env[FLAG] = value;
    expect(delivered().length).toBeLessThanOrEqual(INSTRUCTIONS_BUDGET);
  });

  it.each(FLAG_STATES)('delivers every load-bearing directive with the flag %s', (value) => {
    process.env[FLAG] = value;
    const kept = delivered().slice(0, INSTRUCTIONS_BUDGET);
    for (const directive of LOAD_BEARING) {
      expect(kept, `"${directive}" is not in the ${INSTRUCTIONS_BUDGET} characters the client keeps`).toContain(directive);
    }
  });

  it('delivers the promoted contract, not just a lead-in to it', () => {
    process.env[FLAG] = 'true';
    const kept = delivered().slice(0, INSTRUCTIONS_BUDGET);
    for (const directive of [
      'RECORD LEARNINGS AS YOU WORK: you extend',
      'Capture at the moment of insight',
      'FACT',
      'One finding = one record',
      "DON'T re-record what's already known",
      'If the tool says "already in',
    ]) {
      expect(kept, `"${directive}" is not in the ${INSTRUCTIONS_BUDGET} characters the client keeps`).toContain(directive);
    }
  });

  it.each(FLAG_STATES)('does not end mid-sentence with the flag %s', (value) => {
    process.env[FLAG] = value;
    const text = delivered();
    expect(text.length).toBeLessThan(INSTRUCTIONS_BUDGET);
    expect(text.trimEnd()).toMatch(/[.!?)`]$/);
  });
});
