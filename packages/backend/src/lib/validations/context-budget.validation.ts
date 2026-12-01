import { z } from 'zod';

import {
  CONTEXT_MAX_CHAR_BUDGET,
  CONTEXT_MIN_CHAR_BUDGET,
} from '@/lib/constants/context-budget';

// PUT body for the char-budget
// control. `budget: null` resets to the server default; a number is range-
// checked here (the service also clamps, defense-in-depth). `nullable()`
// requires the key to be present (explicit reset), not merely omitted.
export const setCharBudgetSchema = z.object({
  budget: z
    .number()
    .int('Budget must be an integer')
    .min(
      CONTEXT_MIN_CHAR_BUDGET,
      `Budget must be at least ${CONTEXT_MIN_CHAR_BUDGET}`
    )
    .max(
      CONTEXT_MAX_CHAR_BUDGET,
      `Budget must be at most ${CONTEXT_MAX_CHAR_BUDGET}`
    )
    .nullable(),
});
