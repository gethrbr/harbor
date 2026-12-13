-- A preference remembers the agent session it was saved in, so the chat that
-- session is can show it. `sourceSessionId` is the key the save came under;
-- `agentSessionId` is the agent's own session id, filled later by the hook's
-- session report. Additive and nullable: a preference saved before this keeps
-- working with no session.

-- AlterTable
ALTER TABLE "personal_preferences" ADD COLUMN "sourceSessionId" TEXT,
ADD COLUMN "agentSessionId" TEXT;

-- CreateIndex
CREATE INDEX "personal_preferences_owner_session_idx" ON "personal_preferences"("workspaceId", "userId", "sourceSessionId");

-- CreateIndex
CREATE INDEX "personal_preferences_agent_session_idx" ON "personal_preferences"("workspaceId", "agentSessionId");
