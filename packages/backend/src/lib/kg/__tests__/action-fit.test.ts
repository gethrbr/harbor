// Which of an action's rules apply to the exact call. Look 1 reads the
// whole list, look 2 judges only its yes answers one by one, and the answer is never a rule the
// caller did not send.
const generateStructuredObject = jest.fn();
jest.mock('@harbor/ai', () => ({
  generateStructuredObject: (...args: unknown[]) =>
    generateStructuredObject(...args),
}));
jest.mock('@/lib/constants/kg-models', () => ({
  KG_ACTION_FIT_MODEL: { provider: 'anthropic', model: 'claude-haiku-5-5' },
}));

import {
  ACTION_FIT_EACH_PROMPT,
  ACTION_FIT_LIST_PROMPT,
  actionFitPrompt,
  fitActionRules,
  pickedRules,
} from '@/lib/kg/action-fit';

const RULES = [
  { id: 'r1', body: 'Never push to a PR unless the full CI job is green.' },
  { id: 'r2', body: 'Cancel the CI runs right after opening a test PR.' },
  {
    id: 'r3',
    body: 'Before fixing a red CI gate on master, check gh pr list.',
  },
];
const pii = { kind: 'none' } as never;

beforeEach(() => generateStructuredObject.mockReset());

describe('actionFitPrompt', () => {
  it('lists the rules then the call for look 1, the call then the rules for look 2', () => {
    const one = actionFitPrompt(
      1,
      'push-merge',
      'git push origin feat/x',
      '/r',
      RULES
    );
    expect(one.indexOf('<rule n="1">')).toBeLessThan(one.indexOf('<command'));
    expect(one).toContain('Which of the rules above apply');
    const two = actionFitPrompt(
      2,
      'push-merge',
      'git push origin feat/x',
      '/r',
      RULES
    );
    expect(two.indexOf('<command')).toBeLessThan(two.indexOf('<rule n="1">'));
    expect(two).toContain('<rule n="3">');
  });

  it('cuts the command and keeps a quote out of the cwd attribute', () => {
    const p = actionFitPrompt(1, 'spend', 'x'.repeat(5000), '/a"b<c>', RULES);
    expect(p).toContain('cwd="/abc"');
    expect(p).not.toContain('x'.repeat(2001));
  });
});

describe('pickedRules', () => {
  it('keeps only numbers that name a rule sent, in list order', () => {
    expect(pickedRules(RULES, [3, 1, 9, 0, -1])).toEqual([RULES[0], RULES[2]]);
  });
});

describe('fitActionRules', () => {
  it('asks look 2 only about look 1 yes answers, and returns its picks', async () => {
    generateStructuredObject
      .mockResolvedValueOnce({ data: { apply: [1, 3] } })
      .mockResolvedValueOnce({ data: { apply: [1] } });
    const ids = await fitActionRules({
      action: 'push-merge',
      command: 'git push origin feat/x',
      rules: RULES,
      pii,
    });
    expect(ids).toEqual(['r1']);
    expect(generateStructuredObject).toHaveBeenCalledTimes(2);
    const [first, second] = generateStructuredObject.mock.calls.map(
      (c) => c[0]
    );
    expect(first.systemPrompt).toBe(ACTION_FIT_LIST_PROMPT);
    expect(second.systemPrompt).toBe(ACTION_FIT_EACH_PROMPT);
    expect(second.prompt).toContain(RULES[0]!.body);
    expect(second.prompt).toContain(RULES[2]!.body);
    expect(second.prompt).not.toContain(RULES[1]!.body);
    expect(first.pii).toBe(pii);
    // Claude Haiku 5.5 refuses `temperature`: a call carrying it fails every time.
    expect(first).not.toHaveProperty('temperature');
    expect(second).not.toHaveProperty('temperature');
  });

  it('stops after one call when look 1 says none apply', async () => {
    generateStructuredObject.mockResolvedValueOnce({ data: { apply: [] } });
    expect(
      await fitActionRules({
        action: 'push-merge',
        command: 'git push',
        rules: RULES,
        pii,
      })
    ).toEqual([]);
    expect(generateStructuredObject).toHaveBeenCalledTimes(1);
  });

  it('makes no call with no rules or no command', async () => {
    expect(
      await fitActionRules({
        action: 'spend',
        command: 'node x.mjs',
        rules: [],
        pii,
      })
    ).toEqual([]);
    expect(
      await fitActionRules({
        action: 'spend',
        command: '  ',
        rules: RULES,
        pii,
      })
    ).toEqual([]);
    expect(generateStructuredObject).not.toHaveBeenCalled();
  });

  it('throws when the model call fails, so the caller shows nothing', async () => {
    generateStructuredObject.mockRejectedValueOnce(new Error('timeout'));
    await expect(
      fitActionRules({
        action: 'spend',
        command: 'node x.mjs',
        rules: RULES,
        pii,
      })
    ).rejects.toThrow('timeout');
  });
});
