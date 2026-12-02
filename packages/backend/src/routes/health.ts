import { isProviderAvailable } from '@harbor/ai';
import { Router, Request, Response } from 'express';

import {
  GUARDRAIL_DRAFT_MODEL,
  KG_CONFLICT_MODEL,
  KG_CORRECTION_MODEL,
  KG_RULES_DISTILL_MODEL,
} from '../lib/constants/kg-models';
import { prisma } from '../lib/utils/db';
import logger from '../lib/utils/logger';

const router = Router();

// ── Who may see internals ──
//
// Every route on this router answers without a credential. That suits the
// probes, which cannot present one, and `/live`, `/ready` and `/` stay
// content-free.

// ── Kubernetes-style Probes ──
// These are intentionally minimal for fast response times.

/**
 * GET /health/live
 * Kubernetes liveness probe - is the process running?
 * Target: <10ms response time
 */
router.get('/live', (_req: Request, res: Response) => {
  res.status(200).json({ status: 'ok' });
});

/**
 * GET /health/ready
 * Kubernetes readiness probe - is the server ready to accept traffic?
 * Checks database connectivity only.
 * Target: <100ms response time
 */
router.get('/ready', async (_req: Request, res: Response) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({ status: 'ready', database: 'connected' });
  } catch (error) {
    // The reason goes to the log, not to whoever asked: this route needs no
    // credential, and a driver's message can name hosts, users and paths.
    logger.warn('[health] readiness check: the database did not answer', {
      error,
    });
    res.status(503).json({
      status: 'not_ready',
      database: 'disconnected',
      error: 'Database check failed',
    });
  }
});

/**
 * GET /health
 * Public liveness endpoint. The body carries no internals.
 */
router.get('/', (_req: Request, res: Response) => {
  // Whether Harbor's own model checks have a key, so `harbor doctor` can say
  // who does them, and whether the Guardrails page can draft rules from a
  // sentence (it needs the draft model's key; without one the box is hidden).
  res.status(200).json({
    status: 'healthy',
    aiKey: localAiKey(),
    guardrailDrafts: isProviderAvailable(GUARDRAIL_DRAFT_MODEL.provider),
  });
});

/**
 * Whether the providers Harbor's own model checks call have a key: `none`
 * (the agent does the checks), `some`, or `all`.
 */
function localAiKey(): 'none' | 'some' | 'all' {
  const providers = new Set(
    [
      KG_CONFLICT_MODEL,
      KG_CORRECTION_MODEL,
      KG_RULES_DISTILL_MODEL,
      GUARDRAIL_DRAFT_MODEL,
    ].map((m) => m.provider)
  );
  const keyed = [...providers].filter((p) => isProviderAvailable(p)).length;
  if (keyed === 0) return 'none';
  return keyed === providers.size ? 'all' : 'some';
}

export default router;
