-- AlterTable
ALTER TABLE "workspace_agent_settings" DROP COLUMN "agentsEnabled",
DROP COLUMN "allowedMode",
DROP COLUMN "allowedUserIds",
DROP COLUMN "chatWritePolicy",
DROP COLUMN "maxConcurrentRunsPerUser",
DROP COLUMN "maxDailyRunsPerUser";

