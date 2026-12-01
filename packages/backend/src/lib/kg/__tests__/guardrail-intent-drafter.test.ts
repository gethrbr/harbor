import { generateStructuredObject } from '@harbor/ai';
import type { PIIMaskingContext, PiiPosture } from '@harbor/ai';

import { GUARDRAIL_DRAFT_MODEL } from '@/lib/constants/kg-models';
import { MAX_GUARDRAIL_TITLE } from '@/lib/kg/guardrail-drafter';
import {
  draftGuardrailsFromIntent,
  exampleFits,
  MAX_INTENT_RULES,
} from '@/lib/kg/guardrail-intent-drafter';

const PII = {
  posture: 'mask',
  context: {} as unknown as PIIMaskingContext,
} as unknown as PiiPosture;

const mockGSO = generateStructuredObject as unknown as jest.Mock;

const INTENT = 'Agents must never change AWS IAM.';

/** One rule with every field the strict schema demands, unused ones null. */
function rule(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'command',
    program: 'aws',
    argv: ['iam', 'attach-role-policy'],
    flags: null,
    anyFlags: null,
    notFlags: null,
    afterToken: null,
    minPositional: null,
    fileTool: null,
    pathGlob: null,
    notPathGlob: null,
    mcpTool: null,
    mcpServer: null,
    title: 'Agents must never change AWS IAM.',
    reason: 'Catches aws iam attach-role-policy.',
    wouldStop: ['aws iam attach-role-policy --role-name x --policy-arn y'],
    ...overrides,
  };
}

function draft(overrides: Record<string, unknown> = {}) {
  return {
    rules: [rule()],
    wouldPass: ['aws iam list-roles'],
    leftToTheRule: 'A boto3 script that calls IAM.',
    questions: [],
    ruleText: 'Agents must never change AWS IAM.',
    ...overrides,
  };
}

