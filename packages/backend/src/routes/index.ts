import { Router } from 'express';

import { apiAuthMiddleware } from '@/middleware/api-auth';
import {
  keepProjectNames,
  legacySpaceNames,
} from '@/middleware/legacy-space-names';

import alwaysOnRouter from './always-on.routes';
import conflictRouter from './conflict.routes';
import contextOverviewRouter from './context-overview.routes';
import contextQueueRouter from './context-queue.routes';
import contextSessionRouter from './context-session.routes';
import conventionRouter from './convention.routes';
import factRouter from './fact.routes';
import gettingStartedRouter from './getting-started.routes';
import guardrailRouter from './guardrail.routes';
import handoffRouter from './handoff.routes';
import healthRouter from './health';
import howToRouter from './how-to.routes';
import impactRouter from './impact.routes';
import kgRouter from './kg.routes';
import knowledgeSourceRouter from './knowledge-source.routes';
import knowledgeRouter from './knowledge.routes';
import localAuthRouter from './local-auth.routes';
import machineListRouter from './machine-list.routes';
import machineReportRouter from './machine-report.routes';
import mcpProxyRouter from './mcp-proxy.routes';
import mcpSetupRouter from './mcp-setup.routes';
import memoryMeterRouter from './memory-meter.routes';
import memoryWeekRouter from './memory-week.routes';
import outsideReposRouter from './outside-repos.routes';
import personalPreferencesRouter from './personal-preferences.routes';
import recallPreviewRouter from './recall-preview.routes';
import recommendationRouter from './recommendation.routes';
import repoBindingRouter from './repo-binding.routes';
import retirementRouter from './retirement.routes';
import runnerTokenRouter from './runner-token.routes';
import sessionLearningsRouter from './session-learnings.routes';
import sessionRulesRouter from './session-rules.routes';
import spaceReachRouter from './space-reach.routes';
import spacesRouter from './spaces.routes';
import unansweredQuestionsRouter from './unanswered-questions.routes';
import userRouter from './user.routes';
import workspaceAgentSettingsRouter from './workspace-agent-settings.routes';
import workspaceRouter from './workspace.routes';

/**
 * The API under `/v1`.
 */
