import {
  createDisputeSchema,
  ingestFiresSchema,
  promoteGuardrailSchema,
  shareDryRunSchema,
} from '@/lib/validations/guardrail.validation';

const GUARDRAIL_ID = 'clx0abcdefghijklmnopqrstu';

describe('guardrail promote, fire, dispute and share schemas', () => {
  it.each([
    ['OBSERVE', true],
    ['HOLD', true],
    ['BLOCK', true],
    ['WARN', false],
  ])('lets a rule be moved to %s: %s', (mode, ok) => {
    expect(promoteGuardrailSchema.safeParse({ mode }).success).toBe(ok);
  });

  describe('a fire', () => {
    const fire = {
      candidateKey: 'git-reset-hard',
      mode: 'BLOCK',
      program: 'git',
      via: 'direct',
      firedAt: '2026-10-05T09:00:00.000Z',
    };
    const parse = (over: Record<string, unknown>) =>
      ingestFiresSchema.safeParse({ fires: [{ ...fire, ...over }] });

    it('carries a HOLD mode and an exception reason, trimmed', () => {
      const result = parse({
        mode: 'HOLD',
        exceptionReason: '  scratch commit ',
      });
      expect(result.success).toBe(true);
      expect(result.success && result.data.fires[0]?.exceptionReason).toBe(
        'scratch commit'
      );
    });

    it('stays valid with no reason at all, as every ordinary fire is', () => {
      expect(parse({}).success).toBe(true);
    });

    it.each([
      ['an empty reason', '   '],
      ['a reason longer than the column', 'x'.repeat(201)],
    ])('refuses %s', (_label, exceptionReason) => {
      expect(parse({ exceptionReason }).success).toBe(false);
    });
  });

  // Harbor Guard Part 3: the agent and the machine, each held to a shape that carries
  // nothing else, and the alert channel as an id alone.
  describe('Harbor Guard block alerts', () => {
    const fire = {
      candidateKey: 'read-cloud-credentials',
      mode: 'BLOCK',
      program: 'cat',
      via: 'direct',
      firedAt: '2026-11-14T14:02:00.000Z',
    };
    const parse = (over: Record<string, unknown>) =>
      ingestFiresSchema.safeParse({ fires: [{ ...fire, ...over }] });

    // A made-up machine.json id: a UUID, as the CLI mints one.
    const MACHINE_ID = '0b5c2f1e-6d4a-4c1b-9e8f-1a2b3c4d5e6f';
    it('accepts a known agent and a machine id, and neither', () => {
      expect(
        parse({
          agent: 'cursor',
          machineKey: MACHINE_ID,
        }).success
      ).toBe(true);
      expect(parse({}).success).toBe(true);
      expect(parse({ agent: 'antigravity' }).success).toBe(true);
    });

    it.each([
      ['an agent outside the list', { agent: 'dana-laptop' }],
      [
        'a machine id shaped like a path',
        { machineKey: '/Users/dana/.harbor' },
      ],
      ['a machine id longer than the column', { machineKey: 'x'.repeat(65) }],
    ])('refuses %s', (_label, over) => {
      expect(parse(over).success).toBe(false);
    });
  });

  describe('a dispute', () => {
    const dispute = {
      candidateKey: 'git-reset-hard',
      guardrailId: GUARDRAIL_ID,
      reason: 'the release branch takes force-pushes',
      mode: 'HOLD',
      targetClass: 'source',
      vendor: 'codex',
    };

    it('accepts the rule, the bucket, the vendor, the mode and a sentence', () => {
      expect(createDisputeSchema.safeParse(dispute).success).toBe(true);
      expect(
        createDisputeSchema.safeParse({
          candidateKey: 'git-reset-hard',
          reason: 'wrong',
        }).success
      ).toBe(true);
    });

    it('accepts a refusal from a Devin session', () => {
      expect(
        createDisputeSchema.safeParse({ ...dispute, vendor: 'devin' }).success
      ).toBe(true);
    });

    it('accepts a refusal from an Antigravity CLI session', () => {
      expect(
        createDisputeSchema.safeParse({ ...dispute, vendor: 'antigravity' })
          .success
      ).toBe(true);
    });

    it.each([
      ['the refused command', { command: 'git reset --hard HEAD~1' }],
      ['a path', { path: '/Users/someone/repo' }],
      ['an unknown bucket', { targetClass: 'catastrophic' }],
      ['an unknown vendor', { vendor: 'windsurf' }],
      ['no reason', { reason: '   ' }],
      ['a reason past 500 characters', { reason: 'x'.repeat(501) }],
      ['a row id that is not one', { guardrailId: '../etc' }],
    ])('refuses %s, rather than stripping it', (_label, over) => {
      expect(
        createDisputeSchema.safeParse({ ...dispute, ...over }).success
      ).toBe(false);
    });
  });

  describe('a dry run', () => {
    const dryRun = {
      candidateKey: 'git-reset-hard',
      days: 30,
      matched: 7,
      total: 200,
    };

    it('is a window and two counts', () => {
      expect(shareDryRunSchema.safeParse(dryRun).success).toBe(true);
    });

    it.each([
      ['more matched than read', { matched: 201 }],
      ['a window of no days', { days: 0 }],
      ['a window past a year', { days: 366 }],
      ['a fractional count', { total: 200.5 }],
      ['an example of what matched', { examples: ['git reset --hard'] }],
    ])('refuses %s', (_label, over) => {
      expect(shareDryRunSchema.safeParse({ ...dryRun, ...over }).success).toBe(
        false
      );
    });
  });
});
