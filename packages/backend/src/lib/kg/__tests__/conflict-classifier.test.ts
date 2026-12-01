import { generateStructuredObject } from '@harbor/ai';
import type { PIIMaskingContext, PiiPosture } from '@harbor/ai';

import type { ModelChoice } from '@/lib/constants/kg-models';
import {
  classifyConflictPair,
  getVerdictCacheStats,
  resetVerdictCache,
} from '@/lib/kg/conflict-classifier';
import type { ConflictLabel } from '@/lib/kg/conflict-classifier';

const PII_CONTEXT = {} as unknown as PIIMaskingContext;
const PII = {
  posture: 'mask',
  context: PII_CONTEXT,
} as unknown as PiiPosture;

const mockGSO = generateStructuredObject as unknown as jest.Mock;

const ESC: ModelChoice = {
  provider: 'anthropic',
  model: 'claude-sonnet-4-escalation-test',
};

interface CallArg {
  readonly provider: string;
  readonly model: string;
  readonly prompt: string;
}

const verdict = (
  label: ConflictLabel,
  confidence: number,
  rationale: string | null = null
): {
  data: { label: ConflictLabel; confidence: number; rationale: string | null };
} => ({
  data: { label, confidence, rationale },
});

const callArg = (i: number): CallArg => mockGSO.mock.calls[i][0] as CallArg;