export function createApiRouter(): Router {
  const router = Router();

  // ===== PUBLIC ROUTES (no auth required) =====
  router.use('/health', healthRouter);

  // Runner token exchange: trades a session token for the long-lived JWT the CLI and its hooks use
  router.use('/auth/runner-token', runnerTokenRouter);
  // The local edition's sign-in (install secret, one-time browser link).
  router.use('/auth', localAuthRouter);

  // Old field names from released clients (`projectId`) become the new ones.
  router.use(legacySpaceNames);

  // ===== INTERNAL MCP PROXY ROUTES =====
  // Must come before apiAuthMiddleware since MCP server uses internal secret auth, not user session tokens
  router.use('/mcp-proxy', mcpProxyRouter);

  // The bare-CLI / IDE `/context/*` loop (session-bundle + session-report).
  // Like /mcp-proxy these authenticate via a forwarded MCP Bearer JWT
  // (workspaceId from the claim), not user sessions, so they must mount before
  // apiAuthMiddleware.
  router.use('/context', contextSessionRouter);

  // ===== PROTECTED ROUTES (auth required) =====
  router.use(apiAuthMiddleware);

  // ===== USER-SCOPED ROUTES (no workspace context needed) =====
  router.use('/users', userRouter);
  // ===== WORKSPACE-SCOPED ROUTES =====
  router.use('/workspaces', workspaceRouter);
  // A rollout gate may gate a feature; it may never gate the API surface.
  // Released CLIs read `projectId` from these answers (`keepProjectNames`).
  router.use('/workspaces/:workspaceId/context/conventions', keepProjectNames);
  router.use('/workspaces/:workspaceId/context/guardrails', keepProjectNames);
  router.use('/workspaces/:workspaceId/context/memories', keepProjectNames);
  router.use('/workspaces/:workspaceId/context/how-tos', keepProjectNames);
  router.use(
    '/workspaces/:workspaceId/context/repo-bindings',
    keepProjectNames
  );
  router.use(
    '/workspaces/:workspaceId/context/recommendations',
    keepProjectNames
  );
  router.use('/workspaces/:workspaceId/context/conventions', conventionRouter);
  router.use('/workspaces/:workspaceId/context/guardrails', guardrailRouter);
  router.use(
    '/workspaces/:workspaceId/context/always-on-rules',
    alwaysOnRouter
  );
  router.use('/workspaces/:workspaceId/context/sources', knowledgeSourceRouter);
  router.use('/workspaces/:workspaceId/context/memories', factRouter);
  // The app's how-to list and pages.
  router.use('/workspaces/:workspaceId/context/how-tos', howToRouter);
  router.use(
    '/workspaces/:workspaceId/context/repo-bindings',
    repoBindingRouter
  );
  // How many repos each Space reaches (a re-scope's numbers).
  router.use('/workspaces/:workspaceId/context/fleet/spaces', spaceReachRouter);
  // Which Space, if any, gets work in folders with no git
  // remote. Stored as one reserved binding, so it sits beside the bindings.
  router.use(
    '/workspaces/:workspaceId/context/outside-repos',
    outsideReposRouter
  );
  // The /handoffs page.
  router.use('/workspaces/:workspaceId/handoffs', handoffRouter);
  // Brain governance: the capture mode, what waits for review, unused-rule
  // retirement. Core: one person sets their own
  // capture mode, and Brain settings read it.
  router.use(
    '/workspaces/:workspaceId/agent-settings',
    workspaceAgentSettingsRouter
  );
  // The signed-in person's own preferences, private to
  // them; never a shared surface.
  router.use(
    '/workspaces/:workspaceId/context/preferences',
    personalPreferencesRouter
  );
  // Connecting agents: MCP keys, their status and the brain's numbers.
  router.use('/workspaces/:workspaceId/context/setup', mcpSetupRouter);
  router.use(
    '/workspaces/:workspaceId/context/recommendations',
    recommendationRouter
  );
  router.use('/workspaces/:workspaceId/context/conflicts', conflictRouter);
  // The Impact Overview on Home.
  router.use('/workspaces/:workspaceId/context/impact', impactRouter);
  // The memory meter: rules repeated, mistakes blocked, corrections learned.
  router.use(
    '/workspaces/:workspaceId/context/memory-meter',
    memoryMeterRouter
  );
  // The meter's last 7 days, day by day, for the line on Home.
  router.use('/workspaces/:workspaceId/context/memory-week', memoryWeekRouter);
  // The Threads page's typing preview: what the prompt hook would send.
  router.use(
    '/workspaces/:workspaceId/context/recall-preview',
    recallPreviewRouter
  );
  // The first-run checklist.
  router.use(
    '/workspaces/:workspaceId/context/getting-started',
    gettingStartedRouter
  );
  router.use(
    '/workspaces/:workspaceId/context/overview',
    contextOverviewRouter
  );
  // The receipts subject-death wrote: what went, why, and what would have
  // made an undecidable claim decidable.
  router.use('/workspaces/:workspaceId/context/retirements', retirementRouter);
  // What Harbor learned from one chat's agent sessions (`harbor thread`).
  router.use(
    '/workspaces/:workspaceId/context/session-learnings',
    sessionLearningsRouter
  );
  // The rules one chat got, and whether anything says the agent broke them.
  router.use(
    '/workspaces/:workspaceId/context/session-rules',
    sessionRulesRouter
  );
  // The pruning + verification lanes.
  router.use('/workspaces/:workspaceId/context/queues', contextQueueRouter);
  // The questions the agents asked and nobody
  // had written down. Beside the queues because it is the same ten-minute week.
  router.use(
    '/workspaces/:workspaceId/context/unanswered',
    unansweredQuestionsRouter
  );
  // The CLI's daily machine receipt: the machine and its CLI version, which
  // /guardrails reads to warn about CLIs too old to refuse anything.
  router.use(
    '/workspaces/:workspaceId/context/sync-report',
    machineReportRouter
  );
  // What `/guardrails` still needs from the machine receipts: each machine's CLI
  // version. The rest of `/context/delivery` went with the distribution map.
  router.use('/workspaces/:workspaceId/context/machines', machineListRouter);

  // ===== SPACE-SCOPED ROUTES =====
  router.use('/spaces/:spaceId', spacesRouter);
  // The alias released CLIs rename and delete a Space through.
  router.use('/projects/:spaceId', spacesRouter);

  // The Graph page.
  router.use('/kg', kgRouter);
  // The knowledge manager: rules found on this Mac, findings, history.
  router.use('/knowledge', knowledgeRouter);

  return router;
}
