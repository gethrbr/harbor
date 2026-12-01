-- The local edition's baseline:
-- the core schema, as `prisma migrate diff --from-empty` writes it from
-- `core.snapshot.prisma`, plus the hand-written tail below. Later changes come
-- from `node scripts/oss/local-migration.mjs --new <name>`.

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "LLMProvider" AS ENUM ('OPENAI', 'ANTHROPIC', 'GEMINI');

-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('INTEGRATION_EXPIRED', 'CONFLICT_NEEDS_DECISION', 'PROPOSALS_AWAITING_REVIEW', 'WEEKLY_BRAIN_DIGEST', 'KNOWLEDGE_MAY_BE_STALE', 'KNOWLEDGE_RETIRED_UNUSED', 'GUARDRAIL_DISPUTED', 'RULE_REPLACED', 'HANDOFF_RECEIVED');

-- CreateEnum
CREATE TYPE "AuthProvider" AS ENUM ('LOCAL', 'GOOGLE', 'GITHUB', 'MICROSOFT', 'AI_EMPLOYEE');

-- CreateEnum
CREATE TYPE "IntegrationProvider" AS ENUM ('GOOGLE_DRIVE', 'DROPBOX', 'ONEDRIVE', 'SLACK', 'GITHUB', 'NOTION', 'GMAIL', 'GOOGLE_CALENDAR', 'OUTLOOK_MAIL', 'OUTLOOK_CALENDAR', 'FIGMA', 'GITLAB', 'LINEAR', 'JIRA', 'CONFLUENCE', 'GRANOLA', 'SENTRY');

-- CreateEnum
CREATE TYPE "SyncStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCESS', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "Visibility" AS ENUM ('PRIVATE', 'TEAM', 'SELECTIVE', 'PUBLIC');

-- CreateEnum
CREATE TYPE "SecurityEventType" AS ENUM ('PROMPT_INJECTION', 'JAILBREAK_ATTEMPT', 'ACCESS_DENIED', 'RATE_LIMIT_EXCEEDED', 'TOOL_BLOCKED', 'INVALID_INPUT', 'PII_DETECTED', 'SUSPICIOUS_PATTERN', 'WORKSPACE_CREATED');

-- CreateEnum
CREATE TYPE "SecuritySeverity" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL');

-- CreateEnum
CREATE TYPE "ExternalAgentStatus" AS ENUM ('ACTIVE', 'REVOKED');

-- CreateEnum
CREATE TYPE "AgentConnectionType" AS ENUM ('MCP_POLL', 'WEBSOCKET', 'WEBHOOK');

-- CreateEnum
CREATE TYPE "ConventionCategory" AS ENUM ('CODING', 'TESTING', 'ARCHITECTURE', 'TOOLING', 'STYLE', 'WORKFLOW', 'OTHER');

-- CreateEnum
CREATE TYPE "ConventionSource" AS ENUM ('MANUAL', 'CORRECTION', 'IMPORTED', 'EXTRACTED');

-- CreateEnum
CREATE TYPE "AtomDomainClass" AS ENUM ('ENGINEERING', 'NON_ENGINEERING');

