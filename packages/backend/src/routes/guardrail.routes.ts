import { Router } from 'express';

import {
  acceptSuggestions,
  createDispute,
  createGuardrail,
  deleteGuardrail,
  dismissSuggestion,
  draftGuardrail,
  draftGuardrailsFromIntent,
  draftSuggestions,
  editApprovedServers,
  getApprovedServers,
  getGuardrail,
  getGuardrailStats,
  getSyncSet,
  ingestFires,
  listFires,
  listGuardrails,
  listLibrary,
  listSuggestions,
  promoteGuardrail,
  saveRepoFacts,
  shareDryRun,
  updateGuardrail,
} from '@/controllers/guardrail.controller';
import {
  acceptSuggestionsSchema,
  approvedServersEditSchema,
  createDisputeSchema,
  createGuardrailSchema,
  dismissSuggestionSchema,
  draftGuardrailIntentSchema,
  draftGuardrailSchema,
  guardrailIdParamsSchema,
  ingestFiresSchema,
  listFiresQuerySchema,
  listGuardrailsQuerySchema,
  promoteGuardrailSchema,
  repoFactsSchema,
  shareDryRunSchema,
  statsQuerySchema,
  updateGuardrailSchema,
  workspaceParamsSchema,
} from '@/lib/validations/guardrail.validation';
import { validateSchema } from '@/lib/validations/validate-schema';
import { aiMessageRateLimiter } from '@/middleware/ai-rate-limit';

const router = Router({ mergeParams: true });

router.get(
  '/',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(listGuardrailsQuerySchema, 'query'),
  listGuardrails
);

// Every literal path is declared BEFORE `/:guardrailId`, or Express matches
// `stats` as an id and the cuid param validator rejects it with a confusing 400.
router.get(
  '/stats',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(statsQuerySchema, 'query'),
  getGuardrailStats
);

router.get(
  '/sync',
  validateSchema(workspaceParamsSchema, 'params'),
  getSyncSet
);

router.get(
  '/fires',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(listFiresQuerySchema, 'query'),
  listFires
);

router.post(
  '/fires',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(ingestFiresSchema, 'body'),
  ingestFires
);

// Round 6: what a person says about a rule from the
// machine it refused on. Neither route changes the rule.
router.post(
  '/disputes',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(createDisputeSchema, 'body'),
  createDispute
);

router.post(
  '/dry-runs',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(shareDryRunSchema, 'body'),
  shareDryRun
);

router.post(
  '/',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(createGuardrailSchema, 'body'),
  createGuardrail
);

// "Enforce this". POST because it spends a model call, not because it writes:
// nothing exists until the draft is saved through `POST /`.
router.post(
  '/draft',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(draftGuardrailSchema, 'body'),
  aiMessageRateLimiter,
  draftGuardrail
);

// Guard rules from a sentence. POST because it spends a model call; it writes
// nothing, so it asks for the grant the save will ask for.
router.post(
  '/draft-intent',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(draftGuardrailIntentSchema, 'body'),
  aiMessageRateLimiter,
  draftGuardrailsFromIntent
);

// The whole ready-made list, for the library on the page.
router.get(
  '/library',
  validateSchema(workspaceParamsSchema, 'params'),
  listLibrary
);

// Suggestions from the workspace's own work.
router.get(
  '/suggestions',
  validateSchema(workspaceParamsSchema, 'params'),
  listSuggestions
);

// POST because it spends model calls, like `/draft`, and caches what they answer.
router.post(
  '/suggestions/draft',
  validateSchema(workspaceParamsSchema, 'params'),
  aiMessageRateLimiter,
  draftSuggestions
);

// Creates guardrails that block.
router.post(
  '/suggestions/accept',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(acceptSuggestionsSchema, 'body'),
  acceptSuggestions
);

router.post(
  '/suggestions/dismiss',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(dismissSuggestionSchema, 'body'),
  dismissSuggestion
);

// The approved MCP servers list (rule B): read it, allow a server, remove one.
// The page and `harbor guardrails servers` both edit it here.
router.get(
  '/approved-servers',
  validateSchema(workspaceParamsSchema, 'params'),
  getApprovedServers
);

router.post(
  '/approved-servers',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(approvedServersEditSchema, 'body'),
  editApprovedServers
);

// The machine's scan of a repo it works in: what its repos commit.
router.put(
  '/repo-facts',
  validateSchema(workspaceParamsSchema, 'params'),
  validateSchema(repoFactsSchema, 'body'),
  saveRepoFacts
);

router.get(
  '/:guardrailId',
  validateSchema(guardrailIdParamsSchema, 'params'),
  getGuardrail
);

// Its own verb and its own route. Promotion is what can break someone's
// session; it must never be reachable as a field on a general update.
router.patch(
  '/:guardrailId/mode',
  validateSchema(guardrailIdParamsSchema, 'params'),
  validateSchema(promoteGuardrailSchema, 'body'),
  promoteGuardrail
);

// A general edit that cannot reach `mode`: changing what a rule says and
// changing what it does are separate decisions.
//
// A matcher edit is allowed at any mode, including while the rule is
// refusing. It still drops the rule's
// evidence and stamps `matcherChangedAt`, because the count described the old
// predicate.
router.patch(
  '/:guardrailId',
  validateSchema(guardrailIdParamsSchema, 'params'),
  validateSchema(updateGuardrailSchema, 'body'),
  updateGuardrail
);

// Not gated on the mode. Deleting an armed
// rule fails the safe way: the machine refuses less on the next sync. The
// recovery path from a bad promotion has to stay open, or the only way out of a
// rule nobody can work around is switching enforcement off wholesale.
router.delete(
  '/:guardrailId',
  validateSchema(guardrailIdParamsSchema, 'params'),
  deleteGuardrail
);

export default router;
