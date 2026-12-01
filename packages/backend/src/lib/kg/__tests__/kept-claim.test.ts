// A correction replaces only what it corrects.
//
// `@harbor/ai` is the manual mock from jest.config `moduleNameMapper`,
// so `generateStructuredObject` is a jest.fn driven call by call: the first call
// is the kept-claim model, the second is the classifier's check of what it kept.

import { generateStructuredObject } from '@harbor/ai';
import type { PIIMaskingContext, PiiPosture } from '@harbor/ai';

import { KG_MERGE_MODEL } from '@/lib/constants/kg-models';
import { resetVerdictCache } from '@/lib/kg/conflict-classifier';
import type { ConflictLabel } from '@/lib/kg/conflict-classifier';
import { keptClaimAfterCorrection } from '@/lib/kg/kept-claim';

// A literal posture, for the reason conflict-classifier.test.ts gives.
const PII = {
  posture: 'mask',
  context: {} as unknown as PIIMaskingContext,
} as unknown as PiiPosture;

const mockGSO = generateStructuredObject as unknown as jest.Mock;

const OLD_RULE =
  'Deploy the payments API with the Jenkins job deploy-payments, never from a laptop.';
const CORRECTION =
  'We deploy payments with the release.yml GitHub Action now, never the Jenkins job.';
const KEPT = 'Never deploy the payments API from a laptop.';

const keptReply = (kept: string | null): { data: { kept: string | null } } => ({
  data: { kept },
});
const verdictReply = (
  label: ConflictLabel
): { data: { label: ConflictLabel; confidence: number; rationale: null } } => ({
  data: { label, confidence: 0.95, rationale: null },
});

interface CallArg {
  readonly provider: string;
  readonly model: string;
  readonly prompt: string;
  readonly pii: unknown;
}
const callArg = (i: number): CallArg => mockGSO.mock.calls[i][0] as CallArg;

const run = (): Promise<string | null> =>
  keptClaimAfterCorrection({
    oldRule: OLD_RULE,
    correction: CORRECTION,
    pii: PII,
  });

describe('keptClaimAfterCorrection', () => {
  beforeEach(() => {
    mockGSO.mockReset();
    resetVerdictCache();
  });

  it('returns the claim the correction left standing once the classifier clears it', async () => {
    mockGSO
      .mockResolvedValueOnce(keptReply(KEPT))
      .mockResolvedValueOnce(verdictReply('UNRELATED'));

    await expect(run()).resolves.toBe(KEPT);

    expect(callArg(0)).toMatchObject({
      provider: KG_MERGE_MODEL.provider,
      model: KG_MERGE_MODEL.model,
      pii: PII,
    });
    expect(callArg(0).prompt).toContain(OLD_RULE);
    expect(callArg(0).prompt).toContain(CORRECTION);
    // The classifier reads the kept claim against the correction, with the
    // caller's posture, not a fresh one.
    expect(callArg(1).prompt).toContain(KEPT);
    expect(callArg(1).prompt).toContain(CORRECTION);
    expect(callArg(1).pii).toBe(PII);
  });

  it('keeps a claim the classifier calls a refinement', async () => {
    mockGSO
      .mockResolvedValueOnce(keptReply(KEPT))
      .mockResolvedValueOnce(verdictReply('REFINES'));
    await expect(run()).resolves.toBe(KEPT);
  });

  it('drops a kept claim the correction contradicts, so the part taken back cannot return', async () => {
    mockGSO
      .mockResolvedValueOnce(
        keptReply('Deploy payments with the Jenkins job deploy-payments.')
      )
      .mockResolvedValueOnce(verdictReply('CONTRADICTS'));
    await expect(run()).resolves.toBeNull();
  });

  it('drops a kept claim the correction already says', async () => {
    mockGSO
      .mockResolvedValueOnce(
        keptReply('Never use the Jenkins job for payments.')
      )
      .mockResolvedValueOnce(verdictReply('DUPLICATE'));
    await expect(run()).resolves.toBeNull();
  });

  it('returns null without a classifier call when the correction covers the whole rule', async () => {
    mockGSO.mockResolvedValueOnce(keptReply(null));
    await expect(run()).resolves.toBeNull();
    expect(mockGSO).toHaveBeenCalledTimes(1);
  });

  it('treats the whole old rule handed back as no remainder', async () => {
    mockGSO.mockResolvedValueOnce(keptReply(`  ${OLD_RULE.toUpperCase()} `));
    await expect(run()).resolves.toBeNull();
    expect(mockGSO).toHaveBeenCalledTimes(1);
  });

  it('treats a reply as long as the old rule as no remainder', async () => {
    mockGSO.mockResolvedValueOnce(keptReply(`${OLD_RULE} Always.`));
    await expect(run()).resolves.toBeNull();
    expect(mockGSO).toHaveBeenCalledTimes(1);
  });

  it('ignores a fragment too short to act on', async () => {
    mockGSO.mockResolvedValueOnce(keptReply('no laptop'));
    await expect(run()).resolves.toBeNull();
    expect(mockGSO).toHaveBeenCalledTimes(1);
  });

  it('never throws: a failed model call costs only the kept claim', async () => {
    mockGSO.mockRejectedValueOnce(new Error('upstream 500'));
    await expect(run()).resolves.toBeNull();
  });

  it('never throws when the classifier check fails', async () => {
    mockGSO
      .mockResolvedValueOnce(keptReply(KEPT))
      .mockRejectedValueOnce(new Error('classifier timeout'));
    await expect(run()).resolves.toBeNull();
  });

  it('makes no call for an empty rule or correction', async () => {
    await expect(
      keptClaimAfterCorrection({
        oldRule: '  ',
        correction: CORRECTION,
        pii: PII,
      })
    ).resolves.toBeNull();
    await expect(
      keptClaimAfterCorrection({ oldRule: OLD_RULE, correction: '', pii: PII })
    ).resolves.toBeNull();
    expect(mockGSO).not.toHaveBeenCalled();
  });
});
