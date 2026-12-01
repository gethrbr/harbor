-- AlterTable
ALTER TABLE "users" DROP COLUMN "emailVerified",
DROP COLUMN "lastLoginAt",
DROP COLUMN "timezone";

-- AlterTable
ALTER TABLE "workspaces" DROP COLUMN "dependenciesEnabled",
DROP COLUMN "timezone",
DROP COLUMN "workingDays",
DROP COLUMN "workingHoursEnd",
DROP COLUMN "workingHoursStart";

-- AlterTable
ALTER TABLE "repo_bindings" DROP COLUMN "githubRepoId",
DROP COLUMN "gitlabProjectId";

-- AlterTable
ALTER TABLE "machines" DROP COLUMN "guardRulesAlertedAt",
DROP COLUMN "guardRulesEditedAt";

-- AlterTable
ALTER TABLE "guardrail_fires" DROP COLUMN "alertedAt";

