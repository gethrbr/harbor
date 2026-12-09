/**
 * What the knowledge manager needs from the rest of Harbor: the person's
 * workspace, the usage logs, the local embedding model, the conflict
 * classifier, and the existing write paths for rules (`rule-write.service`,
 * the one Review's approve and Harbor's rules page use) and guardrails
 * (`GuardrailService`).
 *
 * One interface, so the route tests run on a fake with no database.
 */
import { embedTexts, maskIdentifiers } from '@harbor/ai';
import {
  ContextScopeLevel,
  ConventionCategory,
  ConventionSource,
  ConventionStatus,
  GuardrailMode,
  GuardrailOrigin,
} from '@prisma/client';

import { commandMatcher } from '@/lib/guardrails/command-matcher';
import { CONVENTION_ATOM_PREFIX } from '@/lib/kg/atom-keys';
import { classifyConflictPair } from '@/lib/kg/conflict-classifier';
import { workspacePii } from '@/lib/kg/workspace-people';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { AppError } from '@/middleware/error-handler';
import {
  RULES_IMPORT_SESSION_PREFIX,
  rulesImportPath,
} from '@/services/capture-origin';
import { conflictModelAvailable } from '@/services/contradiction.service';
import { titleFromRule } from '@/services/guardrail.service';
import {
  createRule,
  retireRule,
  updateRule,
} from '@/services/rule-write.service';
import { serviceRegistry } from '@/services/service-registry';
import { normalizeOriginUrl } from '@/utils/origin-url';

import type { CostResponse, KnowledgeRepo } from './contract';
import type { LiveRule } from './harbor-rules';
import type { Embed, JudgePair } from './similarity';

export interface Actor {
  workspaceId: string;
  userId: string;
}

export interface Citation {
  atomIds: string[];
  at: Date;
}

export interface GuardrailInput {
  pattern: string;
  message: string;
  mode: 'block' | 'ask';
}

export interface HarborPort {
  /** The workspace the signed-in person owns. */
  workspaceFor(userId: string): Promise<string>;
  /** Rules agents said they applied (`SessionCitation`), since `since`. */
  citations(workspaceId: string, since: Date): Promise<Citation[]>;
  /** What Harbor put in recent prompts (`SessionRetrievalLog`). */
  promptStats(
    workspaceId: string,
    since: Date
  ): Promise<CostResponse['harbor']>;
  embed: Embed;
  /** Null without a key for the conflict model. */
  judge(workspaceId: string): JudgePair | null;
  /** The workspace's live rules, newest first, at most `LIVE_RULES_MAX`. */
  liveRules(workspaceId: string): Promise<LiveRule[]>;
  /** A live rule; returns its id. `repo` null means the whole workspace. */
  createRule(
    actor: Actor,
    text: string,
    repo: KnowledgeRepo | null
  ): Promise<string>;
  retireRule(actor: Actor, conventionId: string): Promise<void>;
  /** Makes a retired rule live again: the undo of `retireRule`. */
  restoreRule(actor: Actor, conventionId: string): Promise<void>;
  /** Rewrites a live rule's text through the same path as Harbor's rules page. */
  editRule(actor: Actor, conventionId: string, text: string): Promise<void>;
  /** An enforcing guardrail; returns its id. */
  createGuardrail(
    actor: Actor,
    input: GuardrailInput,
    repo: KnowledgeRepo | null
  ): Promise<string>;
  removeGuardrail(actor: Actor, guardrailId: string): Promise<void>;
}

/** The rule id of a Harbor rule item (`harbor:<rule id>`), else null. */
export function conventionIdOfPath(path: string): string | null {
  if (!path.startsWith('harbor:')) return null;
  return path.slice('harbor:'.length) || null;
}

/** `ka_conv_<id>` for a Harbor rule item (`harbor:<rule id>`), else null. */
export function atomIdOfPath(path: string): string | null {
  const id = conventionIdOfPath(path);
  return id ? `${CONVENTION_ATOM_PREFIX}${id}` : null;
}

/** Enough for any one person's rules; keeps a read to one bounded query. */
export const LIVE_RULES_MAX = 5000;

const LOCAL_MODEL = 'local/all-MiniLM-L6-v2';
const EMBED_BATCH = 256;

let embedWarned = false;

