-- Project becomes Space. Renames only: no data is copied, dropped or created, so an installed
-- machine keeps every row. `repo_bindings.gitlabProjectId` names a GitLab project
-- and keeps its name.

-- Table
ALTER TABLE "Project" RENAME TO "Space";

-- The outbox kind
ALTER TYPE "ContextOutboxKind" RENAME VALUE 'S3_MANIFEST_PROJECT' TO 'STORE_MANIFEST_SPACE';

-- Columns
ALTER TABLE "atom_conflicts" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "context_events" RENAME COLUMN "projectIds" TO "spaceIds";
ALTER TABLE "conventions" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "conventions" RENAME COLUMN "projectIds" TO "spaceIds";
ALTER TABLE "document_destinations" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "guardrail_fires" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "guardrails" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "how_tos" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "kg_atoms" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "kg_atoms" RENAME COLUMN "s3Key" TO "storeKey";
ALTER TABLE "kg_events" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "knowledge_sources" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "recommendations" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "recommendations" RENAME COLUMN "s3Key" TO "storeKey";
ALTER TABLE "repo_bindings" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "repo_bindings" RENAME COLUMN "manageProjectId" TO "manageSpaceId";
ALTER TABLE "retrieval_query_samples" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "session_citations" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "session_retrieval_logs" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "spawn_injection_logs" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "staged_memory_chunks" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "team_memories" RENAME COLUMN "projectId" TO "spaceId";
ALTER TABLE "token_usage" RENAME COLUMN "projectId" TO "spaceId";

-- Primary key (renaming the constraint renames its index)
ALTER TABLE "Space" RENAME CONSTRAINT "Project_pkey" TO "Space_pkey";

-- Foreign keys
ALTER TABLE "Space" RENAME CONSTRAINT "Project_workspaceId_fkey" TO "Space_workspaceId_fkey";
ALTER TABLE "conventions" RENAME CONSTRAINT "conventions_projectId_fkey" TO "conventions_spaceId_fkey";
ALTER TABLE "document_destinations" RENAME CONSTRAINT "document_destinations_projectId_fkey" TO "document_destinations_spaceId_fkey";
ALTER TABLE "guardrail_fires" RENAME CONSTRAINT "guardrail_fires_projectId_fkey" TO "guardrail_fires_spaceId_fkey";
ALTER TABLE "guardrails" RENAME CONSTRAINT "guardrails_projectId_fkey" TO "guardrails_spaceId_fkey";
ALTER TABLE "how_tos" RENAME CONSTRAINT "how_tos_projectId_fkey" TO "how_tos_spaceId_fkey";
ALTER TABLE "kg_events" RENAME CONSTRAINT "kg_events_projectId_fkey" TO "kg_events_spaceId_fkey";
ALTER TABLE "knowledge_sources" RENAME CONSTRAINT "knowledge_sources_projectId_fkey" TO "knowledge_sources_spaceId_fkey";
ALTER TABLE "recommendations" RENAME CONSTRAINT "recommendations_projectId_fkey" TO "recommendations_spaceId_fkey";
ALTER TABLE "repo_bindings" RENAME CONSTRAINT "repo_bindings_manageProjectId_fkey" TO "repo_bindings_manageSpaceId_fkey";
ALTER TABLE "repo_bindings" RENAME CONSTRAINT "repo_bindings_projectId_fkey" TO "repo_bindings_spaceId_fkey";
ALTER TABLE "spawn_injection_logs" RENAME CONSTRAINT "spawn_injection_logs_projectId_fkey" TO "spawn_injection_logs_spaceId_fkey";
ALTER TABLE "staged_memory_chunks" RENAME CONSTRAINT "staged_memory_chunks_projectId_fkey" TO "staged_memory_chunks_spaceId_fkey";
ALTER TABLE "team_memories" RENAME CONSTRAINT "team_memories_projectId_fkey" TO "team_memories_spaceId_fkey";
ALTER TABLE "token_usage" RENAME CONSTRAINT "token_usage_projectId_fkey" TO "token_usage_spaceId_fkey";

-- Indexes
ALTER INDEX "conventions_workspaceId_projectId_status_idx" RENAME TO "conventions_workspaceId_spaceId_status_idx";
ALTER INDEX "document_destinations_projectId_idx" RENAME TO "document_destinations_spaceId_idx";
ALTER INDEX "guardrails_workspaceId_projectId_mode_idx" RENAME TO "guardrails_workspaceId_spaceId_mode_idx";
ALTER INDEX "how_tos_workspaceId_projectId_status_idx" RENAME TO "how_tos_workspaceId_spaceId_status_idx";
ALTER INDEX "how_tos_workspaceId_projectId_titleKey_key" RENAME TO "how_tos_workspaceId_spaceId_titleKey_key";
ALTER INDEX "kg_atoms_workspaceId_projectId_reverted_idx" RENAME TO "kg_atoms_workspaceId_spaceId_reverted_idx";
ALTER INDEX "repo_bindings_manageProjectId_idx" RENAME TO "repo_bindings_manageSpaceId_idx";
ALTER INDEX "repo_bindings_projectId_idx" RENAME TO "repo_bindings_spaceId_idx";
ALTER INDEX "team_memories_workspaceId_projectId_status_idx" RENAME TO "team_memories_workspaceId_spaceId_status_idx";
ALTER INDEX "token_usage_projectId_idx" RENAME TO "token_usage_spaceId_idx";