-- CreateEnum
CREATE TYPE "ConventionStatus" AS ENUM ('ACTIVE', 'DRAFT', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "ContextScopeLevel" AS ENUM ('WORKSPACE', 'PROJECT');

-- CreateEnum
CREATE TYPE "RecommendationStatus" AS ENUM ('PENDING', 'APPROVED', 'DISMISSED');

-- CreateEnum
CREATE TYPE "RecommendationType" AS ENUM ('CONVENTION', 'TEAM_MEMORY', 'SKILL', 'PATTERN', 'GOTCHA');

-- CreateEnum
CREATE TYPE "RecommendationSourceType" AS ENUM ('CHAT', 'PR_REVIEW', 'TASK', 'MANUAL', 'SLACK', 'EMAIL', 'CALENDAR', 'TRANSCRIPT', 'NOTION', 'GOOGLE_DRIVE', 'LINEAR', 'ASK', 'CONFLUENCE', 'JIRA', 'SENTRY');

-- CreateEnum
CREATE TYPE "RecommendationConfidence" AS ENUM ('HIGH', 'MEDIUM', 'LOW');

-- CreateEnum
CREATE TYPE "KGEventType" AS ENUM ('INJECTION', 'RETRIEVAL', 'REVIEW_CATCH', 'REINFORCEMENT', 'ADMITTED', 'RETIRED');

-- CreateEnum
CREATE TYPE "InjectionSurface" AS ENUM ('CHAT', 'TASK', 'PR_REVIEW');

-- CreateEnum
CREATE TYPE "InjectionOutcome" AS ENUM ('OK', 'EMPTY', 'DEGRADED_NO_BINDING', 'DEGRADED_KG_FAIL', 'OFFLINE');

-- CreateEnum
CREATE TYPE "ContextOutboxKind" AS ENUM ('CONVENTION_UPSERT', 'CONVENTION_REVOKE', 'TEAM_MEMORY_UPSERT', 'TEAM_MEMORY_REVOKE', 'TEAM_MEMORY_CHUNK_UPSERT', 'SKILL_UPSERT', 'SKILL_REVOKE', 'S3_MANIFEST_PROJECT', 'CONVENTION_GRADUATE', 'ATOM_SUPERSEDE_PROPAGATE', 'ATOM_EMBED');

-- CreateEnum
CREATE TYPE "ContextOutboxStatus" AS ENUM ('PENDING', 'DONE', 'FAILED');

-- CreateEnum
CREATE TYPE "ContextEntityType" AS ENUM ('CONVENTION', 'SKILL', 'TEAM_MEMORY', 'RECOMMENDATION', 'KNOWLEDGE_SOURCE');

-- CreateEnum
CREATE TYPE "ContextAction" AS ENUM ('CREATE', 'APPROVE', 'DISMISS', 'EDIT', 'ARCHIVE', 'RESCOPE', 'OWNER_CHANGE');

-- CreateEnum
CREATE TYPE "ConflictEntityType" AS ENUM ('CONVENTION', 'SKILL', 'TEAM_MEMORY');

-- CreateEnum
CREATE TYPE "ConflictDetector" AS ENUM ('LEXICAL', 'NLI', 'LLM', 'HUMAN', 'AGENT');

-- CreateEnum
CREATE TYPE "ConflictLabel" AS ENUM ('CONTRADICTS', 'REFINES', 'DUPLICATE', 'UNRELATED');

-- CreateEnum
CREATE TYPE "ConflictResolution" AS ENUM ('PENDING', 'KEEP_INCUMBENT', 'KEEP_CHALLENGER', 'BOTH_KEPT', 'ROUTED', 'MERGED');

-- CreateEnum
CREATE TYPE "ConflictDecider" AS ENUM ('LADDER_CERTIFIED', 'LADDER_AUTHORITY', 'LADDER_CONFIDENCE', 'LADDER_CORROBORATION', 'LADDER_RECENCY', 'OWNER');

-- CreateEnum
CREATE TYPE "KnowledgeSourceType" AS ENUM ('FILE', 'URL');

-- CreateEnum
CREATE TYPE "KnowledgeSourceStatus" AS ENUM ('ACTIVE', 'PAUSED', 'ERROR');

-- CreateEnum
CREATE TYPE "TeamMemoryType" AS ENUM ('FEEDBACK', 'PROJECT', 'REFERENCE');

-- CreateEnum
CREATE TYPE "HowToStatus" AS ENUM ('PENDING', 'ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "HowToRevisionStatus" AS ENUM ('LIVE', 'HELD', 'REJECTED');

-- CreateEnum
CREATE TYPE "HowToAuthorKind" AS ENUM ('AGENT', 'PERSON');

-- CreateEnum
CREATE TYPE "DocumentDestinationStatus" AS ENUM ('DRAFT', 'PUBLISHING', 'PUBLISHED', 'FAILED');

-- CreateEnum
CREATE TYPE "ContextTargetKind" AS ENUM ('REPO', 'SPACE_PEOPLE', 'WORKSPACE_PEOPLE');

-- CreateEnum
CREATE TYPE "LearningKind" AS ENUM ('CONVENTION', 'PATTERN', 'GOTCHA', 'TEAM_MEMORY');

-- CreateEnum
CREATE TYPE "ContextPayloadKind" AS ENUM ('SKILL', 'DOCUMENT');

-- CreateEnum
CREATE TYPE "MachineFileState" AS ENUM ('OURS', 'FORKED', 'MISSING', 'UNVERIFIABLE');

-- CreateEnum
CREATE TYPE "MachineSkillOwner" AS ENUM ('HARBOR', 'OTHER_TOOL', 'NOBODY');

-- CreateEnum
CREATE TYPE "GuardrailMode" AS ENUM ('OBSERVE', 'WARN', 'BLOCK', 'HOLD');

-- CreateEnum
CREATE TYPE "GuardrailOrigin" AS ENUM ('GENERATED', 'AUTHORED');

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "avatar" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "emailVerified" TIMESTAMP(3),
    "isBlocked" BOOLEAN NOT NULL DEFAULT false,
    "agentTokensValidAfter" TIMESTAMP(3),
    "lastLoginAt" TIMESTAMP(3),
    "provider" "AuthProvider",
    "preferences" JSONB DEFAULT '{}',
    "identityId" TEXT,
    "timezone" TEXT,
    "isAIEmployee" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspace_agent_settings" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "agentsEnabled" BOOLEAN NOT NULL DEFAULT true,
    "allowedMode" TEXT NOT NULL DEFAULT 'all_members',
    "allowedUserIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "maxConcurrentRunsPerUser" INTEGER NOT NULL DEFAULT 2,
    "maxDailyRunsPerUser" INTEGER NOT NULL DEFAULT 20,
    "reviewPolicy" TEXT NOT NULL DEFAULT 'none',
    "chatWritePolicy" TEXT NOT NULL DEFAULT 'approve_all',
    "kgAutoMode" TEXT NOT NULL DEFAULT 'hybrid',
    "learnFromCorrections" BOOLEAN NOT NULL DEFAULT true,
    "unusedRuleRetireDays" INTEGER,
    "unusedRuleRetireSetById" TEXT,
    "unusedRuleRetireSetAt" TIMESTAMP(3),
    "unusedRuleRetireExemptKinds" "LearningKind"[] DEFAULT ARRAY[]::"LearningKind"[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workspace_agent_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspaces" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "icon" TEXT,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "image" TEXT,
    "ownerId" TEXT NOT NULL,
    "logo" TEXT,
    "dependenciesEnabled" BOOLEAN NOT NULL DEFAULT true,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "workingDays" INTEGER[] DEFAULT ARRAY[1, 2, 3, 4, 5]::INTEGER[],
    "workingHoursStart" TEXT NOT NULL DEFAULT '09:00',
    "workingHoursEnd" TEXT NOT NULL DEFAULT '18:00',
    "contextVersion" INTEGER NOT NULL DEFAULT 0,
    "contextCharBudget" INTEGER,

    CONSTRAINT "workspaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Project" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "icon" TEXT,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "lastRecallAt" TIMESTAMP(3),
    "workspaceId" TEXT NOT NULL,

    CONSTRAINT "Project_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "token_usage" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "workspaceId" TEXT,
    "projectId" TEXT,
    "conversationId" TEXT,
    "provider" "LLMProvider" NOT NULL,
    "model" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL,
    "outputTokens" INTEGER NOT NULL,
    "totalTokens" INTEGER NOT NULL,
    "cost" DOUBLE PRECISION,
    "requestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "metadata" JSONB DEFAULT '{}',
    "cacheReadTokens" INTEGER,
    "cacheWriteTokens" INTEGER,
    "conversationTurn" INTEGER,
    "kind" TEXT NOT NULL DEFAULT 'completion',
    "latencyMs" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'ok',

    CONSTRAINT "token_usage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cron_locks" (
    "job_name" TEXT NOT NULL,
    "locked_at" TIMESTAMP(3),
    "locked_by" TEXT,
    "expires_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cron_locks_pkey" PRIMARY KEY ("job_name")
);

-- CreateTable
CREATE TABLE "security_audit_logs" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "eventType" "SecurityEventType" NOT NULL,
    "severity" "SecuritySeverity" NOT NULL,
    "userId" TEXT NOT NULL,
    "conversationId" TEXT,
    "workspaceId" TEXT,
    "toolName" TEXT,
    "ipAddress" TEXT,
    "inputPreview" TEXT,
    "violations" TEXT[],
    "details" JSONB,

    CONSTRAINT "security_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "integration_user_mappings" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "externalEmail" TEXT,
    "externalName" TEXT,
    "externalHandle" TEXT,
    "externalAvatarUrl" TEXT,
    "userId" TEXT,
    "confidence" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "linkDecidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "integration_user_mappings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "external_agents" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "apiKeyHash" TEXT,
    "apiKeyPrefix" TEXT,
    "status" "ExternalAgentStatus" NOT NULL DEFAULT 'ACTIVE',
    "connectionType" "AgentConnectionType" NOT NULL DEFAULT 'MCP_POLL',
    "webhookUrl" TEXT,
    "webhookSecret" TEXT,
    "preferredRuntime" TEXT DEFAULT 'claude_local',
    "routingPreference" TEXT DEFAULT 'auto',
    "allowedProviders" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "maxParallelTasks" INTEGER NOT NULL DEFAULT 5,
    "userId" TEXT,
    "serviceConfig" JSONB,
    "workspaceId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "lastActiveAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "external_agents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_runs" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "workspaceId" TEXT,
    "title" TEXT,
    "priority" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3) NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "exitCode" INTEGER,
    "success" BOOLEAN NOT NULL,
    "model" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "cacheReadTokens" INTEGER,
    "cacheCreationTokens" INTEGER,
    "costUsd" DOUBLE PRECISION,
    "routedTier" TEXT,
    "routedModel" TEXT,
    "routedReason" TEXT,
    "baselineCostUsd" DOUBLE PRECISION,
    "runnerUserId" TEXT,
    "runnerDeviceName" TEXT,
    "kind" TEXT,
    "userInstructions" TEXT,
    "previousRunId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conventions" (
    "id" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "category" "ConventionCategory" NOT NULL,
    "source" "ConventionSource" NOT NULL DEFAULT 'MANUAL',
    "status" "ConventionStatus" NOT NULL DEFAULT 'ACTIVE',
    "kind" "LearningKind" NOT NULL DEFAULT 'CONVENTION',
    "domain" "AtomDomainClass",
    "originRepoUrl" TEXT,
    "context" TEXT,
    "injectionCount" INTEGER NOT NULL DEFAULT 0,
    "scopeLevel" "ContextScopeLevel" NOT NULL DEFAULT 'WORKSPACE',
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT,
    "projectIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdById" TEXT NOT NULL,
    "authorIdentityId" TEXT,
    "recommendationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "sourceId" TEXT,
    "agentRole" TEXT,
    "ownerId" TEXT,
    "lastReviewedAt" TIMESTAMP(3),
    "lastServedAt" TIMESTAMP(3),
    "autoApproved" BOOLEAN NOT NULL DEFAULT false,
    "autoProvisional" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3),
    "alwaysInject" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "conventions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mcp_connections" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "tokenJti" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'unknown',
    "clientId" TEXT,
    "lastActiveAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "injectionCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "mcp_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "recommendations" (
    "id" TEXT NOT NULL,
    "type" "RecommendationType" NOT NULL DEFAULT 'CONVENTION',
    "body" TEXT NOT NULL,
    "category" "ConventionCategory",
    "domain" "AtomDomainClass",
    "originRepoUrl" TEXT,
    "status" "RecommendationStatus" NOT NULL DEFAULT 'PENDING',
    "uniqueUserCount" INTEGER NOT NULL DEFAULT 1,
    "s3Key" TEXT,
    "workspaceId" TEXT NOT NULL,
    "resolvedById" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "sourceType" "RecommendationSourceType",
    "sourceId" TEXT,
    "sourceUrl" TEXT,
    "confidence" "RecommendationConfidence",
    "relatedAtomIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "bodyHash" VARCHAR(64),
    "suppressedAt" TIMESTAMP(3),
    "capturedBy" VARCHAR(80),
    "provenance" JSONB,
    "expiresAt" TIMESTAMP(3),
    "originatorId" TEXT,
    "holdReason" VARCHAR(40),
    "scopeLevel" "ContextScopeLevel",
    "projectId" TEXT,

    CONSTRAINT "recommendations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kg_events" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT,
    "type" "KGEventType" NOT NULL,
    "atomId" TEXT NOT NULL,
    "taskAtomId" TEXT,
    "runId" TEXT,
    "sessionId" TEXT,
    "prNumber" INTEGER,
    "weight" DOUBLE PRECISION,
    "metadata" JSONB,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kg_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "atom_reality_checks" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "atomId" TEXT NOT NULL,
    "signalKind" TEXT NOT NULL,
    "verdict" TEXT NOT NULL,
    "evidence" TEXT NOT NULL,
    "signalRef" TEXT,
    "reference" TEXT,
    "authoredBy" TEXT,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "atom_reality_checks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "atom_reality_flips" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "atomId" TEXT NOT NULL,
    "signalKind" TEXT NOT NULL,
    "fromVerdict" TEXT,
    "toVerdict" TEXT NOT NULL,
    "evidence" TEXT NOT NULL,
    "signalRef" TEXT,
    "reference" TEXT,
    "authoredBy" TEXT,
    "flippedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "atom_reality_flips_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "atom_retirement_events" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "atomId" TEXT NOT NULL,
    "conventionId" TEXT,
    "teamMemoryId" TEXT,
    "outcome" TEXT NOT NULL,
    "cause" TEXT NOT NULL,
    "evidence" TEXT NOT NULL,
    "signalKind" TEXT NOT NULL,
    "signalRef" TEXT,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "atom_retirement_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "atom_retirements" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "atomId" TEXT NOT NULL,
    "conventionId" TEXT,
    "teamMemoryId" TEXT,
    "outcome" TEXT NOT NULL,
    "cause" TEXT NOT NULL,
    "undecidableReason" TEXT,
    "evidence" TEXT NOT NULL,
    "signalKind" TEXT NOT NULL,
    "signalRef" TEXT,
    "reposInScope" INTEGER NOT NULL DEFAULT 0,
    "citationCount" INTEGER,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "atom_retirements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spawn_injection_logs" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT,
    "sessionId" TEXT NOT NULL,
    "surface" "InjectionSurface" NOT NULL,
    "bundleHash" TEXT NOT NULL,
    "atomIds" TEXT[],
    "atomCount" INTEGER NOT NULL,
    "charBudget" INTEGER NOT NULL DEFAULT 0,
    "charsUsed" INTEGER NOT NULL DEFAULT 0,
    "latencyMs" INTEGER NOT NULL DEFAULT 0,
    "scopeChain" JSONB NOT NULL,
    "mcpClaims" JSONB NOT NULL,
    "outcome" "InjectionOutcome" NOT NULL,
    "failureNote" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spawn_injection_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "session_retrieval_logs" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT,
    "projectId" TEXT,
    "repoBindingId" TEXT,
    "sessionId" TEXT,
    "source" TEXT NOT NULL,
    "surface" TEXT,
    "atomIds" TEXT[],
    "ordinals" INTEGER[],
    "ranks" INTEGER[],
    "queryTokens" TEXT[],
    "blockChars" INTEGER,
    "drainedAt" TIMESTAMP(3),
    "suppressedReason" TEXT,
    "rerankMode" TEXT,
    "rerankTopBefore" TEXT,
    "rerankTopAfter" TEXT,
    "rerankDisplaced" INTEGER,
    "rerankDropped" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "session_retrieval_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "retrieval_query_samples" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT,
    "userId" TEXT,
    "sessionId" TEXT,
    "source" TEXT,
    "surface" TEXT,
    "queryTokens" TEXT[],
    "atomIds" TEXT[],
    "ordinals" INTEGER[],
    "ranks" INTEGER[],
    "blockChars" INTEGER,
    "suppressedReason" TEXT,
    "rerankMode" TEXT,
    "rerankTopBefore" TEXT,
    "rerankTopAfter" TEXT,
    "rerankDisplaced" INTEGER,
    "rerankDropped" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "archivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "retrieval_query_samples_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "session_citations" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT,
    "projectId" TEXT,
    "sessionId" TEXT NOT NULL,
    "servedAtomIds" TEXT[],
    "citedAtomIds" TEXT[],
    "citedRawCount" INTEGER NOT NULL,
    "droppedCount" INTEGER NOT NULL,
    "noiseAtomIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "wrongFlags" JSONB,
    "surface" TEXT NOT NULL,
    "promptShown" BOOLEAN NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "session_citations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "citation_observations" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "atomId" TEXT NOT NULL,
    "queryTokens" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "queryClasses" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "atomType" TEXT NOT NULL,
    "atomTags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "alwaysOn" BOOLEAN NOT NULL DEFAULT false,
    "ordinal" INTEGER,
    "rankInBundle" INTEGER NOT NULL,
    "retrievalRank" INTEGER,
    "bundleSize" INTEGER NOT NULL,
    "serveCount" INTEGER NOT NULL DEFAULT 1,
    "cited" BOOLEAN NOT NULL,
    "sessionCitedAny" BOOLEAN NOT NULL,
    "promptShown" BOOLEAN NOT NULL,
    "surface" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "citation_observations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kg_atoms" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT,
    "type" TEXT NOT NULL,
    "body" JSONB NOT NULL,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "confidence" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "reverted" BOOLEAN NOT NULL DEFAULT false,
    "isSeed" BOOLEAN NOT NULL DEFAULT false,
    "conventionId" TEXT,
    "teamMemoryId" TEXT,
    "agentRunId" TEXT,
    "filePath" TEXT,
    "userId" TEXT,
    "s3Key" TEXT,
    "atomCreatedAt" TIMESTAMP(3),
    "lastAccessedAt" TIMESTAMP(3),
    "lastReinforcedAt" TIMESTAMP(3),
    "capArchivedAt" TIMESTAMP(3),
    "sourceVisibility" TEXT,
    "aclPrincipals" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "aclVersion" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "kg_atoms_pkey" PRIMARY KEY ("workspaceId","id")
);

-- CreateTable
CREATE TABLE "kg_reconcile_state" (
    "workspaceId" TEXT NOT NULL,
    "lastEtag" TEXT,
    "lastReconciledAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "kg_reconcile_state_pkey" PRIMARY KEY ("workspaceId")
);

-- CreateTable
CREATE TABLE "serve_tracking" (
    "workspaceId" TEXT NOT NULL,
    "trackingSince" TIMESTAMP(3) NOT NULL,
    "coveredThrough" TIMESTAMP(3) NOT NULL,
    "lastCaptureOffAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "lastSweepAt" TIMESTAMP(3),
    "lastSweepEligible" INTEGER,

    CONSTRAINT "serve_tracking_pkey" PRIMARY KEY ("workspaceId")
);

-- CreateTable
CREATE TABLE "context_outbox_events" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "kind" "ContextOutboxKind" NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "ContextOutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "context_outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "context_events" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "entityType" "ContextEntityType" NOT NULL,
    "entityId" TEXT NOT NULL,
    "action" "ContextAction" NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "projectIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "context_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "atom_conflicts" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "entityType" "ConflictEntityType" NOT NULL DEFAULT 'CONVENTION',
    "incumbentId" TEXT NOT NULL,
    "challengerId" TEXT,
    "challengerRecommendationId" TEXT,
    "scopeLevel" "ContextScopeLevel" NOT NULL,
    "projectId" TEXT,
    "detector" "ConflictDetector" NOT NULL,
    "label" "ConflictLabel" NOT NULL DEFAULT 'CONTRADICTS',
    "score" DOUBLE PRECISION,
    "detectorModel" TEXT,
    "resolution" "ConflictResolution" NOT NULL DEFAULT 'PENDING',
    "decidedBy" "ConflictDecider",
    "basis" JSONB,
    "supersededAtomId" TEXT,
    "resolvedById" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "affectedSessionCount" INTEGER NOT NULL DEFAULT 0,
    "propagationOutboxId" TEXT,
    "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "atom_conflicts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "session_context_corrections" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "supersededAtomId" TEXT NOT NULL,
    "winnerAtomId" TEXT,
    "conflictId" TEXT NOT NULL,
    "seenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "session_context_corrections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "personal_preferences" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "content" VARCHAR(500) NOT NULL,
    "contentHash" VARCHAR(64) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "personal_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "knowledge_sources" (
    "id" TEXT NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "sourceType" "KnowledgeSourceType" NOT NULL,
    "content" TEXT,
    "url" TEXT,
    "fileName" TEXT,
    "mimeType" TEXT,
    "fileSizeBytes" INTEGER,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "KnowledgeSourceStatus" NOT NULL DEFAULT 'ACTIVE',
    "lastExtractedAt" TIMESTAMP(3),
    "extractionError" TEXT,
    "extractionAttempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMP(3),
    "retryNotifiedAt" TIMESTAMP(3),
    "contentUpdatedAt" TIMESTAMP(3),
    "siteUrl" TEXT,
    "lastReadAt" TIMESTAMP(3),
    "scopeLevel" "ContextScopeLevel" NOT NULL DEFAULT 'WORKSPACE',
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT,
    "folderId" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "knowledge_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "team_memories" (
    "id" TEXT NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "description" VARCHAR(300) NOT NULL,
    "content" TEXT NOT NULL,
    "type" "TeamMemoryType" NOT NULL,
    "category" "ConventionCategory" NOT NULL,
    "domain" "AtomDomainClass",
    "originRepoUrl" TEXT,
    "source" "ConventionSource" NOT NULL DEFAULT 'MANUAL',
    "status" "ConventionStatus" NOT NULL DEFAULT 'DRAFT',
    "injectionCount" INTEGER NOT NULL DEFAULT 0,
    "scopeLevel" "ContextScopeLevel" NOT NULL DEFAULT 'WORKSPACE',
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT,
    "createdById" TEXT NOT NULL,
    "authorIdentityId" TEXT,
    "recommendationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "ownerId" TEXT,
    "lastReviewedAt" TIMESTAMP(3),
    "lastServedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "autoProvisional" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "team_memories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "how_tos" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "titleKey" VARCHAR(120) NOT NULL,
    "whenToUse" VARCHAR(300) NOT NULL,
    "body" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "status" "HowToStatus" NOT NULL DEFAULT 'PENDING',
    "openCount" INTEGER NOT NULL DEFAULT 0,
    "lastOpenedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "how_tos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "how_to_revisions" (
    "id" TEXT NOT NULL,
    "howToId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "whenToUse" VARCHAR(300) NOT NULL,
    "body" TEXT NOT NULL,
    "status" "HowToRevisionStatus" NOT NULL,
    "heldReason" VARCHAR(32),
    "baseVersion" INTEGER NOT NULL,
    "revertOf" INTEGER,
    "authorKind" "HowToAuthorKind" NOT NULL,
    "authorUserId" TEXT,
    "sessionId" VARCHAR(200),
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "how_to_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "repo_bindings" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "originUrl" TEXT NOT NULL,
    "displayName" TEXT,
    "syncEnabled" BOOLEAN NOT NULL DEFAULT true,
    "githubRepoId" TEXT,
    "gitlabProjectId" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "projectId" TEXT,
    "manageScopeLevel" "ContextScopeLevel" NOT NULL DEFAULT 'WORKSPACE',
    "manageProjectId" TEXT,
    "rulesImportedPaths" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "guardrailFacts" JSONB,
    "guardrailFactsAt" TIMESTAMP(3),

    CONSTRAINT "repo_bindings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_destinations" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "kind" "ContextTargetKind" NOT NULL,
    "repoBindingId" TEXT,
    "projectId" TEXT,
    "targetKey" TEXT NOT NULL,
    "folderId" TEXT,
    "path" TEXT NOT NULL,
    "pointerPaths" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "DocumentDestinationStatus" NOT NULL DEFAULT 'DRAFT',
    "lastPublishedAt" TIMESTAMP(3),
    "publishedHash" TEXT,
    "lastPrNumber" INTEGER,
    "lastPrUrl" TEXT,
    "lastPrState" TEXT,
    "lastError" TEXT,
    "lastSyncedAt" TIMESTAMP(3),
    "syncedHash" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "document_destinations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "revoked_runner_tokens" (
    "jti" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "childJti" TEXT,

    CONSTRAINT "revoked_runner_tokens_pkey" PRIMARY KEY ("jti")
);

-- CreateTable
CREATE TABLE "staged_memory_chunks" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "sourceSessionId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "validUntil" TIMESTAMP(3),
    "suggestedAt" TIMESTAMP(3),
    "suggestMode" TEXT,
    "recommendationId" TEXT,
    "corroboratedByAtomId" TEXT,
    "discardedAt" TIMESTAMP(3),
    "discardMode" TEXT,
    "kind" "LearningKind",
    "domain" "AtomDomainClass",
    "originRepoUrl" TEXT,
    "evidence" JSONB,
    "userId" TEXT,
    "shortId" TEXT,
    "pendingScope" JSONB,
    "projectId" TEXT,
    "agentSessionId" TEXT,

    CONSTRAINT "staged_memory_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "machines" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "machineKey" TEXT NOT NULL,
    "hostname" TEXT NOT NULL,
    "os" TEXT NOT NULL,
    "osVersion" TEXT,
    "cliVersion" TEXT,
    "lastBundleHash" TEXT,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "budgetTokens" INTEGER,
    "budgetUnmeasured" INTEGER,
    "skillsIndexed" INTEGER,
    "skillsManaged" INTEGER,
    "skillsOtherTool" INTEGER,
    "skillsUnowned" INTEGER,
    "skillsUndiscoverable" INTEGER,
    "budgetReportedAt" TIMESTAMP(3),
    "guardRulesEditedAt" TIMESTAMP(3),
    "guardRulesAlertedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "machines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "machine_files" (
    "id" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "kind" "ContextPayloadKind" NOT NULL,
    "agent" TEXT NOT NULL,
    "dir" TEXT NOT NULL,
    "file" TEXT NOT NULL,
    "sha256" TEXT,
    "state" "MachineFileState" NOT NULL,
    "reportedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "machine_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "machine_skills" (
    "id" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "owner" "MachineSkillOwner" NOT NULL,
    "tokens" INTEGER NOT NULL,
    "undiscoverable" BOOLEAN NOT NULL,
    "reportedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "machine_skills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "guardrails" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT,
    "scopeLevel" "ContextScopeLevel" NOT NULL DEFAULT 'WORKSPACE',
    "title" VARCHAR(200) NOT NULL,
    "matcher" JSONB NOT NULL,
    "mode" "GuardrailMode" NOT NULL DEFAULT 'OBSERVE',
    "origin" "GuardrailOrigin" NOT NULL,
    "evidence" JSONB,
    "remedy" JSONB,
    "conventionId" TEXT,
    "suggestedFrom" JSONB,
    "createdById" TEXT NOT NULL,
    "promotedById" TEXT,
    "promotedAt" TIMESTAMP(3),
    "matcherChangedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "guardrails_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "guardrail_fires" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT,
    "candidateKey" VARCHAR(120) NOT NULL,
    "guardrailId" TEXT,
    "mode" "GuardrailMode" NOT NULL,
    "localMode" "GuardrailMode",
    "exceptionReason" VARCHAR(200),
    "program" VARCHAR(80) NOT NULL,
    "via" VARCHAR(40) NOT NULL,
    "targetClass" VARCHAR(20),
    "operandCount" INTEGER NOT NULL DEFAULT 0,
    "sessionId" VARCHAR(120),
    "userId" TEXT,
    "agent" VARCHAR(20),
    "machineKey" VARCHAR(64),
    "alertedAt" TIMESTAMP(3),
    "fireId" VARCHAR(64) NOT NULL,
    "firedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "guardrail_fires_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "guardrail_disputes" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "guardrailId" TEXT NOT NULL,
    "userId" TEXT,
    "reason" VARCHAR(500) NOT NULL,
    "mode" "GuardrailMode",
    "targetClass" VARCHAR(20),
    "vendor" VARCHAR(20),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "guardrail_disputes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "guardrail_dry_runs" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "guardrailId" TEXT NOT NULL,
    "userId" TEXT,
    "days" INTEGER NOT NULL,
    "matched" INTEGER NOT NULL,
    "total" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "guardrail_dry_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "guardrail_drafts" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "conventionId" TEXT NOT NULL,
    "bodyHash" VARCHAR(64) NOT NULL,
    "outcome" VARCHAR(16) NOT NULL,
    "matcher" JSONB,
    "title" VARCHAR(200),
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "guardrail_drafts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "guardrail_suggestion_dismissals" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "key" VARCHAR(200) NOT NULL,
    "recommendationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "guardrail_suggestion_dismissals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "unanswered_question_dismissals" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "keyHash" VARCHAR(64) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "unanswered_question_dismissals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_sessions" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "keyJti" VARCHAR(64) NOT NULL,
    "vendor" VARCHAR(40) NOT NULL,
    "sessionId" VARCHAR(120) NOT NULL,
    "repo" VARCHAR(300),
    "branch" VARCHAR(200),
    "lastEvent" VARCHAR(40) NOT NULL,
    "prompts" INTEGER NOT NULL DEFAULT 0,
    "toolCalls" INTEGER NOT NULL DEFAULT 0,
    "blocked" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stoppedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "endReason" VARCHAR(60),

    CONSTRAINT "agent_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "handoffs" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "toUserId" TEXT,
    "repo" VARCHAR(300) NOT NULL,
    "branch" VARCHAR(200),
    "headSha" VARCHAR(64),
    "vendor" VARCHAR(40),
    "sessionId" VARCHAR(120),
    "goal" VARCHAR(200) NOT NULL,
    "note" TEXT NOT NULL,
    "gitState" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "offerUntil" TIMESTAMP(3) NOT NULL,
    "pickedAt" TIMESTAMP(3),
    "pickedByUserId" TEXT,
    "pickedVendor" VARCHAR(40),
    "cancelledAt" TIMESTAMP(3),

    CONSTRAINT "handoffs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "users_identityId_key" ON "users"("identityId");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_agent_settings_workspaceId_key" ON "workspace_agent_settings"("workspaceId");

-- CreateIndex
CREATE INDEX "token_usage_userId_idx" ON "token_usage"("userId");

-- CreateIndex
CREATE INDEX "token_usage_workspaceId_idx" ON "token_usage"("workspaceId");

-- CreateIndex
CREATE INDEX "token_usage_projectId_idx" ON "token_usage"("projectId");

-- CreateIndex
CREATE INDEX "token_usage_createdAt_idx" ON "token_usage"("createdAt");

-- CreateIndex
CREATE INDEX "token_usage_provider_idx" ON "token_usage"("provider");

-- CreateIndex
CREATE INDEX "security_audit_logs_userId_idx" ON "security_audit_logs"("userId");

-- CreateIndex
CREATE INDEX "security_audit_logs_eventType_idx" ON "security_audit_logs"("eventType");

-- CreateIndex
CREATE INDEX "security_audit_logs_severity_idx" ON "security_audit_logs"("severity");

-- CreateIndex
CREATE INDEX "security_audit_logs_createdAt_idx" ON "security_audit_logs"("createdAt");

-- CreateIndex
CREATE INDEX "security_audit_logs_userId_eventType_idx" ON "security_audit_logs"("userId", "eventType");

-- CreateIndex
CREATE INDEX "security_audit_logs_userId_createdAt_idx" ON "security_audit_logs"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "integration_user_mappings_workspaceId_externalEmail_idx" ON "integration_user_mappings"("workspaceId", "externalEmail");

-- CreateIndex
CREATE INDEX "integration_user_mappings_userId_idx" ON "integration_user_mappings"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "integration_user_mappings_workspaceId_source_externalId_key" ON "integration_user_mappings"("workspaceId", "source", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "external_agents_apiKeyHash_key" ON "external_agents"("apiKeyHash");

-- CreateIndex
CREATE INDEX "external_agents_workspaceId_idx" ON "external_agents"("workspaceId");

-- CreateIndex
CREATE INDEX "external_agents_userId_workspaceId_idx" ON "external_agents"("userId", "workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "external_agents_userId_workspaceId_name_key" ON "external_agents"("userId", "workspaceId", "name");

-- CreateIndex
CREATE INDEX "agent_runs_agentId_createdAt_idx" ON "agent_runs"("agentId", "createdAt");

-- CreateIndex
CREATE INDEX "agent_runs_workspaceId_kind_createdAt_idx" ON "agent_runs"("workspaceId", "kind", "createdAt");

-- CreateIndex
CREATE INDEX "conventions_workspaceId_status_idx" ON "conventions"("workspaceId", "status");

-- CreateIndex
CREATE INDEX "conventions_workspaceId_projectId_status_idx" ON "conventions"("workspaceId", "projectId", "status");

-- CreateIndex
CREATE INDEX "conventions_workspaceId_scopeLevel_status_idx" ON "conventions"("workspaceId", "scopeLevel", "status");

-- CreateIndex
CREATE INDEX "conventions_workspaceId_ownerId_idx" ON "conventions"("workspaceId", "ownerId");

-- CreateIndex
CREATE INDEX "conventions_workspaceId_authorIdentityId_idx" ON "conventions"("workspaceId", "authorIdentityId");

-- CreateIndex
CREATE INDEX "conventions_workspaceId_status_expiresAt_idx" ON "conventions"("workspaceId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "conventions_workspaceId_status_alwaysInject_idx" ON "conventions"("workspaceId", "status", "alwaysInject");

-- CreateIndex
CREATE UNIQUE INDEX "mcp_connections_tokenJti_key" ON "mcp_connections"("tokenJti");

-- CreateIndex
CREATE INDEX "mcp_connections_workspaceId_revokedAt_idx" ON "mcp_connections"("workspaceId", "revokedAt");

-- CreateIndex
CREATE INDEX "mcp_connections_userId_workspaceId_idx" ON "mcp_connections"("userId", "workspaceId");

-- CreateIndex
CREATE INDEX "recommendations_workspaceId_status_idx" ON "recommendations"("workspaceId", "status");

-- CreateIndex
CREATE INDEX "recommendations_workspaceId_type_status_idx" ON "recommendations"("workspaceId", "type", "status");

-- CreateIndex
CREATE INDEX "recommendations_workspaceId_bodyHash_idx" ON "recommendations"("workspaceId", "bodyHash");

-- CreateIndex
CREATE INDEX "recommendations_workspaceId_status_suppressedAt_idx" ON "recommendations"("workspaceId", "status", "suppressedAt");

-- CreateIndex
CREATE INDEX "recommendations_workspaceId_status_originatorId_idx" ON "recommendations"("workspaceId", "status", "originatorId");

-- CreateIndex
CREATE INDEX "kg_events_workspaceId_type_occurredAt_idx" ON "kg_events"("workspaceId", "type", "occurredAt");

-- CreateIndex
CREATE INDEX "kg_events_workspaceId_atomId_occurredAt_idx" ON "kg_events"("workspaceId", "atomId", "occurredAt");

-- CreateIndex
CREATE INDEX "atom_reality_checks_workspaceId_verdict_checkedAt_idx" ON "atom_reality_checks"("workspaceId", "verdict", "checkedAt");

-- CreateIndex
CREATE UNIQUE INDEX "atom_reality_checks_workspaceId_atomId_signalKind_key" ON "atom_reality_checks"("workspaceId", "atomId", "signalKind");

-- CreateIndex
CREATE INDEX "atom_reality_flips_workspaceId_atomId_flippedAt_idx" ON "atom_reality_flips"("workspaceId", "atomId", "flippedAt");

-- CreateIndex
CREATE INDEX "atom_reality_flips_workspaceId_flippedAt_idx" ON "atom_reality_flips"("workspaceId", "flippedAt");

-- CreateIndex
CREATE INDEX "atom_reality_flips_workspaceId_authoredBy_flippedAt_idx" ON "atom_reality_flips"("workspaceId", "authoredBy", "flippedAt");

-- CreateIndex
CREATE INDEX "atom_retirement_events_workspaceId_atomId_decidedAt_idx" ON "atom_retirement_events"("workspaceId", "atomId", "decidedAt");

-- CreateIndex
CREATE INDEX "atom_retirement_events_workspaceId_decidedAt_idx" ON "atom_retirement_events"("workspaceId", "decidedAt");

-- CreateIndex
CREATE INDEX "atom_retirements_workspaceId_outcome_decidedAt_idx" ON "atom_retirements"("workspaceId", "outcome", "decidedAt");

-- CreateIndex
CREATE INDEX "atom_retirements_conventionId_idx" ON "atom_retirements"("conventionId");

-- CreateIndex
CREATE UNIQUE INDEX "atom_retirements_workspaceId_atomId_signalKind_key" ON "atom_retirements"("workspaceId", "atomId", "signalKind");

-- CreateIndex
CREATE INDEX "spawn_injection_logs_workspaceId_occurredAt_idx" ON "spawn_injection_logs"("workspaceId", "occurredAt");

-- CreateIndex
CREATE INDEX "spawn_injection_logs_workspaceId_outcome_occurredAt_idx" ON "spawn_injection_logs"("workspaceId", "outcome", "occurredAt");

-- CreateIndex
CREATE INDEX "spawn_injection_logs_workspaceId_sessionId_occurredAt_idx" ON "spawn_injection_logs"("workspaceId", "sessionId", "occurredAt");

-- CreateIndex
CREATE INDEX "spawn_injection_logs_atomIds_idx" ON "spawn_injection_logs" USING GIN ("atomIds");

-- CreateIndex
CREATE INDEX "session_retrieval_logs_workspaceId_sessionId_idx" ON "session_retrieval_logs"("workspaceId", "sessionId");

-- CreateIndex
CREATE INDEX "session_retrieval_logs_workspaceId_userId_sessionId_idx" ON "session_retrieval_logs"("workspaceId", "userId", "sessionId");

-- CreateIndex
CREATE INDEX "session_retrieval_logs_occurredAt_idx" ON "session_retrieval_logs"("occurredAt");

-- CreateIndex
CREATE INDEX "session_retrieval_logs_workspaceId_surface_occurredAt_idx" ON "session_retrieval_logs"("workspaceId", "surface", "occurredAt");

-- CreateIndex
CREATE INDEX "session_retrieval_logs_workspaceId_repoBindingId_occurredAt_idx" ON "session_retrieval_logs"("workspaceId", "repoBindingId", "occurredAt");

-- CreateIndex
CREATE INDEX "retrieval_query_samples_workspaceId_occurredAt_idx" ON "retrieval_query_samples"("workspaceId", "occurredAt");

-- CreateIndex
CREATE INDEX "retrieval_query_samples_occurredAt_idx" ON "retrieval_query_samples"("occurredAt");

-- CreateIndex
CREATE INDEX "session_citations_workspaceId_occurredAt_idx" ON "session_citations"("workspaceId", "occurredAt");

-- CreateIndex
CREATE INDEX "session_citations_workspaceId_sessionId_idx" ON "session_citations"("workspaceId", "sessionId");

-- CreateIndex
CREATE INDEX "citation_observations_workspaceId_occurredAt_idx" ON "citation_observations"("workspaceId", "occurredAt");

-- CreateIndex
CREATE UNIQUE INDEX "citation_observations_workspaceId_sessionId_atomId_key" ON "citation_observations"("workspaceId", "sessionId", "atomId");

-- CreateIndex
CREATE INDEX "kg_atoms_workspaceId_type_reverted_idx" ON "kg_atoms"("workspaceId", "type", "reverted");

-- CreateIndex
CREATE INDEX "kg_atoms_workspaceId_projectId_reverted_idx" ON "kg_atoms"("workspaceId", "projectId", "reverted");

-- CreateIndex
CREATE INDEX "kg_atoms_workspaceId_aclVersion_idx" ON "kg_atoms"("workspaceId", "aclVersion");

-- CreateIndex
CREATE INDEX "kg_atoms_tags_idx" ON "kg_atoms" USING GIN ("tags");

-- CreateIndex
CREATE INDEX "kg_atoms_conventionId_idx" ON "kg_atoms"("conventionId");

-- CreateIndex
CREATE INDEX "kg_atoms_teamMemoryId_idx" ON "kg_atoms"("teamMemoryId");

-- CreateIndex
CREATE INDEX "context_outbox_events_status_nextAttemptAt_idx" ON "context_outbox_events"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "context_outbox_events_workspaceId_createdAt_idx" ON "context_outbox_events"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "context_events_workspaceId_entityType_entityId_occurredAt_idx" ON "context_events"("workspaceId", "entityType", "entityId", "occurredAt");

-- CreateIndex
CREATE INDEX "context_events_workspaceId_occurredAt_idx" ON "context_events"("workspaceId", "occurredAt");

-- CreateIndex
CREATE INDEX "atom_conflicts_workspaceId_resolution_idx" ON "atom_conflicts"("workspaceId", "resolution");

-- CreateIndex
CREATE INDEX "atom_conflicts_resolution_detectedAt_idx" ON "atom_conflicts"("resolution", "detectedAt");

-- CreateIndex
CREATE INDEX "atom_conflicts_workspaceId_incumbentId_idx" ON "atom_conflicts"("workspaceId", "incumbentId");

-- CreateIndex
CREATE INDEX "atom_conflicts_workspaceId_challengerId_idx" ON "atom_conflicts"("workspaceId", "challengerId");

-- CreateIndex
CREATE INDEX "atom_conflicts_workspaceId_challengerRecommendationId_idx" ON "atom_conflicts"("workspaceId", "challengerRecommendationId");

-- CreateIndex
CREATE INDEX "session_context_corrections_workspaceId_sessionId_seenAt_idx" ON "session_context_corrections"("workspaceId", "sessionId", "seenAt");

-- CreateIndex
CREATE INDEX "session_context_corrections_conflictId_idx" ON "session_context_corrections"("conflictId");

-- CreateIndex
CREATE UNIQUE INDEX "session_context_corrections_sessionId_supersededAtomId_conf_key" ON "session_context_corrections"("sessionId", "supersededAtomId", "conflictId");

-- CreateIndex
CREATE INDEX "personal_preferences_owner_recent_idx" ON "personal_preferences"("workspaceId", "userId", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "personal_preferences_owner_content_uq" ON "personal_preferences"("workspaceId", "userId", "contentHash");

-- CreateIndex
CREATE INDEX "knowledge_sources_workspaceId_status_idx" ON "knowledge_sources"("workspaceId", "status");

-- CreateIndex
CREATE INDEX "knowledge_sources_workspaceId_scopeLevel_status_idx" ON "knowledge_sources"("workspaceId", "scopeLevel", "status");

-- CreateIndex
CREATE INDEX "knowledge_sources_status_nextRetryAt_idx" ON "knowledge_sources"("status", "nextRetryAt");

-- CreateIndex
CREATE INDEX "knowledge_sources_folderId_idx" ON "knowledge_sources"("folderId");

-- CreateIndex
CREATE INDEX "knowledge_sources_workspaceId_siteUrl_idx" ON "knowledge_sources"("workspaceId", "siteUrl");

-- CreateIndex
CREATE UNIQUE INDEX "team_memories_recommendationId_key" ON "team_memories"("recommendationId");

-- CreateIndex
CREATE INDEX "team_memories_workspaceId_status_idx" ON "team_memories"("workspaceId", "status");

-- CreateIndex
CREATE INDEX "team_memories_workspaceId_scopeLevel_status_idx" ON "team_memories"("workspaceId", "scopeLevel", "status");

-- CreateIndex
CREATE INDEX "team_memories_workspaceId_projectId_status_idx" ON "team_memories"("workspaceId", "projectId", "status");

-- CreateIndex
CREATE INDEX "team_memories_workspaceId_ownerId_idx" ON "team_memories"("workspaceId", "ownerId");

-- CreateIndex
CREATE INDEX "team_memories_workspaceId_authorIdentityId_idx" ON "team_memories"("workspaceId", "authorIdentityId");

-- CreateIndex
CREATE INDEX "team_memories_workspaceId_status_expiresAt_idx" ON "team_memories"("workspaceId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "how_tos_workspaceId_projectId_status_idx" ON "how_tos"("workspaceId", "projectId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "how_tos_workspaceId_projectId_titleKey_key" ON "how_tos"("workspaceId", "projectId", "titleKey");

-- CreateIndex
CREATE INDEX "how_to_revisions_workspaceId_status_idx" ON "how_to_revisions"("workspaceId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "how_to_revisions_howToId_version_key" ON "how_to_revisions"("howToId", "version");

-- CreateIndex
CREATE INDEX "repo_bindings_workspaceId_idx" ON "repo_bindings"("workspaceId");

-- CreateIndex
CREATE INDEX "repo_bindings_originUrl_idx" ON "repo_bindings"("originUrl");

-- CreateIndex
CREATE INDEX "repo_bindings_projectId_idx" ON "repo_bindings"("projectId");

-- CreateIndex
CREATE INDEX "repo_bindings_manageProjectId_idx" ON "repo_bindings"("manageProjectId");

-- CreateIndex
CREATE UNIQUE INDEX "repo_bindings_workspaceId_originUrl_key" ON "repo_bindings"("workspaceId", "originUrl");

-- CreateIndex
CREATE INDEX "document_destinations_workspaceId_status_idx" ON "document_destinations"("workspaceId", "status");

-- CreateIndex
CREATE INDEX "document_destinations_repoBindingId_idx" ON "document_destinations"("repoBindingId");

-- CreateIndex
CREATE INDEX "document_destinations_projectId_idx" ON "document_destinations"("projectId");

-- CreateIndex
CREATE INDEX "document_destinations_folderId_idx" ON "document_destinations"("folderId");

-- CreateIndex
CREATE UNIQUE INDEX "document_destinations_sourceId_targetKey_key" ON "document_destinations"("sourceId", "targetKey");

-- CreateIndex
CREATE INDEX "revoked_runner_tokens_expiresAt_idx" ON "revoked_runner_tokens"("expiresAt");

-- CreateIndex
CREATE INDEX "staged_memory_chunks_workspaceId_sourceSessionId_idx" ON "staged_memory_chunks"("workspaceId", "sourceSessionId");

-- CreateIndex
CREATE INDEX "staged_memory_chunks_active_idx" ON "staged_memory_chunks"("workspaceId", "suggestedAt", "discardedAt", "expiresAt");

-- CreateIndex
CREATE INDEX "staged_memory_chunks_expiresAt_idx" ON "staged_memory_chunks"("expiresAt");

-- CreateIndex
CREATE INDEX "staged_memory_chunks_session_workspace_idx" ON "staged_memory_chunks"("sourceSessionId", "workspaceId");

-- CreateIndex
CREATE INDEX "staged_memory_chunks_agent_session_idx" ON "staged_memory_chunks"("workspaceId", "agentSessionId");

-- CreateIndex
CREATE UNIQUE INDEX "staged_memory_chunks_short_id_uq" ON "staged_memory_chunks"("workspaceId", "sourceSessionId", "shortId");

-- CreateIndex
CREATE INDEX "machines_workspaceId_idx" ON "machines"("workspaceId");

-- CreateIndex
CREATE INDEX "machines_userId_idx" ON "machines"("userId");

-- CreateIndex
CREATE INDEX "machines_lastSeenAt_idx" ON "machines"("lastSeenAt");

-- CreateIndex
CREATE UNIQUE INDEX "machines_workspaceId_userId_machineKey_key" ON "machines"("workspaceId", "userId", "machineKey");

-- CreateIndex
CREATE INDEX "machine_files_machineId_idx" ON "machine_files"("machineId");

-- CreateIndex
CREATE INDEX "machine_files_file_idx" ON "machine_files"("file");

-- CreateIndex
CREATE UNIQUE INDEX "machine_files_machineId_kind_agent_file_key" ON "machine_files"("machineId", "kind", "agent", "file");

-- CreateIndex
CREATE INDEX "machine_skills_machineId_idx" ON "machine_skills"("machineId");

-- CreateIndex
CREATE INDEX "machine_skills_name_idx" ON "machine_skills"("name");

-- CreateIndex
CREATE UNIQUE INDEX "machine_skills_machineId_name_owner_key" ON "machine_skills"("machineId", "name", "owner");

-- CreateIndex
CREATE INDEX "guardrails_workspaceId_mode_idx" ON "guardrails"("workspaceId", "mode");

-- CreateIndex
CREATE INDEX "guardrails_workspaceId_projectId_mode_idx" ON "guardrails"("workspaceId", "projectId", "mode");

-- CreateIndex
CREATE INDEX "guardrails_workspaceId_conventionId_idx" ON "guardrails"("workspaceId", "conventionId");

-- CreateIndex
CREATE INDEX "guardrail_fires_workspaceId_candidateKey_firedAt_idx" ON "guardrail_fires"("workspaceId", "candidateKey", "firedAt");

-- CreateIndex
CREATE INDEX "guardrail_fires_workspaceId_guardrailId_idx" ON "guardrail_fires"("workspaceId", "guardrailId");

-- CreateIndex
CREATE INDEX "guardrail_fires_workspaceId_firedAt_idx" ON "guardrail_fires"("workspaceId", "firedAt");

-- CreateIndex
CREATE UNIQUE INDEX "guardrail_fires_workspaceId_fireId_key" ON "guardrail_fires"("workspaceId", "fireId");

-- CreateIndex
CREATE INDEX "guardrail_disputes_workspaceId_guardrailId_createdAt_idx" ON "guardrail_disputes"("workspaceId", "guardrailId", "createdAt");

-- CreateIndex
CREATE INDEX "guardrail_dry_runs_workspaceId_guardrailId_createdAt_idx" ON "guardrail_dry_runs"("workspaceId", "guardrailId", "createdAt");

-- CreateIndex
CREATE INDEX "guardrail_drafts_workspaceId_idx" ON "guardrail_drafts"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "guardrail_drafts_conventionId_bodyHash_key" ON "guardrail_drafts"("conventionId", "bodyHash");

-- CreateIndex
CREATE UNIQUE INDEX "guardrail_suggestion_dismissals_workspaceId_key_key" ON "guardrail_suggestion_dismissals"("workspaceId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "unanswered_question_dismissals_workspaceId_keyHash_key" ON "unanswered_question_dismissals"("workspaceId", "keyHash");

-- CreateIndex
CREATE INDEX "agent_sessions_workspaceId_lastSeenAt_idx" ON "agent_sessions"("workspaceId", "lastSeenAt");

-- CreateIndex
CREATE UNIQUE INDEX "agent_sessions_workspaceId_vendor_sessionId_key" ON "agent_sessions"("workspaceId", "vendor", "sessionId");

-- CreateIndex
CREATE INDEX "handoffs_workspaceId_userId_repo_createdAt_idx" ON "handoffs"("workspaceId", "userId", "repo", "createdAt");

-- CreateIndex
CREATE INDEX "handoffs_workspaceId_toUserId_createdAt_idx" ON "handoffs"("workspaceId", "toUserId", "createdAt");

-- CreateIndex
CREATE INDEX "handoffs_createdAt_idx" ON "handoffs"("createdAt");

-- AddForeignKey
ALTER TABLE "workspace_agent_settings" ADD CONSTRAINT "workspace_agent_settings_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Project" ADD CONSTRAINT "Project_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "token_usage" ADD CONSTRAINT "token_usage_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "token_usage" ADD CONSTRAINT "token_usage_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "token_usage" ADD CONSTRAINT "token_usage_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "security_audit_logs" ADD CONSTRAINT "security_audit_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "integration_user_mappings" ADD CONSTRAINT "integration_user_mappings_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "integration_user_mappings" ADD CONSTRAINT "integration_user_mappings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "external_agents" ADD CONSTRAINT "external_agents_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "external_agents" ADD CONSTRAINT "external_agents_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "external_agents" ADD CONSTRAINT "external_agents_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "external_agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conventions" ADD CONSTRAINT "conventions_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conventions" ADD CONSTRAINT "conventions_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conventions" ADD CONSTRAINT "conventions_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conventions" ADD CONSTRAINT "conventions_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conventions" ADD CONSTRAINT "conventions_recommendationId_fkey" FOREIGN KEY ("recommendationId") REFERENCES "recommendations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conventions" ADD CONSTRAINT "conventions_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "knowledge_sources"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conventions" ADD CONSTRAINT "conventions_authorIdentityId_fkey" FOREIGN KEY ("authorIdentityId") REFERENCES "integration_user_mappings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_originatorId_fkey" FOREIGN KEY ("originatorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kg_events" ADD CONSTRAINT "kg_events_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kg_events" ADD CONSTRAINT "kg_events_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "atom_reality_checks" ADD CONSTRAINT "atom_reality_checks_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "atom_reality_flips" ADD CONSTRAINT "atom_reality_flips_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "atom_retirement_events" ADD CONSTRAINT "atom_retirement_events_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "atom_retirements" ADD CONSTRAINT "atom_retirements_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spawn_injection_logs" ADD CONSTRAINT "spawn_injection_logs_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spawn_injection_logs" ADD CONSTRAINT "spawn_injection_logs_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "session_retrieval_logs" ADD CONSTRAINT "session_retrieval_logs_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "retrieval_query_samples" ADD CONSTRAINT "retrieval_query_samples_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "session_citations" ADD CONSTRAINT "session_citations_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "citation_observations" ADD CONSTRAINT "citation_observations_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kg_atoms" ADD CONSTRAINT "kg_atoms_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "context_outbox_events" ADD CONSTRAINT "context_outbox_events_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "context_events" ADD CONSTRAINT "context_events_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "context_events" ADD CONSTRAINT "context_events_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "atom_conflicts" ADD CONSTRAINT "atom_conflicts_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "session_context_corrections" ADD CONSTRAINT "session_context_corrections_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "session_context_corrections" ADD CONSTRAINT "session_context_corrections_conflictId_fkey" FOREIGN KEY ("conflictId") REFERENCES "atom_conflicts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personal_preferences" ADD CONSTRAINT "personal_preferences_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "personal_preferences" ADD CONSTRAINT "personal_preferences_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_memories" ADD CONSTRAINT "team_memories_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_memories" ADD CONSTRAINT "team_memories_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_memories" ADD CONSTRAINT "team_memories_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_memories" ADD CONSTRAINT "team_memories_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_memories" ADD CONSTRAINT "team_memories_recommendationId_fkey" FOREIGN KEY ("recommendationId") REFERENCES "recommendations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_memories" ADD CONSTRAINT "team_memories_authorIdentityId_fkey" FOREIGN KEY ("authorIdentityId") REFERENCES "integration_user_mappings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "how_tos" ADD CONSTRAINT "how_tos_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "how_tos" ADD CONSTRAINT "how_tos_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "how_to_revisions" ADD CONSTRAINT "how_to_revisions_howToId_fkey" FOREIGN KEY ("howToId") REFERENCES "how_tos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "how_to_revisions" ADD CONSTRAINT "how_to_revisions_authorUserId_fkey" FOREIGN KEY ("authorUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "how_to_revisions" ADD CONSTRAINT "how_to_revisions_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repo_bindings" ADD CONSTRAINT "repo_bindings_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repo_bindings" ADD CONSTRAINT "repo_bindings_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repo_bindings" ADD CONSTRAINT "repo_bindings_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "repo_bindings" ADD CONSTRAINT "repo_bindings_manageProjectId_fkey" FOREIGN KEY ("manageProjectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_destinations" ADD CONSTRAINT "document_destinations_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_destinations" ADD CONSTRAINT "document_destinations_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "knowledge_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_destinations" ADD CONSTRAINT "document_destinations_repoBindingId_fkey" FOREIGN KEY ("repoBindingId") REFERENCES "repo_bindings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_destinations" ADD CONSTRAINT "document_destinations_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_destinations" ADD CONSTRAINT "document_destinations_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staged_memory_chunks" ADD CONSTRAINT "staged_memory_chunks_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staged_memory_chunks" ADD CONSTRAINT "staged_memory_chunks_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "machines" ADD CONSTRAINT "machines_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "machines" ADD CONSTRAINT "machines_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "machine_files" ADD CONSTRAINT "machine_files_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "machines"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "machine_skills" ADD CONSTRAINT "machine_skills_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "machines"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrails" ADD CONSTRAINT "guardrails_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrails" ADD CONSTRAINT "guardrails_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrails" ADD CONSTRAINT "guardrails_conventionId_fkey" FOREIGN KEY ("conventionId") REFERENCES "conventions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrails" ADD CONSTRAINT "guardrails_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrails" ADD CONSTRAINT "guardrails_promotedById_fkey" FOREIGN KEY ("promotedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrail_fires" ADD CONSTRAINT "guardrail_fires_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrail_fires" ADD CONSTRAINT "guardrail_fires_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrail_fires" ADD CONSTRAINT "guardrail_fires_guardrailId_fkey" FOREIGN KEY ("guardrailId") REFERENCES "guardrails"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrail_fires" ADD CONSTRAINT "guardrail_fires_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrail_disputes" ADD CONSTRAINT "guardrail_disputes_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrail_disputes" ADD CONSTRAINT "guardrail_disputes_guardrailId_fkey" FOREIGN KEY ("guardrailId") REFERENCES "guardrails"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrail_disputes" ADD CONSTRAINT "guardrail_disputes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrail_dry_runs" ADD CONSTRAINT "guardrail_dry_runs_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrail_dry_runs" ADD CONSTRAINT "guardrail_dry_runs_guardrailId_fkey" FOREIGN KEY ("guardrailId") REFERENCES "guardrails"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrail_dry_runs" ADD CONSTRAINT "guardrail_dry_runs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrail_drafts" ADD CONSTRAINT "guardrail_drafts_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrail_drafts" ADD CONSTRAINT "guardrail_drafts_conventionId_fkey" FOREIGN KEY ("conventionId") REFERENCES "conventions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "guardrail_suggestion_dismissals" ADD CONSTRAINT "guardrail_suggestion_dismissals_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "unanswered_question_dismissals" ADD CONSTRAINT "unanswered_question_dismissals_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "handoffs" ADD CONSTRAINT "handoffs_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "handoffs" ADD CONSTRAINT "handoffs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "handoffs" ADD CONSTRAINT "handoffs_toUserId_fkey" FOREIGN KEY ("toUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Hand-written, so a local database matches the cloud's: three list columns the
-- cloud's migrations make NOT NULL by hand (Prisma's schema cannot say it, and
-- its drift check does not see it).
ALTER TABLE "context_events" ALTER COLUMN "projectIds" SET NOT NULL;
ALTER TABLE "document_destinations" ALTER COLUMN "pointerPaths" SET NOT NULL;
ALTER TABLE "workspace_agent_settings" ALTER COLUMN "unusedRuleRetireExemptKinds" SET NOT NULL;
