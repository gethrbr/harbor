import { generateStructuredObject } from '@harbor/ai';
import type { PIIMaskingContext, PiiPosture } from '@harbor/ai';

import { GUARDRAIL_DRAFT_MODEL } from '@/lib/constants/kg-models';
import {
  draftGuardrailMatcher,
  MAX_GUARDRAIL_TITLE,
} from '@/lib/kg/guardrail-drafter';

const PII_CONTEXT = {} as unknown as PIIMaskingContext;
const PII = {
  posture: 'mask',
  context: PII_CONTEXT,
} as unknown as PiiPosture;

const mockGSO = generateStructuredObject as unknown as jest.Mock;

const RULE =
  'Never run `prisma migrate reset` against harbor_dev, it wipes the seed data.';

/** Every field the strict schema demands, unused ones null. */
function modelDraft(overrides: Record<string, unknown> = {}) {
  return {
    bindable: true,
    program: 'prisma',
    argv: ['migrate', 'reset'],
    flags: null,
    anyFlags: null,
    notFlags: null,
    afterToken: null,
    minPositional: null,
    title: 'It wipes the seed data.',
    reason: 'Catches prisma migrate reset.',
    ...overrides,
  };
}

function answer(data: Record<string, unknown>) {
  mockGSO.mockResolvedValue({ data, usage: {} });
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('draftGuardrailMatcher', () => {
  it('returns the matcher with only the predicates the model set', async () => {
    answer(modelDraft());

    const draft = await draftGuardrailMatcher({ pii: PII, ruleBody: RULE });

    expect(draft).toEqual({
      outcome: 'matcher',
      matcher: { program: 'prisma', argv: ['migrate', 'reset'] },
      title: 'It wipes the seed data.',
      reason: 'Catches prisma migrate reset.',
    });
  });

  it('keeps the narrowing predicates, trimmed, and drops empty tokens', async () => {
    answer(
      modelDraft({
        program: ' git ',
        argv: ['checkout', ' '],
        flags: null,
        notFlags: ['-b'],
        afterToken: ' -- ',
        minPositional: 1,
      })
    );

    const draft = await draftGuardrailMatcher({ pii: PII, ruleBody: RULE });

    expect(draft).toMatchObject({
      outcome: 'matcher',
      matcher: {
        program: 'git',
        argv: ['checkout'],
        notFlags: ['-b'],
        afterToken: '--',
        minPositional: 1,
      },
    });
  });

  it('never carries an id: the page names the rule when it is saved', async () => {
    answer(modelDraft());

    const draft = await draftGuardrailMatcher({ pii: PII, ruleBody: RULE });

    expect(draft.outcome === 'matcher' && 'id' in draft.matcher).toBe(false);
  });

  it('clips the title to what Guardrail.title holds', async () => {
    answer(modelDraft({ title: 'x'.repeat(MAX_GUARDRAIL_TITLE + 50) }));

    const draft = await draftGuardrailMatcher({ pii: PII, ruleBody: RULE });

    expect(draft.outcome === 'matcher' && draft.title?.length).toBe(
      MAX_GUARDRAIL_TITLE
    );
  });

  it('answers unbindable with the model’s reason', async () => {
    answer(
      modelDraft({
        bindable: false,
        program: null,
        argv: null,
        title: null,
        reason: 'A naming rule, not a command.',
      })
    );

    const draft = await draftGuardrailMatcher({
      pii: PII,
      ruleBody: 'Use named exports.',
    });

    expect(draft).toEqual({
      outcome: 'unbindable',
      reason: 'A naming rule, not a command.',
    });
  });

  it('says why when an unbindable answer comes back with no reason', async () => {
    answer(modelDraft({ bindable: false, reason: '  ' }));

    const draft = await draftGuardrailMatcher({ pii: PII, ruleBody: RULE });

    expect(draft).toEqual({
      outcome: 'unbindable',
      reason: 'This rule does not name a command to stop.',
    });
  });

  it.each([
    ['no program', { program: null }],
    ['a blank program', { program: '  ' }],
    ['the typed string as the program', { program: 'npx prisma' }],
    ['a path as the program', { program: './node_modules/.bin/prisma' }],
    ['minPositional past the schema bound', { minPositional: 50 }],
    ['a negative minPositional', { minPositional: -1 }],
  ])('fails, rather than drafting, on %s', async (_label, overrides) => {
    answer(modelDraft(overrides));

    const draft = await draftGuardrailMatcher({ pii: PII, ruleBody: RULE });

    expect(draft).toEqual({ outcome: 'failed' });
  });

  it('fails instead of rejecting when the model call throws', async () => {
    mockGSO.mockRejectedValue(new Error('upstream 500'));

    await expect(
      draftGuardrailMatcher({ pii: PII, ruleBody: RULE })
    ).resolves.toEqual({ outcome: 'failed' });
  });

  it('asks the pinned model at temperature 0 with the rule whole', async () => {
    answer(modelDraft());

    await draftGuardrailMatcher({ pii: PII, ruleBody: `  ${RULE}  ` });

    expect(mockGSO).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: GUARDRAIL_DRAFT_MODEL.provider,
        model: GUARDRAIL_DRAFT_MODEL.model,
        temperature: 0,
        prompt: `RULE:\n${RULE}`,
      })
    );
  });

  it('tells the model a package script call is matched as typed', async () => {
    answer(modelDraft());

    await draftGuardrailMatcher({ pii: PII, ruleBody: RULE });

    const { systemPrompt } = mockGSO.mock.calls[0][0];
    expect(systemPrompt).not.toMatch(/can never be matched/);
    expect(systemPrompt).not.toMatch(
      /names only a package script, it is unbindable/
    );
    expect(systemPrompt).toContain(
      'program "npm" and argv starting "run", "db:reset"'
    );
  });

  it('forwards the caller’s metering and PII posture by identity', async () => {
    answer(modelDraft());
    const meter = {
      workspaceId: 'ws_1',
      userId: 'usr_owner',
      feature: 'guardrail_draft' as const,
    };

    await draftGuardrailMatcher({ pii: PII, meter, ruleBody: RULE });

    const args = mockGSO.mock.calls[0][0];
    expect(args.meter).toBe(meter);
    expect(args.pii).toBe(PII);
  });
});