describe('classifyConflictPair', () => {
  beforeEach(() => {
    mockGSO.mockReset();
    resetVerdictCache();
  });

  it('takes the first verdict when confidence is above the escalation floor', async () => {
    mockGSO.mockResolvedValueOnce(verdict('CONTRADICTS', 0.92));
    const out = await classifyConflictPair(
      'Deploy on Fridays',
      'Never deploy on Fridays',
      { escalate: ESC, pii: PII, confirm: false }
    );
    expect(out.label).toBe('CONTRADICTS');
    expect(mockGSO).toHaveBeenCalledTimes(1);
  });

  it('escalates a low-confidence verdict to the frontier model and takes the second answer', async () => {
    mockGSO
      .mockResolvedValueOnce(verdict('CONTRADICTS', 0.4)) // cheap tier unsure
      .mockResolvedValueOnce(verdict('REFINES', 0.95)); // frontier corrects
    const out = await classifyConflictPair('a', 'b', {
      escalate: ESC,
      pii: PII,
      confirm: false,
    });
    expect(out.label).toBe('REFINES');
    expect(mockGSO).toHaveBeenCalledTimes(2);
    expect(callArg(1).model).toBe(ESC.model); // second call used the frontier tier
  });

  it('sends the escalated call to the ESCALATION TARGET provider, not the base call provider', async () => {
    mockGSO
      .mockResolvedValueOnce(verdict('CONTRADICTS', 0.3))
      .mockResolvedValueOnce(verdict('REFINES', 0.95));

    await classifyConflictPair('a', 'b', {
      pii: PII,
      confirm: false,
      provider: 'openai',
      model: 'cheap-tier-test',
      escalate: ESC,
    });

    expect(callArg(0)).toMatchObject({
      provider: 'openai',
      model: 'cheap-tier-test',
    });
    expect(callArg(1)).toMatchObject({
      provider: ESC.provider,
      model: ESC.model,
    });
  });

  it('does NOT escalate a low-confidence verdict when no escalation target is set', async () => {
    mockGSO.mockResolvedValueOnce(verdict('CONTRADICTS', 0.2));
    const out = await classifyConflictPair('a', 'b', {
      pii: PII,
      confirm: false,
    });
    expect(out.label).toBe('CONTRADICTS');
    expect(mockGSO).toHaveBeenCalledTimes(1);
  });

  it('propagates a model rejection instead of swallowing it (so the caller falls back safely)', async () => {
    mockGSO.mockRejectedValueOnce(new Error('api down'));
    await expect(
      classifyConflictPair('a', 'b', { pii: PII, confirm: false })
    ).rejects.toThrow('api down');
  });

  it('sends a long rule whole, so a claim in its middle is classified', async () => {
    mockGSO.mockResolvedValueOnce(verdict('CONTRADICTS', 0.9));
    const body = `${'context '.repeat(60)}competitors do not capture automatically ${'more context '.repeat(40)}`;
    await classifyConflictPair(body, 'mem0 captures automatically', {
      pii: PII,
      confirm: false,
    });

    const prompt = callArg(0).prompt;
    expect(prompt).toContain('competitors do not capture automatically');
    expect(prompt).not.toContain('…');
  });

  it('head+tail truncates past the learning cap so a trailing negation survives the prompt', async () => {
    mockGSO.mockResolvedValueOnce(verdict('UNRELATED', 0.9));
    const longHead = 'x'.repeat(9000);
    const body = `${longHead} but never deploy on friday`;
    await classifyConflictPair(body, 'short rule', {
      pii: PII,
      confirm: false,
    });

    const prompt = callArg(0).prompt;
    expect(prompt).toContain('never deploy on friday'); // tail preserved
    expect(prompt).toContain('…'); // truncation marker present
    expect(prompt).not.toContain('x'.repeat(8500)); // head-only slice would keep 9000 x's
  });

  it('short-circuits an empty incumbent to UNRELATED confidence 1 WITHOUT an LLM call', async () => {
    const out = await classifyConflictPair('', 'x', {
      pii: PII,
      confirm: false,
    });
    expect(out.label).toBe('UNRELATED');
    expect(out.confidence).toBe(1);
    expect(mockGSO).not.toHaveBeenCalled();
  });

  it('short-circuits a whitespace-only challenger to UNRELATED confidence 1 WITHOUT an LLM call', async () => {
    const out = await classifyConflictPair('x', '   ', {
      pii: PII,
      confirm: false,
    });
    expect(out.label).toBe('UNRELATED');
    expect(out.confidence).toBe(1);
    expect(mockGSO).not.toHaveBeenCalled();
  });

  describe('verdict cache', () => {
    it('serves a repeated pair from cache instead of paying for a second call', async () => {
      mockGSO.mockResolvedValue(verdict('CONTRADICTS', 0.95));

      const first = await classifyConflictPair(
        'Deploy on Fridays',
        'Never deploy on Fridays',
        { pii: PII, confirm: false }
      );
      const second = await classifyConflictPair(
        'Deploy on Fridays',
        'Never deploy on Fridays',
        { pii: PII, confirm: false }
      );

      expect(second).toEqual(first);
      expect(mockGSO).toHaveBeenCalledTimes(1);
      expect(getVerdictCacheStats()).toMatchObject({ hits: 1, misses: 1 });
    });

    it('does not confuse the two sides: swapping incumbent and challenger is a different pair', async () => {
      mockGSO
        .mockResolvedValueOnce(verdict('REFINES', 0.9))
        .mockResolvedValueOnce(verdict('CONTRADICTS', 0.9));

      const forward = await classifyConflictPair(
        'general rule',
        'narrow exception',
        { pii: PII, confirm: false }
      );
      const reversed = await classifyConflictPair(
        'narrow exception',
        'general rule',
        { pii: PII, confirm: false }
      );

      expect(forward.label).toBe('REFINES');
      expect(reversed.label).toBe('CONTRADICTS');
      expect(mockGSO).toHaveBeenCalledTimes(2);
    });

    it('keys on the model, so a model override re-asks rather than reusing the cheap tier answer', async () => {
      mockGSO
        .mockResolvedValueOnce(verdict('UNRELATED', 0.9))
        .mockResolvedValueOnce(verdict('CONTRADICTS', 0.9));

      await classifyConflictPair('a rule', 'another rule', {
        pii: PII,
        confirm: false,
      });
      const other = await classifyConflictPair('a rule', 'another rule', {
        pii: PII,
        confirm: false,
        model: 'some-other-model',
      });

      expect(other.label).toBe('CONTRADICTS');
      expect(mockGSO).toHaveBeenCalledTimes(2);
    });

    it('caches the ESCALATED verdict, so a repeat does not re-pay for the frontier call', async () => {
      // The escalation is the expensive half. Caching the first-pass verdict
      // instead would re-run it on every repeat and save nothing that matters.
      mockGSO
        .mockResolvedValueOnce(verdict('REFINES', 0.2))
        .mockResolvedValueOnce(verdict('CONTRADICTS', 0.88));

      const first = await classifyConflictPair('x rule', 'y rule', {
        pii: PII,
        confirm: false,
        escalate: ESC,
      });
      expect(first.label).toBe('CONTRADICTS');
      expect(mockGSO).toHaveBeenCalledTimes(2);

      const second = await classifyConflictPair('x rule', 'y rule', {
        pii: PII,
        confirm: false,
        escalate: ESC,
      });
      expect(second.label).toBe('CONTRADICTS');
      expect(mockGSO).toHaveBeenCalledTimes(2); // no third call
    });

    it('does not cache a failure: a transient API error must not poison the pair', async () => {
      mockGSO.mockRejectedValueOnce(new Error('api down'));
      await expect(
        classifyConflictPair('p rule', 'q rule', { pii: PII, confirm: false })
      ).rejects.toThrow('api down');

      mockGSO.mockResolvedValueOnce(verdict('DUPLICATE', 0.91));
      const retry = await classifyConflictPair('p rule', 'q rule', {
        pii: PII,
        confirm: false,
      });
      expect(retry.label).toBe('DUPLICATE');
    });
  });
});