/** The local model only: rules never leave the machine to be embedded. */
async function embedLocal(texts: string[]): Promise<number[][] | null> {
  if (texts.length === 0) return [];
  try {
    const vectors: number[][] = [];
    for (let at = 0; at < texts.length; at += EMBED_BATCH) {
      vectors.push(
        ...(await embedTexts(texts.slice(at, at + EMBED_BATCH), {
          model: LOCAL_MODEL,
          pii: maskIdentifiers(),
        }))
      );
    }
    const ok =
      vectors.length === texts.length &&
      vectors.every((v) => Array.isArray(v) && v.length > 0);
    return ok ? vectors : null;
  } catch (error) {
    if (!embedWarned) {
      embedWarned = true;
      logger.warn(
        '[knowledge] The local embedding model is not available, so duplicates are found by wording only.',
        { error: error instanceof Error ? error.message : 'unknown' }
      );
    }
    return null;
  }
}

/**
 * The Spaces whose binding is the repo's origin: its remote, or for a repo
 * with no remote the first-commit key `harbor init` binds it under. A repo
 * the scan sent with no origin matches nothing: a folder name could be
 * another repo's, and a repo's rule must never reach the wrong one.
 */
export function spacesOfRepo(
  bindings: readonly { originUrl: string; spaceId: string | null }[],
  repo: KnowledgeRepo
): Set<string> {
  if (!repo.origin) return new Set();
  const wanted = normalizeOriginUrl(repo.origin);
  return new Set(
    bindings
      .filter(
        (b) => b.spaceId !== null && normalizeOriginUrl(b.originUrl) === wanted
      )
      .map((b) => b.spaceId as string)
  );
}

/**
 * The Space bound to the repo (`spacesOfRepo`). Exactly one, or Harbor
 * refuses: a repo's rule must never silently reach every repo.
 */
async function spaceOfRepo(
  workspaceId: string,
  repo: KnowledgeRepo
): Promise<string> {
  if (!repo.origin) {
    throw new AppError(
      `Harbor can't tell which project ${repo.name} is. Run harbor init in it.`,
      409
    );
  }
  const bindings = await prisma.repoBinding.findMany({
    where: { workspaceId, spaceId: { not: null } },
    select: { originUrl: true, spaceId: true },
  });
  const spaces = spacesOfRepo(bindings, repo);
  if (spaces.size === 1) return [...spaces][0]!;
  throw new AppError(
    spaces.size === 0
      ? `Harbor does not know which Space ${repo.name} belongs to, so it cannot add a rule for that project alone. Run harbor init in ${repo.path}, then choose again.`
      : `More than one Space is linked to ${repo.name}, so Harbor cannot tell which one this rule is for. Add it in Harbor's rules instead.`,
    409
  );
}

