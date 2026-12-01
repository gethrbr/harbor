import type {
  PrismaClient,
  SecurityEventType,
  SecuritySeverity,
  Prisma,
} from '@prisma/client';

import logger from '@/lib/utils/logger';

export interface SecurityEvent {
  type: SecurityEventType;
  userId: string;
  conversationId?: string;
  workspaceId?: string;
  toolName?: string;
  ipAddress?: string;
  inputPreview?: string;
  violations?: string[];
  details?: Record<string, unknown>;
  severity: SecuritySeverity;
}

/**
 * Log security events to the database for monitoring and alerting.
 */
export async function logSecurityEvent(
  prisma: PrismaClient,
  event: SecurityEvent
): Promise<void> {
  const logMessage = `[SECURITY ${event.severity}] ${event.type}`;

  // Log to console
  switch (event.severity) {
    case 'CRITICAL':
    case 'HIGH':
      logger.error(logMessage, { event });
      break;
    case 'MEDIUM':
      logger.warn(logMessage, { event });
      break;
    case 'LOW':
    default:
      logger.info(logMessage, { event });
      break;
  }

  // Store in database
  try {
    await prisma.securityAuditLog.create({
      data: {
        eventType: event.type,
        severity: event.severity,
        userId: event.userId,
        conversationId: event.conversationId,
        workspaceId: event.workspaceId,
        toolName: event.toolName,
        ipAddress: event.ipAddress,
        inputPreview: event.inputPreview?.slice(0, 200),
        violations: event.violations || [],
        details: (event.details || {}) as Prisma.InputJsonValue,
      },
    });
  } catch (error) {
    logger.error('[SecurityLogger] Failed to store security event:', { error });
  }
}

/**
 * Security: why this person's
 * agents are cut off, or `null` when they are not.
 *
 * Nothing here sets the block; this reads a block set by hand.
 */
export interface AgentAccessBlock {
  /** The violation type that tripped the block, e.g. `PROMPT_INJECTION`. */
  reason: string | null;
  count: number | null;
  windowHours: number | null;
  /** ISO time of the block. */
  since: string | null;
}

export async function readAgentAccessBlock(
  prisma: PrismaClient,
  userId: string
): Promise<AgentAccessBlock | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { isBlocked: true },
  });
  if (!user?.isBlocked) return null;

  const row = await prisma.securityAuditLog.findFirst({
    where: { userId, violations: { has: 'AUTO_BLOCKED' } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, details: true },
  });
  const details = (row?.details ?? {}) as Record<string, unknown>;
  // Rows written before the type was recorded say it inside `reason`.
  const fromReason =
    typeof details.reason === 'string'
      ? /^Exceeded (\w+) threshold$/.exec(details.reason)?.[1]
      : undefined;
  const reason =
    typeof details.eventType === 'string'
      ? details.eventType
      : (fromReason ?? null);
  return {
    reason,
    count:
      typeof details.violationCount === 'number'
        ? details.violationCount
        : null,
    windowHours:
      typeof details.windowHours === 'number' ? details.windowHours : null,
    since: row ? row.createdAt.toISOString() : null,
  };
}