describe('the posture comes from the caller', () => {
  it('forwards the exact context it was handed', async () => {
    mockGSO.mockResolvedValueOnce(verdict('CONTRADICTS', 0.9));

    await classifyConflictPair('a rule here', 'another rule here', {
      pii: PII,
    });

    const sent = mockGSO.mock.calls[0][0] as {
      pii: { posture: string; context: unknown };
    };
    expect(sent.pii.posture).toBe('mask');
    expect(sent.pii.context).toBe(PII_CONTEXT);
  });
});

describe('the subject check on a first-pass CONTRADICTS', () => {
  const contradicts = {
    data: { label: 'CONTRADICTS', confidence: 0.9, rationale: 'opposed' },
  };
  const same = {
    data: {
      existingSubject: 'installing dependencies',
      newSubject: 'installing dependencies',
      sameSubject: true,
    },
  };

  beforeEach(() => {
    mockGSO.mockReset();
    resetVerdictCache();
  });

  it('keeps CONTRADICTS when both rules are about the same thing', async () => {
    mockGSO.mockResolvedValueOnce(contradicts).mockResolvedValueOnce(same);
    const verdict = await classifyConflictPair('Use npm.', 'Use pnpm.', {
      pii: PII,
    });
    expect(verdict.label).toBe('CONTRADICTS');
    expect(mockGSO).toHaveBeenCalledTimes(2);
    expect(mockGSO.mock.calls[1]?.[0]?.schemaName).toBe('SubjectCheck');
    expect(mockGSO.mock.calls[1]?.[0]?.pii).toBe(PII);
  });

  it('calls it UNRELATED when they are about different things', async () => {
    mockGSO.mockResolvedValueOnce(contradicts).mockResolvedValueOnce({
      data: {
        existingSubject: 'merging PRs in context-tax',
        newSubject: 'sending outreach',
        sameSubject: false,
      },
    });
    const verdict = await classifyConflictPair(
      'Merge with --squash.',
      'Nope.',
      {
        pii: PII,
      }
    );
    expect(verdict.label).toBe('UNRELATED');
    expect(verdict.rationale).toContain('merging PRs in context-tax');
  });

  it('calls it UNRELATED when the new rule does not say what it applies to', async () => {
    mockGSO.mockResolvedValueOnce(contradicts).mockResolvedValueOnce({
      data: { existingSubject: 'merging', newSubject: null, sameSubject: true },
    });
    const verdict = await classifyConflictPair(
      'Merge with --squash.',
      'Nope.',
      {
        pii: PII,
      }
    );
    expect(verdict.label).toBe('UNRELATED');
  });

  it('keeps the verdict when the check fails, so a failed check drops no reversal', async () => {
    mockGSO
      .mockResolvedValueOnce(contradicts)
      .mockRejectedValueOnce(new Error('timeout'));
    const verdict = await classifyConflictPair('Use npm.', 'Use pnpm.', {
      pii: PII,
    });
    expect(verdict.label).toBe('CONTRADICTS');
  });

  it('never runs on any other label', async () => {
    mockGSO.mockResolvedValueOnce({
      data: { label: 'REFINES', confidence: 0.9, rationale: 'narrower' },
    });
    await classifyConflictPair('All deploys need CI.', 'Docs may skip CI.', {
      pii: PII,
    });
    expect(mockGSO).toHaveBeenCalledTimes(1);
  });

  it('runs once for a repeated pair: the checked verdict is what is cached', async () => {
    mockGSO.mockResolvedValueOnce(contradicts).mockResolvedValueOnce(same);
    await classifyConflictPair('Use npm.', 'Use pnpm.', { pii: PII });
    await classifyConflictPair('Use npm.', 'Use pnpm.', { pii: PII });
    expect(mockGSO).toHaveBeenCalledTimes(2);
  });

  it('is skipped when the caller opts out, without sharing that cache entry', async () => {
    mockGSO.mockResolvedValueOnce(contradicts);
    await classifyConflictPair('Use npm.', 'Use pnpm.', {
      pii: PII,
      confirm: false,
    });
    expect(mockGSO).toHaveBeenCalledTimes(1);
    mockGSO.mockResolvedValueOnce(contradicts).mockResolvedValueOnce(same);
    await classifyConflictPair('Use npm.', 'Use pnpm.', { pii: PII });
    expect(mockGSO).toHaveBeenCalledTimes(3);
  });
});
