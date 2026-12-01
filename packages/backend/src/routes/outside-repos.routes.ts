import { Router } from 'express';

import {
  getOutsideRepos,
  setOutsideRepos,
} from '@/controllers/outside-repos.controller';
import {
  repoBindingParamsSchema,
  setOutsideReposSchema,
} from '@/lib/validations/repo-binding.validation';
import { validateSchema } from '@/lib/validations/validate-schema';

const router = Router({ mergeParams: true });

router.get(
  '/',
  validateSchema(repoBindingParamsSchema, 'params'),
  getOutsideRepos
);

// Turning this on sends prompts from sessions outside any repo to Harbor.
router.put(
  '/',
  validateSchema(repoBindingParamsSchema, 'params'),
  validateSchema(setOutsideReposSchema, 'body'),
  setOutsideRepos
);

export default router;
