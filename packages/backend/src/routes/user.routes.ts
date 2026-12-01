import express from 'express';

import {
  getCurrentUser,
  updatePreferences,
  updateUser,
} from '../controllers/user.controller';
import { updateUserSchema } from '../lib/validations/user.validation';
import { validateSchema } from '../lib/validations/validate-schema';

/**
 * `/users/me`, the signed-in person's own profile, in every edition.
 * Account delete, browser sessions, the avatar upload and signing out every
 * CLI and agent are hosted only
 * (the hosted account routes, mounted at the same `/users` by
 * `cloud/cloud-routes.ts`; no path is on both).
 */
const router = express.Router();

// User routes
router.get('/me', getCurrentUser);
// There is no `GET /users/:id`: it would return any user's full record to any
// authenticated user. Lookups by id are an operator route.
router.patch('/me', validateSchema(updateUserSchema, 'body'), updateUser);
router.patch('/me/preferences', updatePreferences);

export default router;
