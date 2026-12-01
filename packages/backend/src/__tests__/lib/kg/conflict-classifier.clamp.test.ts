/**
 * The classify prompt carries at most 2,000 chars of each
 * body (its head and its tail), not the 8,000 a learning may be: this is the
 * highest-volume KG path, and the verdict cache keys on the clamped prompt.
 */
const generateStructuredObject = jest.fn();
jest.mock('@harbor/ai', () => ({
  ...jest.requireActual('@harbor/ai'),
  __esModule: true,
  generateStructuredObject: (...args: unknown[]) =>
    generateStructuredObject(...args),
}));

import {
  classifyConflictPair,
  resetVerdictCache,
} from '@/lib/kg/conflict-classifier';

const PII = {
  posture: 'attested',
  claim: 'no-third-party-text',
  why: 'synthetic bodies',
} as const;

/** The EXISTING-rule half of the last prompt sent. */
function incumbentSent(): string {
  const call = generateStructuredObject.mock.calls.at(-1)?.[0] as {
    prompt: string;
  };
  return call.prompt.slice(
    'EXISTING rule: '.length,
    call.prompt.indexOf('\n\nNEW rule:')
  );
}

beforeEach(() => {
  resetVerdictCache();
  generateStructuredObject.mockReset();
  generateStructuredObject.mockResolvedValue({
    data: { label: 'UNRELATED', confidence: 1, rationale: 'test' },
  });
});

describe('conflict classifier · how much of a rule the prompt carries', () => {
  it('sends a rule under the cap whole', async () => {
    const body = `${'a'.repeat(1_500)} never on Friday`;
    await classifyConflictPair(body, 'short rule', { pii: PII });
    expect(incumbentSent()).toBe(body);
  });

  it('cuts a 2,500-char rule to 2,000, keeping its head and its tail', async () => {
    const head = 'H'.repeat(1_000);
    const middle = 'M'.repeat(500);
    const tail = 'T'.repeat(1_000);
    await classifyConflictPair(head + middle + tail, 'short rule', {
      pii: PII,
    });
    expect(incumbentSent()).toBe(`${head} … ${tail}`);
  });
});
