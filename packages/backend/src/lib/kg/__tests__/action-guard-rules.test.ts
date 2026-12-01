import {
  ACTION_QUERIES,
  MAX_ACTION_RULES,
  asksThePerson,
  isGuardedAction,
  pickActionRules,
} from '@/lib/kg/action-guard-rules';

const SPEND_RULE =
  "Do not spend paid model or API budget on test runs or multi-run evaluations without the person's explicit approval first; state the expected cost and get a go-ahead before running them.";
const SPEND_CAP_CODE_RULE =
  'Every AI call path must ask the daily spend cap before paying a provider: call `checkSpendGate(workspaceId)` from `packages/ai/src/lib/meter-hooks.ts` first.';
const REVIEW_KEY_GOTCHA =
  "When running the PR review rig on the prod review key: add the day's spend up against what was funded first, because the Anthropic API has no balance call.";
const PREFERENCE =
  "When an agent runs paid LLM evaluations: state the dollar estimate first and wait for Person A's OK on anything past about $2.";

describe('asksThePerson', () => {
  it.each([
    SPEND_RULE,
    PREFERENCE,
    'Never send customer emails without asking the user first.',
    "Get the owner's sign-off before touching the prod database.",
  ])('is a guard: %s', (text) => {
    expect(asksThePerson(text)).toBe(true);
  });

  it.each([
    SPEND_CAP_CODE_RULE,
    REVIEW_KEY_GOTCHA,
    'Free-tier users must not be able to generate unbounded cost.',
    'Every limit must end in the visible paywall, never in a silent pause.',
  ])('is not a guard: %s', (text) => {
    expect(asksThePerson(text)).toBe(false);
  });
});

describe('pickActionRules', () => {
  it('keeps conventions and preferences that ask a person, in recall order, at most two', () => {
    const picked = pickActionRules([
      { id: 'a1', kind: 'CONVENTION', body: SPEND_RULE },
      { id: 'a2', kind: 'CONVENTION', body: SPEND_CAP_CODE_RULE },
      { id: 'a3', kind: 'GOTCHA', body: REVIEW_KEY_GOTCHA },
      { id: 'a4', kind: 'PREFERENCE', body: PREFERENCE },
      {
        id: 'a5',
        kind: 'CONVENTION',
        body: 'Ask the user before any run past $5.',
      },
    ]);
    expect(picked).toEqual([
      { id: 'a1', text: SPEND_RULE, mode: 'ask', names: [] },
      { id: 'a4', text: PREFERENCE, mode: 'ask', names: [] },
    ]);
    expect(picked.length).toBeLessThanOrEqual(MAX_ACTION_RULES);
  });

  it('a gotcha that says "approval" is still not a guard the person gives', () => {
    expect(
      pickActionRules([
        {
          id: 'g',
          kind: 'GOTCHA',
          body: "Get the person's approval or the run dies.",
        },
      ])
    ).toEqual([]);
  });

  it('returns nothing when the brain has no such rule', () => {
    expect(pickActionRules([])).toEqual([]);
  });
});

describe('the action contract', () => {
  it('knows every action the label sweep writes, and nothing else', () => {
    for (const action of [
      'spend',
      'deploy',
      'db-change',
      'push-merge',
      'delete-data',
      'publish-release',
      'send-outside',
      'secrets',
    ]) {
      expect(isGuardedAction(action)).toBe(true);
    }
    expect(isGuardedAction('send')).toBe(false);
    expect(isGuardedAction('other')).toBe(false);
    expect(isGuardedAction(undefined)).toBe(false);
  });

  it('asks with a fixed query that names the action, never a command', () => {
    expect(ACTION_QUERIES.spend).toMatch(/AI model or API budget/);
  });
});
