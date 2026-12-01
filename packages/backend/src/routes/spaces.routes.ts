import { Router } from 'express';

import { deleteSpace, getSpace, updateSpace } from '@/controllers/space';
import {
  deleteSpaceSchema,
  getSpaceSchema,
  updateSpaceSchema,
} from '@/lib/validations/space.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const router = Router({ mergeParams: true });

// @route GET /spaces/:spaceId
// @desc Get space details
router.get('/', validateSchema(getSpaceSchema, 'params'), getSpace);

// @route PUT /spaces/:spaceId
// @desc Update space
router.put(
  '/',
  validateSchema(getSpaceSchema, 'params'),
  validateSchema(updateSpaceSchema, 'body'),
  updateSpace
);

// @route DELETE /spaces/:spaceId
// @desc Delete space
router.delete('/', validateSchema(deleteSpaceSchema, 'params'), deleteSpace);

export default router;
