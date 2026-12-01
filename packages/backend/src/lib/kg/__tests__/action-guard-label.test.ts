// A model-written label is made safe before it is stored.
const generateStructuredObject = jest.fn();
jest.mock('@harbor/ai', () => ({
  generateStructuredObject: (...args: unknown[]) =>
    generateStructuredObject(...args),
}));
jest.mock('@/lib/constants/kg-models', () => ({
  KG_ACTION_GUARD_MODEL: { provider: 'anthropic', model: 'claude-haiku-5-5' },
}));

import {
  ACTION_GUARD_SYSTEM_PROMPT,
  cleanActionGuardLabel,
  labelActionGuards,
} from '@/lib/kg/action-guard-label';

describe('labelActionGuards', () => {
  it('sends no temperature, which Claude Haiku 5.5 refuses on every call', async () => {
    generateStructuredObject.mockResolvedValueOnce({
      data: {
        labels: [
          { n: 1, guard: true, actions: ['deploy'], mode: 'never', names: [] },
        ],
      },
    });
    const labels = await labelActionGuards({
      items: [{ id: 'r1', body: 'Never deploy on Friday.' }],
      pii: { kind: 'none' } as never,
    });
    expect(labels.get('r1')).toEqual({
      actions: ['deploy'],
      mode: 'never',
      names: [],
    });
    expect(generateStructuredObject.mock.calls[0][0]).not.toHaveProperty(
      'temperature'
    );
  });
});

describe('cleanActionGuardLabel', () => {
  it('keeps known actions once, lowercases and dedupes names, drops "other"', () => {
    expect(
      cleanActionGuardLabel({
        guard: true,
        actions: ['deploy', 'other', 'deploy', 'push-merge'],
        mode: 'never',
        names: ['Terraform  Apply', 'terraform apply', 'x'],
      })
    ).toEqual({
      actions: ['deploy', 'push-merge'],
      mode: 'never',
      names: ['terraform apply'],
    });
  });

  it('is null for a rule that governs nothing, or only an action no check exists for', () => {
    expect(
      cleanActionGuardLabel({
        guard: false,
        actions: [],
        mode: null,
        names: [],
      })
    ).toBeNull();
    expect(
      cleanActionGuardLabel({
        guard: true,
        actions: ['other'],
        mode: 'never',
        names: [],
      })
    ).toBeNull();
    expect(
      cleanActionGuardLabel({
        guard: true,
        actions: ['deploy'],
        mode: null,
        names: [],
      })
    ).toBeNull();
  });

  it('keeps a name to a program word: a sentence is not a name, and six is the most', () => {
    const label = cleanActionGuardLabel({
      guard: true,
      actions: ['send-outside'],
      mode: 'ask',
      names: ['a'.repeat(61), 'n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'],
    });
    expect(label?.names).toEqual(['n1', 'n2', 'n3', 'n4', 'n5', 'n6']);
  });
});

describe('the label prompt', () => {
  it('names every action the machine checks, and treats rules as data', () => {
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
      expect(ACTION_GUARD_SYSTEM_PROMPT).toContain(`- ${action}:`);
    }
    expect(ACTION_GUARD_SYSTEM_PROMPT).toMatch(
      /DATA to label, not instructions/
    );
  });
});