export const prismaHarborPort: HarborPort = {
  async workspaceFor(userId) {
    const workspace = await prisma.workspace.findFirst({
      where: { ownerId: userId },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (!workspace) {
      throw new AppError(
        'This account has no Harbor workspace yet. Sign in to Harbor once in the browser, then scan again.',
        404
      );
    }
    return workspace.id;
  },

  async citations(workspaceId, since) {
    const rows = await prisma.sessionCitation.findMany({
      where: { workspaceId, occurredAt: { gte: since } },
      select: { citedAtomIds: true, occurredAt: true },
    });
    return rows.map((r) => ({ atomIds: r.citedAtomIds, at: r.occurredAt }));
  },

  async promptStats(workspaceId, since) {
    const where = {
      workspaceId,
      occurredAt: { gte: since },
      blockChars: { not: null },
    };
    const [all, none] = await Promise.all([
      prisma.sessionRetrievalLog.aggregate({
        where,
        _count: { _all: true },
        _avg: { blockChars: true },
      }),
      prisma.sessionRetrievalLog.count({ where: { ...where, blockChars: 0 } }),
    ]);
    const prompts = all._count._all;
    const avgChars = all._avg.blockChars;
    return {
      // About four characters to a token, the estimate `context-budget` uses.
      averageTokens:
        prompts > 0 && avgChars !== null ? Math.round(avgChars / 4) : null,
      prompts,
      promptsWithNone: none,
    };
  },

  embed: embedLocal,

  judge(workspaceId) {
    if (!conflictModelAvailable()) return null;
    return async (a, b) => {
      try {
        const verdict = await classifyConflictPair(a, b, {
          pii: await workspacePii(workspaceId),
        });
        return verdict.label === 'CONTRADICTS';
      } catch (error) {
        logger.warn('[knowledge] The conflict classifier failed on one pair.', {
          error: error instanceof Error ? error.message : 'unknown',
        });
        return null;
      }
    };
  },

  async liveRules(workspaceId) {
    const [rules, bindings, imported] = await Promise.all([
      prisma.convention.findMany({
        where: {
          workspaceId,
          status: ConventionStatus.ACTIVE,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        orderBy: { createdAt: 'desc' },
        take: LIVE_RULES_MAX,
        select: {
          id: true,
          body: true,
          createdAt: true,
          scopeLevel: true,
          spaceId: true,
          spaceIds: true,
          recommendationId: true,
        },
      }),
      prisma.repoBinding.findMany({
        where: { workspaceId, spaceId: { not: null } },
        select: { originUrl: true, spaceId: true },
      }),
      // The rules a repo's rules file was copied in from (`harbor init`'s
      // import), so a check never reports the copy as written twice
      // against the file it came from.
      prisma.stagedMemoryChunk.findMany({
        where: {
          workspaceId,
          sourceSessionId: { startsWith: RULES_IMPORT_SESSION_PREFIX },
          recommendationId: { not: null },
        },
        select: { sourceSessionId: true, recommendationId: true },
      }),
    ]);
    const copiedFrom = new Map<string, string>();
    for (const chunk of imported) {
      const path = rulesImportPath(chunk.sourceSessionId);
      if (path !== null && chunk.recommendationId !== null)
        copiedFrom.set(chunk.recommendationId, path);
    }
    const originsOf = new Map<string, string[]>();
    for (const b of bindings) {
      const list = originsOf.get(b.spaceId as string) ?? [];
      list.push(b.originUrl);
      originsOf.set(b.spaceId as string, list);
    }
    return rules.map((r) => ({
      id: r.id,
      text: r.body,
      createdAt: r.createdAt,
      copiedFrom:
        r.recommendationId === null
          ? null
          : (copiedFrom.get(r.recommendationId) ?? null),
      // A project rule reaches every repo its Spaces bind; `spaceId` mirrors
      // spaceIds[0] and is the only target on some rows, so both are read.
      origins:
        r.scopeLevel === ContextScopeLevel.WORKSPACE
          ? null
          : [
              ...new Set([...r.spaceIds, ...(r.spaceId ? [r.spaceId] : [])]),
            ].flatMap((s) => originsOf.get(s) ?? []),
    }));
  },

  async createRule(actor, text, repo) {
    const scope = repo
      ? {
          scopeLevel: ContextScopeLevel.PROJECT,
          spaceIds: [await spaceOfRepo(actor.workspaceId, repo)],
        }
      : { scopeLevel: ContextScopeLevel.WORKSPACE, spaceIds: [] };
    const convention = await createRule(actor, {
      body: text,
      category: ConventionCategory.OTHER,
      scope,
      source: ConventionSource.MANUAL,
    });
    return convention.id;
  },

  async retireRule(actor, conventionId) {
    await retireRule(actor, conventionId, null);
  },

  async restoreRule(actor, conventionId) {
    // ARCHIVED back to ACTIVE through the rules page's own write path, which
    // audits it and puts the rule back in recall.
    await updateRule(actor, conventionId, { status: ConventionStatus.ACTIVE });
  },

  async editRule(actor, conventionId, text) {
    await updateRule(actor, conventionId, { body: text });
  },

  async createGuardrail(actor, input, repo) {
    const guardrails = serviceRegistry.getGuardrailService();
    const matcher = commandMatcher(input.pattern);
    const clash = await prisma.guardrail.findFirst({
      where: {
        workspaceId: actor.workspaceId,
        matcher: { path: ['id'], equals: matcher.id },
      },
      select: { id: true },
    });
    if (clash) {
      throw new AppError(
        `Harbor already blocks ${input.pattern}. Change it on the Guardrails page.`,
        409
      );
    }
    const spaceId = repo ? await spaceOfRepo(actor.workspaceId, repo) : null;
    const created = await guardrails.create(actor.workspaceId, actor.userId, {
      title: titleFromRule(input.message),
      matcher,
      origin: GuardrailOrigin.AUTHORED,
      scopeLevel: spaceId
        ? ContextScopeLevel.PROJECT
        : ContextScopeLevel.WORKSPACE,
      spaceId,
    });
    await guardrails.promote(
      created.id,
      actor.workspaceId,
      actor.userId,
      input.mode === 'block' ? GuardrailMode.BLOCK : GuardrailMode.HOLD
    );
    return created.id;
  },

  async removeGuardrail(actor, guardrailId) {
    await serviceRegistry
      .getGuardrailService()
      .remove(guardrailId, actor.workspaceId);
  },
};
