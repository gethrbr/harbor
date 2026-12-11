import { Router, RequestHandler } from 'express';

import {
  actionFitBodySchema,
  actionRulesQuerySchema,
  agentGuardrailsQuerySchema,
  correctionBodySchema,
  handoffListQuerySchema,
  handoffPickBodySchema,
  handoffPickParamsSchema,
  handoffSaveBodySchema,
  loopMetricsQuerySchema,
  sessionBundleBodySchema,
  sessionReportBodySchema,
} from '@/lib/validations/context-session.validation';
import { validateSchema } from '@/lib/validations/validate-schema';
import { keepProjectNames } from '@/middleware/legacy-space-names';

import {
  getAgentGuardrails,
  postAgentGuardrailFires,
} from '../controllers/agent-api.controller';
import { postAgentSessionEvent } from '../controllers/agent-sessions.controller';
import {
  getActionRules,
  postActionFit,
  getLoopMetrics,
  postCorrection,
  postSessionBundle,
  postSessionReport,
} from '../controllers/context-session.controller';
import {
  getHandoffs,
  postHandoff,
  postHandoffPick,
} from '../controllers/handoff.controller';

// CLI / IDE KG parity - the bare-CLI / IDE `/context/*` loop endpoints.
//
// Both authenticate INLINE via the forwarded MCP Bearer JWT (workspaceId from
// the claim only) and carry NO `x-mcp-secret` gate: the pasted workspace-
// scoped token is the credential, exactly like the `/mcp-proxy` bearer routes.
// This router therefore mounts BEFORE
// `apiAuthMiddleware` in routes/index.ts (mirror the `/mcp-proxy` precedent).
//
// Each route checks its body, query and path against a schema
// (`context-session.validation.ts`) before the handler reads the token, so a
// malformed request gets the usual 400 without a database read.
const router = Router({ mergeParams: true });

const wrap =
  (
    fn: (
      req: Parameters<RequestHandler>[0],
      res: Parameters<RequestHandler>[1]
    ) => Promise<void>
  ): RequestHandler =>
  async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };

// Eager first-prompt ranked recall.
router.post(
  '/session-bundle',
  validateSchema(sessionBundleBodySchema, 'body'),
  wrap(postSessionBundle)
);
// Server-authoritative usage reinforcement.
router.post(
  '/session-report',
  validateSchema(sessionReportBodySchema, 'body'),
  wrap(postSessionReport)
);

// A correction the person typed, read for its rule
// after the 202 (the hook never waits on the model).
router.post(
  '/correction',
  validateSchema(correctionBodySchema, 'body'),
  wrap(postCorrection)
);
// The loop's four numbers, for `harbor doctor`. Read-only, same claim
// -scoped auth: a caller can only ever ask about their own sessions.
router.get(
  '/loop-metrics',
  keepProjectNames,
  validateSchema(loopMetricsQuerySchema, 'query'),
  wrap(getLoopMetrics)
);
// The workspace's rules that ask a person before an action (`?action=spend`),
// read by the CLI when it sees an agent about to take it. Only the action's name is sent.
router.get(
  '/action-rules',
  validateSchema(actionRulesQuerySchema, 'query'),
  wrap(getActionRules)
);
// Which of those rules apply to the exact call (the command, redacted
// and masked, is read by a model and not stored).
router.post(
  '/action-fit',
  validateSchema(actionFitBodySchema, 'body'),
  wrap(postActionFit)
);

// The guardrail rules, read by the CLI's guardrail sync.
router.get(
  '/guardrails',
  keepProjectNames,
  validateSchema(agentGuardrailsQuerySchema, 'query'),
  wrap(getAgentGuardrails)
);
// What those rules stopped, from a container with no runner token.
// The signed-in route is
// `POST /workspaces/:id/context/guardrails/fires`. The handler checks the body
// against `ingestFiresSchema` itself, after the token.
router.post('/agent/guardrails/fires', wrap(postAgentGuardrailFires));

// The session row the hooks report while a session runs. The handler checks
// the body against its own schema, after the token.
router.post('/agent/sessions/events', wrap(postAgentSessionEvent));

// Harbor Handoffs: a person's own hooks save where a session stands, and
// their next session, in any agent, lists and picks it. A person's own token only.
router.post(
  '/handoffs',
  validateSchema(handoffSaveBodySchema, 'body'),
  wrap(postHandoff)
);
router.get(
  '/handoffs',
  validateSchema(handoffListQuerySchema, 'query'),
  wrap(getHandoffs)
);
router.post(
  '/handoffs/:id/pick',
  validateSchema(handoffPickParamsSchema, 'params'),
  validateSchema(handoffPickBodySchema, 'body'),
  wrap(postHandoffPick)
);

export default router;
