import { RecommendationType } from '@prisma/client';

/**
 * Proposal types nothing creates or approves any more. Old rows of these types
 * can still sit in a database; every review list and count leaves them out.
 */
export const RETIRED_RECOMMENDATION_TYPES: RecommendationType[] = [
  RecommendationType.SKILL,
];
