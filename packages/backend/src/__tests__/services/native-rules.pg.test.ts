/**
 * Against a real Postgres: which live rules a session's
 * agent already read from the repo's own rules file.
 *
 * The answer is a `startsWith` over staged-chunk session ids (one arm without
 * case), a join through two different link columns and a status filter. A
 * mock would only echo the query back, so every case here seeds the rows the
 * two inlets really write and reads them in a transaction that is rolled back.
 */

import {
  ConventionCategory,
  ConventionStatus,
  PrismaClient,
  RecommendationType,
  FactType,
  type Prisma,
} from '@prisma/client';

import {
  clearNativeRulesCache,
  nativeRuleAtomIds,
} from '@/services/native-rules.service';

const root = new PrismaClient();

class Rollback extends Error {}

async function inRolledBackTx(
  fn: (tx: Prisma.TransactionClient) => Promise<void>
): Promise<void> {
  try {
    await root.$transaction(
      async (tx) => {
        await fn(tx);
        throw new Rollback();
      },
      { timeout: 30_000 }
    );
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
}

const BINDING = 'rb_native_rules';
const ORIGIN = 'git@github.com:gethrbr/harbor.git';

interface Seeded {
  workspaceId: string;
  rule: Record<string, string>;
}

/**
 * One rule per way a line can reach the brain. `importRule` is `harbor init`
 * (the chunk points at its proposal); `connectorRule` is the GitHub rules arm
 * (the proposal points at its chunk, and the forge spells the repo in its own
 * case).
 */
async function seed(tx: Prisma.TransactionClient): Promise<Seeded> {
  const tag = Math.random().toString(36).slice(2);
  const owner = await tx.user.create({
    data: { email: `native-rules-${tag}@example.test` },
  });
  const ws = await tx.workspace.create({
    data: { name: 'native-rules-pg', ownerId: owner.id },
  });
  const workspaceId = ws.id;
  const expiresAt = new Date(Date.now() + 86_400_000);

  const chunk = (sourceSessionId: string, recommendationId?: string) =>
    tx.stagedMemoryChunk.create({
      data: {
        workspaceId,
        sourceSessionId,
        scope: 'space',
        fileName: 'rule.md',
        content: 'a rule',
        expiresAt,
        ...(recommendationId ? { recommendationId } : {}),
      },
    });
  const proposal = (
    sourceId?: string,
    type: RecommendationType = RecommendationType.CONVENTION
  ) =>
    tx.recommendation.create({
      data: {
        workspaceId,
        body: 'a rule',
        type,
        ...(sourceId ? { sourceId } : {}),
      },
    });
  const convention = (recommendationId: string, status: ConventionStatus) =>
    tx.convention.create({
      data: {
        workspaceId,
        createdById: owner.id,
        category: ConventionCategory.WORKFLOW,
        body: 'a rule',
        status,
        recommendationId,
      },
    });

  const importRule = async (
    sessionId: string,
    status: ConventionStatus = ConventionStatus.ACTIVE
  ): Promise<string> => {
    const rec = await proposal();
    await chunk(sessionId, rec.id);
    return (await convention(rec.id, status)).id;
  };
  const connectorRule = async (sessionId: string): Promise<string> => {
    const staged = await chunk(sessionId);
    const rec = await proposal(staged.id);
    return (await convention(rec.id, ConventionStatus.ACTIVE)).id;
  };

  const memoryRec = await proposal(undefined, RecommendationType.FACT);
  await chunk(`rules-import:${BINDING}:CLAUDE.md#1`, memoryRec.id);
  const memory = await tx.fact.create({
    data: {
      workspaceId,
      createdById: owner.id,
      name: 'deploy host',
      description: 'where deploys go',
      content: 'Deploys go to the staging host first.',
      type: FactType.REFERENCE,
      category: ConventionCategory.WORKFLOW,
      recommendationId: memoryRec.id,
    },
  });

  return {
    workspaceId,
    rule: {
      rootClaude: await importRule(`rules-import:${BINDING}:CLAUDE.md#0`),
      dotClaude: await importRule(
        `rules-import:${BINDING}:.claude/CLAUDE.md#0`
      ),
      nestedClaude: await importRule(
        `rules-import:${BINDING}:packages/cli/CLAUDE.md#0`
      ),
      rootAgents: await importRule(`rules-import:${BINDING}:AGENTS.md#0`),
      archivedClaude: await importRule(
        `rules-import:${BINDING}:CLAUDE.md#2`,
        ConventionStatus.ARCHIVED
      ),
      otherRepoClaude: await importRule('rules-import:rb_other:CLAUDE.md#0'),
      agentCapture: await importRule('claude-session-123'),
      githubRootClaude: await connectorRule(
        'connector:github:GetHrbr_Harbor_rules_CLAUDE_md_3_0a1b2c3d'
      ),
      githubNestedClaude: await connectorRule(
        'connector:github:GetHrbr_Harbor_rules_docs_CLAUDE_md_0_0a1b2c3d'
      ),
      githubOtherRepo: await connectorRule(
        'connector:github:gethrbr_landing_rules_CLAUDE_md_0_0a1b2c3d'
      ),
      memory: memory.id,
    },
  };
}

beforeEach(() => clearNativeRulesCache());
afterAll(async () => {
  await root.$disconnect();
});

describe('nativeRuleAtomIds', () => {
  it("skips, for Claude Code, only rules from this repo's root CLAUDE.md files", async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const ids = await nativeRuleAtomIds(tx, {
        workspaceId: s.workspaceId,
        agent: 'claude',
        repoBindingId: BINDING,
        originUrl: ORIGIN,
      });
      expect([...ids].sort()).toEqual(
        [
          `ka_conv_${s.rule.rootClaude}`,
          `ka_conv_${s.rule.dotClaude}`,
          `ka_tmem_${s.rule.memory}`,
        ].sort()
      );
    });
  }, 30_000);

  it('skips AGENTS.md for Codex, and never CLAUDE.md', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const ids = await nativeRuleAtomIds(tx, {
        workspaceId: s.workspaceId,
        agent: 'codex',
        repoBindingId: BINDING,
        originUrl: ORIGIN,
      });
      expect(ids).toEqual([`ka_conv_${s.rule.rootAgents}`]);
    });
  }, 30_000);

  it('skips nothing when the client did not say which agent it is', async () => {
    await inRolledBackTx(async (tx) => {
      const s = await seed(tx);
      const ids = await nativeRuleAtomIds(tx, {
        workspaceId: s.workspaceId,
        agent: null,
        repoBindingId: BINDING,
        originUrl: ORIGIN,
      });
      expect(ids).toEqual([]);
    });
  }, 30_000);
});
