/**
 * A PATCH cannot make a draft live while its
 * proposal waits in the review queue. Approval is the only road that checks
 * the draft against the rules already live.
 */
const findUnique = jest.fn();
jest.mock('@/lib/utils/db', () => ({
  prisma: { recommendation: { findUnique } },
}));

import { assertStatusPatchSkipsNoReview } from '@/services/review-skip-guard';

describe('assertStatusPatchSkipsNoReview', () => {
  beforeEach(() => findUnique.mockReset());

  it('refuses DRAFT -> ACTIVE while the linked proposal is PENDING: 409', async () => {
    findUnique.mockResolvedValue({ status: 'PENDING' });
    await expect(
      assertStatusPatchSkipsNoReview(
        { status: 'DRAFT', recommendationId: 'rec_1' },
        'ACTIVE'
      )
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('allows it once the proposal is resolved', async () => {
    findUnique.mockResolvedValue({ status: 'DISMISSED' });
    await expect(
      assertStatusPatchSkipsNoReview(
        { status: 'DRAFT', recommendationId: 'rec_1' },
        'ACTIVE'
      )
    ).resolves.toBeUndefined();
  });

  it('does not look anything up for edits that are not a DRAFT going live', async () => {
    const cases: Array<
      [{ status: string; recommendationId: string | null }, unknown]
    > = [
      [{ status: 'DRAFT', recommendationId: 'rec_1' }, undefined],
      [{ status: 'DRAFT', recommendationId: 'rec_1' }, 'ARCHIVED'],
      [{ status: 'ARCHIVED', recommendationId: 'rec_1' }, 'ACTIVE'],
      [{ status: 'DRAFT', recommendationId: null }, 'ACTIVE'],
    ];
    for (const [existing, status] of cases) {
      await expect(
        assertStatusPatchSkipsNoReview(existing, status)
      ).resolves.toBeUndefined();
    }
    expect(findUnique).not.toHaveBeenCalled();
  });
});
