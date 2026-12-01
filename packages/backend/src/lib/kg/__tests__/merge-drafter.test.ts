import { generateStructuredObject } from '@harbor/ai';
import type { PIIMaskingContext, PiiPosture } from '@harbor/ai';

import { KG_MERGE_MODEL } from '@/lib/constants/kg-models';
import { draftMergedRule, stitchBodies } from '@/lib/kg/merge-drafter';

const PII_CONTEXT = {} as unknown as PIIMaskingContext;
const PII = {
  posture: 'mask',
  context: PII_CONTEXT,
} as unknown as PiiPosture;

const mockGSO = generateStructuredObject as unknown as jest.Mock;

const A = 'Feature gates here fail CLOSED.';
const B = 'Feature gates here fail OPEN, so a gated rollout is inert.';

beforeEach(() => {
  jest.clearAllMocks();
});

describe('draftMergedRule', () => {
  it('returns the model’s rule, marked as a real draft', async () => {
    mockGSO.mockResolvedValue({
      data: {
        body: '  Gates fail CLOSED; a gated rollout is inert.  ',
        reconciliation: 'kept A',
      },
      usage: {},
    });

    const draft = await draftMergedRule({
      pii: PII,
      incumbentBody: A,
      challengerBody: B,
    });

    expect(draft).toEqual({
      body: 'Gates fail CLOSED; a gated rollout is inert.',
      fallback: false,
    });
  });

  it('sends BOTH rules whole: a clamped middle is a deleted constraint', async () => {
    // Deliberately unlike the classifier, which head+tail-clamps at 400 chars.
    // Clamping is safe for "do these disagree"; it is not safe when the answer
    // must carry every constraint both rules state.
    const longA = `${'a'.repeat(2_000)} MUST rotate the key quarterly.`;
    mockGSO.mockResolvedValue({
      data: { body: 'x', reconciliation: null },
      usage: {},
    });

    await draftMergedRule({
      pii: PII,
      incumbentBody: longA,
      challengerBody: B,
    });

    const prompt = mockGSO.mock.calls[0][0].prompt as string;
    expect(prompt).toContain('MUST rotate the key quarterly.');
    expect(prompt).toContain(B);
    expect(prompt).not.toContain('…');
  });

  it('asks the escalation-tier model at temperature 0', async () => {
    // temperature 0 so a retried request cannot replace a draft the owner is
    // already editing with a different rule.
    mockGSO.mockResolvedValue({
      data: { body: 'x', reconciliation: null },
      usage: {},
    });

    await draftMergedRule({
      pii: PII,
      incumbentBody: A,
      challengerBody: B,
    });

    expect(mockGSO.mock.calls[0][0]).toMatchObject({
      provider: KG_MERGE_MODEL.provider,
      model: KG_MERGE_MODEL.model,
      temperature: 0,
    });
  });

  it('forwards the meter context so the spend lands in the write-spend numerator', async () => {
    mockGSO.mockResolvedValue({
      data: { body: 'x', reconciliation: null },
      usage: {},
    });

    await draftMergedRule({
      pii: PII,
      incumbentBody: A,
      challengerBody: B,
      meter: {
        workspaceId: 'ws_1',
        userId: 'usr_1',
        feature: 'conflict_merge',
      },
    });

    expect(mockGSO.mock.calls[0][0].meter).toMatchObject({
      feature: 'conflict_merge',
    });
  });

  it('stitches both rules when the model call throws: never rejects', async () => {
    mockGSO.mockRejectedValue(new Error('502 from the provider'));

    const draft = await draftMergedRule({
      pii: PII,
      incumbentBody: A,
      challengerBody: B,
    });

    expect(draft).toEqual({ body: stitchBodies(A, B), fallback: true });
  });

  it('treats an empty draft as a failure: a blank box is less than nothing', async () => {
    mockGSO.mockResolvedValue({
      data: { body: '   ', reconciliation: null },
      usage: {},
    });

    const draft = await draftMergedRule({
      pii: PII,
      incumbentBody: A,
      challengerBody: B,
    });

    expect(draft).toEqual({ body: stitchBodies(A, B), fallback: true });
  });
});

describe('stitchBodies', () => {
  it('keeps both rules whole, current rule first: the order the card shows', () => {
    expect(stitchBodies(`  ${A}  `, `  ${B}  `)).toBe(`${A}\n\n${B}`);
  });
});

describe('the posture comes from the caller', () => {
  it('forwards the exact context it was handed', async () => {
    mockGSO.mockResolvedValueOnce({ data: { body: 'a merged rule body' } });

    await draftMergedRule({
      pii: PII,
      incumbentBody: 'Deploy on Fridays',
      challengerBody: 'Never deploy on Fridays',
    });

    const sent = mockGSO.mock.calls[0][0] as {
      pii: { posture: string; context: unknown };
    };
    expect(sent.pii.posture).toBe('mask');
    expect(sent.pii.context).toBe(PII_CONTEXT);
  });
});
