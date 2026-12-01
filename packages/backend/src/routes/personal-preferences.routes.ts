import { Router } from 'express';

import {
  deleteMyPreference,
  listMyPreferences,
} from '@/controllers/personal-preferences.controller';
import {
  preferenceIdParamsSchema,
  preferencesParamsSchema,
} from '@/lib/validations/personal-preferences.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

/** The signed-in person's own preferences. See the controller. */
const router = Router({ mergeParams: true });

router.get(
  '/',
  validateSchema(preferencesParamsSchema, 'params'),
  listMyPreferences
);

router.delete(
  '/:id',
  validateSchema(preferenceIdParamsSchema, 'params'),
  deleteMyPreference
);

export default router;