function answer(data: Record<string, unknown>) {
  mockGSO.mockResolvedValue({ data, usage: {} });
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('draftGuardrailsFromIntent', () => {
  it('returns each rule with only the predicates the model set', async () => {
    answer(draft());

    const result = await draftGuardrailsFromIntent({
      intent: INTENT,
      pii: PII,
    });

    expect(result).toEqual({
      outcome: 'rules',
      rules: [
        {
          kind: 'command',
          matcher: { program: 'aws', argv: ['iam', 'attach-role-policy'] },
          title: 'Agents must never change AWS IAM.',
          reason: 'Catches aws iam attach-role-policy.',
          wouldStop: [
            'aws iam attach-role-policy --role-name x --policy-arn y',
          ],
        },
      ],
      wouldPass: ['aws iam list-roles'],
      leftToTheRule: 'A boto3 script that calls IAM.',
      questions: [],
      ruleText: 'Agents must never change AWS IAM.',
    });
  });

  it('builds file and MCP matchers the server schema takes', async () => {
    answer(
      draft({
        rules: [
          rule({
            kind: 'file',
            program: null,
            argv: null,
            fileTool: 'Edit',
            pathGlob: ['**/iam/*.tf', ' '],
            notPathGlob: null,
          }),
          rule({
            kind: 'mcp',
            program: null,
            argv: null,
            mcpTool: 'create_user',
            mcpServer: ' ',
          }),
        ],
      })
    );

    const result = await draftGuardrailsFromIntent({
      intent: INTENT,
      pii: PII,
    });

    expect(result.outcome).toBe('rules');
    if (result.outcome !== 'rules') return;
    expect(result.rules.map((r) => r.matcher)).toEqual([
      { tool: 'Edit', pathGlob: ['**/iam/*.tf'] },
      { mcpTool: 'create_user' },
    ]);
  });

  it('drops a rule the schema refuses and keeps the rest', async () => {
    answer(
      draft({
        rules: [
          // the typed string, not a basename: it would match nothing
          rule({ program: 'aws iam', argv: null }),
          // a file rule with no path would match every write
          rule({ kind: 'file', program: null, argv: null, pathGlob: null }),
          // more wildcards than an old CLI can match in bounded time
          rule({
            kind: 'file',
            program: null,
            argv: null,
            pathGlob: ['**/*/*/*/*/*.tf'],
          }),
          // an MCP tool name that could carry a pattern
          rule({
            kind: 'mcp',
            program: null,
            argv: null,
            mcpTool: 'iam.*' + '|x',
          }),
          rule(),
        ],
      })
    );

    const result = await draftGuardrailsFromIntent({
      intent: INTENT,
      pii: PII,
    });

    expect(result.outcome).toBe('rules');
    if (result.outcome !== 'rules') return;
    expect(result.rules).toHaveLength(1);
    expect(result.rules[0].matcher).toEqual({
      program: 'aws',
      argv: ['iam', 'attach-role-policy'],
    });
  });

  it('keeps one of two rules with the same predicate', async () => {
    answer(draft({ rules: [rule(), rule({ title: 'Again.' })] }));

    const result = await draftGuardrailsFromIntent({
      intent: INTENT,
      pii: PII,
    });

    expect(result.outcome === 'rules' && result.rules).toHaveLength(1);
  });

  it(`caps the list at ${MAX_INTENT_RULES} rules, and the lines it shows`, async () => {
    const calls = (i: number) =>
      ['a', 'b', 'c', 'd', 'a'].map((x) => `aws iam verb-${i} --${x}`);
    const many = Array.from({ length: MAX_INTENT_RULES + 4 }, (_, i) =>
      rule({ argv: ['iam', `verb-${i}`], wouldStop: calls(i) })
    );
    answer(
      draft({
        rules: many,
        questions: ['One?', 'Two?', 'Three?'],
        wouldPass: ['x', 'x', 'y', 'z', 'w', 'v'],
      })
    );

    const result = await draftGuardrailsFromIntent({
      intent: INTENT,
      pii: PII,
    });

    if (result.outcome !== 'rules') throw new Error('expected rules');
    expect(result.rules).toHaveLength(MAX_INTENT_RULES);
    expect(result.rules[0].wouldStop).toEqual(calls(0).slice(0, 3));
    expect(result.questions).toEqual(['One?', 'Two?']);
    expect(result.wouldPass).toEqual(['x', 'y', 'z', 'w']);
  });

  it('clips a long title and falls back to the sentence for an empty one', async () => {
    answer(
      draft({
        rules: [
          rule({ title: 'x'.repeat(400) }),
          rule({ argv: ['iam', 'create-user'], title: '  ' }),
        ],
      })
    );

    const result = await draftGuardrailsFromIntent({
      intent: INTENT,
      pii: PII,
    });

    if (result.outcome !== 'rules') throw new Error('expected rules');
    expect(result.rules[0].title).toHaveLength(MAX_GUARDRAIL_TITLE);
    expect(result.rules[1].title).toBe(INTENT);
  });

  it('returns no rules, not a failure, when nothing can be caught by a pattern', async () => {
    answer(draft({ rules: [], leftToTheRule: '', ruleText: '' }));

    const result = await draftGuardrailsFromIntent({
      intent: INTENT,
      pii: PII,
    });

    expect(result).toMatchObject({
      outcome: 'rules',
      rules: [],
      leftToTheRule: null,
      ruleText: INTENT,
    });
  });

  it('never rejects: a model error is `failed`', async () => {
    mockGSO.mockRejectedValue(new Error('upstream 500'));

    await expect(
      draftGuardrailsFromIntent({ intent: INTENT, pii: PII })
    ).resolves.toEqual({ outcome: 'failed' });
  });

  it('calls the draft model at temperature 0 with the sentence and the posture', async () => {
    answer(draft());

    await draftGuardrailsFromIntent({ intent: `  ${INTENT}  `, pii: PII });

    const call = mockGSO.mock.calls[0][0];
    expect(call.provider).toBe(GUARDRAIL_DRAFT_MODEL.provider);
    expect(call.model).toBe(GUARDRAIL_DRAFT_MODEL.model);
    expect(call.temperature).toBe(0);
    expect(call.prompt).toBe(`SENTENCE:\n${INTENT}`);
    expect(call.pii).toBe(PII);
  });

  it('on a second pass, sends the last draft and the ask with the sentence', async () => {
    answer(draft());

    await draftGuardrailsFromIntent({
      intent: INTENT,
      pii: PII,
      refine: {
        previous: ['aws iam create-user', 'aws iam delete-user'],
        feedback: 'focus on access keys',
      },
    });

    const prompt: string = mockGSO.mock.calls[0][0].prompt;
    expect(prompt.startsWith(`SENTENCE:\n${INTENT}`)).toBe(true);
    expect(prompt).toContain('- aws iam create-user\n- aws iam delete-user');
    expect(prompt).toContain(
      'THE PERSON READ IT AND ASKS:\nfocus on access keys'
    );
  });

  it('drops a command rule that could never match: a flag or a query in argv, or a flag that is not one', async () => {
    answer(
      draft({
        rules: [
          rule({ program: 'psql', argv: ['-c', 'DROP'] }),
          rule({ program: 'mysql', argv: ['DROP DATABASE x'] }),
          rule({
            program: 'az',
            argv: ['network', 'dns', 'record-set'],
            anyFlags: ['add-record'],
          }),
          rule(),
        ],
      })
    );

    const result = await draftGuardrailsFromIntent({
      intent: INTENT,
      pii: PII,
    });

    if (result.outcome !== 'rules') throw new Error('expected rules');
    expect(result.rules.map((r) => r.matcher)).toEqual([
      { program: 'aws', argv: ['iam', 'attach-role-policy'] },
    ]);
  });

  it('keeps only the examples the rule really stops', async () => {
    answer(
      draft({
        rules: [
          rule({
            program: 'git',
            argv: ['push'],
            flags: ['--force'],
            wouldStop: [
              'git push --force origin main',
              'git push --force-with-lease',
              'npx git push --force',
            ],
          }),
        ],
      })
    );

    const result = await draftGuardrailsFromIntent({
      intent: INTENT,
      pii: PII,
    });

    if (result.outcome !== 'rules') throw new Error('expected rules');
    expect(result.rules[0].wouldStop).toEqual([
      'git push --force origin main',
      'npx git push --force',
    ]);
  });
});

describe('exampleFits', () => {
  it('reads argv in order, after flags and their values', () => {
    const matcher = { program: 'git', argv: ['push'] };
    expect(exampleFits(matcher, 'git -C repo push origin x')).toBe(true);
    expect(exampleFits(matcher, 'git pull')).toBe(false);
    expect(exampleFits(matcher, 'hub push')).toBe(false);
  });

  it('finds a short flag inside a cluster, and honours anyFlags and notFlags', () => {
    expect(
      exampleFits(
        { program: 'rm', anyFlags: ['-r', '--recursive'] },
        'rm -rf x'
      )
    ).toBe(true);
    expect(
      exampleFits({ program: 'rm', anyFlags: ['-r', '--recursive'] }, 'rm x')
    ).toBe(false);
    expect(
      exampleFits(
        { program: 'git', argv: ['checkout'], notFlags: ['-b'] },
        'git checkout -b feat/x'
      )
    ).toBe(false);
  });

  it('unwraps sudo, env assignments and a path to the program', () => {
    expect(
      exampleFits(
        { program: 'aws', argv: ['iam', 'create-user'] },
        'AWS_PROFILE=prod sudo /usr/local/bin/aws iam create-user --user-name x'
      )
    ).toBe(true);
  });

  it('says yes for a file or MCP rule, which it does not check', () => {
    expect(exampleFits({ mcpTool: 'create_user' }, 'anything')).toBe(true);
  });
});
