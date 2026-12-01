/**
 * Guardrail suggestions from the workspace's own work: the read, the drafting, and
 * the three answers (Stop it, Not for us, and the repo facts the CLI sends).
 *
 * Never from what anybody ran. The deciding logic is
 * pure and lives in `lib/guardrails/suggestions.ts`; this loads the rows and
 * writes the answers.
 */
import { createHash } from 'node:crypto';

import {
  ContextScopeLevel,
  ConventionCategory,
  ConventionStatus,
  GuardrailMode,
  GuardrailOrigin,
  Prisma,
  RecommendationConfidence,
  RecommendationSourceType,
  RecommendationType,
} from '@prisma/client';

import { visibleScopeArms } from '@/lib/authz/knowledge-scope';
import {
  catalogEntry,
  isOffered,
  type CatalogEntry,
} from '@/lib/guardrails/catalog';
import {
  buildSuggestions,
  mightNameACommand,
  shapeKey,
  type GuardrailSuggestion,
  type RepoGuardrailFacts,
  type SuggestionSource,
} from '@/lib/guardrails/suggestions';
import {
  draftGuardrailMatcher,
  MAX_GUARDRAIL_TITLE,
} from '@/lib/kg/guardrail-drafter';
import { workspacePii } from '@/lib/kg/workspace-people';
import logger from '@/lib/utils/logger';
import { resolveWorkspaceUsageActor } from '@/lib/utils/usage-actor';
import { AppError } from '@/middleware/error-handler';
import { normalizeOriginUrl } from '@/utils/origin-url';

import { BaseService } from './base.service';
import { ruleFitsAsTitle, titleFromRule } from './guardrail.service';
import type { RuleVoice } from './recommendation.service';
import { serviceRegistry } from './service-registry';

/** A library entry, in the shape `accept` creates from: no workspace source behind it. */
function librarySuggestion(entry: CatalogEntry): GuardrailSuggestion {
  return {
    key: entry.matcher.id,
    command: entry.command,
    title: entry.why,
    severity: entry.severity,
    catalogId: entry.matcher.id,
    matcher: entry.matcher,
    remedy: entry.remedy ?? null,
    sources: [],
    fromWorkspace: false,
  };
}

/** How many rules one `draft` call asks the model about. Small, so the request stays short. */
const DRAFT_BATCH = 12;
/** How many of those run at once. */
const DRAFT_CONCURRENCY = 4;

export interface SuggestionList {
  suggestions: GuardrailSuggestion[];
  /** Live rules that might name a command and have not been asked about yet. */
  undrafted: number;
}

interface AcceptResult {
  created: { id: string; key: string; title: string }[];
  /** Keys that are not offered any more: accepted elsewhere, dismissed, or gone. */
  missing: string[];
}

interface RuleRow {
  id: string;
  body: string;
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
  spaceIds: string[];
  /** The proposal it landed from, where a person's spoken words are found. */
  recommendationId: string | null;
}

export function bodyHash(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

/** The Space a rule's guardrail is created in: its first, when it is filed in one. */
function ruleSpace(rule: RuleRow): string | null {
  if (rule.scopeLevel !== ContextScopeLevel.PROJECT) return null;
  return rule.spaceIds[0] ?? rule.spaceId ?? null;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** What a suggestion's provenance looks like stored on the guardrail: no rule text, which lives on the rule. */
function storedSources(
  sources: readonly SuggestionSource[]
): Prisma.InputJsonValue {
  return {
    sources: sources.map((s) => {
      switch (s.kind) {
        case 'rule':
          return { kind: s.kind, conventionId: s.conventionId };
        case 'deny':
          return {
            kind: s.kind,
            originUrl: s.originUrl,
            agent: s.agent,
            entry: s.entry,
          };
        case 'script':
          return {
            kind: s.kind,
            originUrl: s.originUrl,
            file: s.file,
            name: s.name,
            command: s.command,
          };
        case 'catalog':
          return {
            kind: s.kind,
            originUrls: [...s.originUrls],
            tools: [...s.tools],
          };
      }
    }),
  };
}

export class GuardrailSuggestionService extends BaseService {
  /**
   * One drafting pass per workspace at a time. Two tabs on /guardrails would
   * otherwise ask the model about the same rules twice and race on the cache.
   */
  private static drafting = new Map<
    string,
    Promise<{ drafted: number; remaining: number }>
  >();

  /**
   * Store what the CLI's scan found in one repo.
   *
   * Matched on the normalized origin, the way `repoSpaces` matches: a
   * binding saved with `.git` or an ssh spelling is the same repo.
   */
  async saveRepoFacts(
    workspaceId: string,
    originUrl: string,
    facts: RepoGuardrailFacts
  ): Promise<{ stored: true }> {
    const origin = normalizeOriginUrl(originUrl);
    const bindings = await this.prisma.repoBinding.findMany({
      where: { workspaceId },
      select: { id: true, originUrl: true },
    });
    const binding = bindings.find(
      (b) => normalizeOriginUrl(b.originUrl) === origin
    );
    if (!binding) {
      throw new AppError('This repo is not bound to the workspace', 404);
    }
    await this.prisma.repoBinding.update({
      where: { id: binding.id },
      data: {
        guardrailFacts: facts as unknown as Prisma.InputJsonValue,
        guardrailFactsAt: new Date(),
      },
    });
    return { stored: true };
  }

  /** The live rules this reader can see that might name a command. */
  private async candidateRules(
    workspaceId: string,
    readableSpaceIds: string[]
  ): Promise<RuleRow[]> {
    const rules = await this.prisma.convention.findMany({
      where: {
        workspaceId,
        status: ConventionStatus.ACTIVE,
        OR: visibleScopeArms(readableSpaceIds, { multiTarget: true }),
      },
      select: {
        id: true,
        body: true,
        scopeLevel: true,
        spaceId: true,
        spaceIds: true,
        recommendationId: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    return rules.filter((rule) => mightNameACommand(rule.body));
  }

  async list(
    workspaceId: string,
    readableSpaceIds: string[]
  ): Promise<SuggestionList> {
    const [rules, bindings, existing, dismissals] = await Promise.all([
      this.candidateRules(workspaceId, readableSpaceIds),
      this.prisma.repoBinding.findMany({
        where: {
          workspaceId,
          OR: [{ spaceId: null }, { spaceId: { in: readableSpaceIds } }],
        },
        select: { originUrl: true, guardrailFacts: true },
      }),
      // Every guardrail, readable or not: a command one already covers is not offered again.
      this.prisma.guardrail.findMany({
        where: { workspaceId },
        select: { matcher: true, conventionId: true },
      }),
      this.prisma.guardrailSuggestionDismissal.findMany({
        where: { workspaceId },
        select: { key: true },
      }),
    ]);

    const drafts = await this.prisma.guardrailDraft.findMany({
      where: { conventionId: { in: rules.map((r) => r.id) } },
      select: {
        conventionId: true,
        bodyHash: true,
        outcome: true,
        matcher: true,
        title: true,
      },
    });
    const current = new Map<string, (typeof drafts)[number]>();
    const hashes = new Map(rules.map((r) => [r.id, bodyHash(r.body)]));
    for (const draft of drafts) {
      if (hashes.get(draft.conventionId) === draft.bodyHash) {
        current.set(draft.conventionId, draft);
      }
    }

    const drafted = rules.flatMap((rule) => {
      const draft = current.get(rule.id);
      if (!draft || draft.outcome !== 'matcher' || draft.matcher === null)
        return [];
      return [
        {
          conventionId: rule.id,
          body: rule.body,
          spaceId: ruleSpace(rule),
          matcher:
            draft.matcher as unknown as GuardrailSuggestion['matcher'] & {
              program: string;
            },
          // The rule's own words whenever they fit, as the single draft does.
          title: ruleFitsAsTitle(rule.body)
            ? titleFromRule(rule.body)
            : (draft.title ?? titleFromRule(rule.body)),
        },
      ];
    });

    // A rule a person stated to their agent
    // carries their words as the suggestion's evidence. Read only for the rules
    // that became a suggestion, which is a handful, and best-effort: the words
    // are evidence, and the suggestions stand without them.
    const voices = await serviceRegistry
      .getRecommendationService()
      .ruleVoices(
        workspaceId,
        rules
          .filter((rule) => drafted.some((d) => d.conventionId === rule.id))
          .map((rule) => rule.recommendationId)
      )
      .catch((err: unknown) => {
        logger.warn('[guardrail-suggestions] spoken words unread', {
          workspaceId,
          error: err instanceof Error ? err.message : String(err),
        });
        return new Map<string, RuleVoice>();
      });
    const recommendationOf = new Map(
      rules.map((rule) => [rule.id, rule.recommendationId])
    );
    const voiced = drafted.map((draft) => {
      const recommendationId = recommendationOf.get(draft.conventionId);
      const voice = recommendationId ? voices.get(recommendationId) : undefined;
      return voice?.statedBy
        ? { ...draft, statedBy: voice.statedBy, saidBy: voice.author }
        : draft;
    });

    const suggestions = buildSuggestions({
      repos: bindings.map((b) => ({
        originUrl: normalizeOriginUrl(b.originUrl),
        facts:
          (b.guardrailFacts as unknown as RepoGuardrailFacts | null) ?? null,
      })),
      drafts: voiced,
      existing,
      dismissed: new Set(dismissals.map((d) => d.key)),
    });

    return {
      suggestions,
      undrafted: rules.filter((rule) => !current.has(rule.id)).length,
    };
  }

  /**
   * Ask the drafter about the next few live rules it has not seen, and cache
   * each real answer. Returns how many it answered and how many are left.
   *
   * A failure is not cached. A timeout says nothing about the rule, so
   * it stays undrafted, and the page stops asking when a pass answers none.
   */
  async draftPending(
    workspaceId: string,
    readableSpaceIds: string[]
  ): Promise<{ drafted: number; remaining: number }> {
    const inFlight = GuardrailSuggestionService.drafting.get(workspaceId);
    if (inFlight) return inFlight;

    const run = this.draftBatch(workspaceId, readableSpaceIds).finally(() => {
      GuardrailSuggestionService.drafting.delete(workspaceId);
    });
    GuardrailSuggestionService.drafting.set(workspaceId, run);
    return run;
  }

  private async draftBatch(
    workspaceId: string,
    readableSpaceIds: string[]
  ): Promise<{ drafted: number; remaining: number }> {
    const rules = await this.candidateRules(workspaceId, readableSpaceIds);
    const known = await this.prisma.guardrailDraft.findMany({
      where: { conventionId: { in: rules.map((r) => r.id) } },
      select: { conventionId: true, bodyHash: true },
    });
    const answered = new Set(
      known.map((d) => `${d.conventionId}:${d.bodyHash}`)
    );
    const pending = rules.filter(
      (rule) => !answered.has(`${rule.id}:${bodyHash(rule.body)}`)
    );
    if (pending.length === 0) return { drafted: 0, remaining: 0 };

    const batch = pending.slice(0, DRAFT_BATCH);
    // Workspace-level spend, attributed to the owner, as the single draft's is.
    const actor = await resolveWorkspaceUsageActor(workspaceId);
    const meter = actor
      ? { workspaceId, userId: actor, feature: 'guardrail_draft' as const }
      : undefined;
    const pii = await workspacePii(workspaceId);

    let drafted = 0;
    for (let i = 0; i < batch.length; i += DRAFT_CONCURRENCY) {
      const slice = batch.slice(i, i + DRAFT_CONCURRENCY);
      const answers = await Promise.all(
        slice.map((rule) =>
          draftGuardrailMatcher({
            ruleBody: rule.body,
            pii,
            meter,
          })
        )
      );
      for (const [index, answer] of answers.entries()) {
        if (await this.saveDraft(workspaceId, slice[index], answer)) {
          drafted += 1;
        }
      }
    }

    logger.info('[guardrail-suggestions] drafted rules', {
      workspaceId,
      asked: batch.length,
      drafted,
    });
    return { drafted, remaining: pending.length - drafted };
  }

  /**
   * Ask the drafter about ONE live rule now,
   * rather than when a curator next opens /guardrails. Called when a rule a
   * person stated goes live, so "never push to master" said in a session is a
   * suggestion by the time anyone looks.
   *
   * It files an answer, never a guardrail. The cached draft is what
   * `list` already offers as `rule:<conventionId>`, so the suggestion reaches
   * a curator through the page's own reader-scoped read, and only Stop it in
   * the open turns it on. Same meter, PII setting and cache as a pass.
   *
   * Never throws past a failed lookup: the caller fires and forgets.
   */
  async draftRule(
    workspaceId: string,
    conventionId: string
  ): Promise<'drafted' | 'skipped' | 'failed'> {
    const rule = await this.prisma.convention.findFirst({
      where: { id: conventionId, workspaceId, status: ConventionStatus.ACTIVE },
      select: {
        id: true,
        body: true,
        scopeLevel: true,
        spaceId: true,
        spaceIds: true,
        recommendationId: true,
      },
    });
    if (!rule || !mightNameACommand(rule.body)) return 'skipped';
    const known = await this.prisma.guardrailDraft.findUnique({
      where: {
        conventionId_bodyHash: {
          conventionId: rule.id,
          bodyHash: bodyHash(rule.body),
        },
      },
      select: { conventionId: true },
    });
    if (known) return 'skipped';

    const actor = await resolveWorkspaceUsageActor(workspaceId);
    const answer = await draftGuardrailMatcher({
      ruleBody: rule.body,
      pii: await workspacePii(workspaceId),
      meter: actor
        ? { workspaceId, userId: actor, feature: 'guardrail_draft' as const }
        : undefined,
    });
    return (await this.saveDraft(workspaceId, rule, answer))
      ? 'drafted'
      : 'failed';
  }

  /** Cache one real answer about one rule. A failure is not cached: false. */
  private async saveDraft(
    workspaceId: string,
    rule: Pick<RuleRow, 'id' | 'body'>,
    answer: Awaited<ReturnType<typeof draftGuardrailMatcher>>
  ): Promise<boolean> {
    if (answer.outcome === 'failed') return false;
    const hash = bodyHash(rule.body);
    const data =
      answer.outcome === 'matcher'
        ? {
            outcome: 'matcher',
            matcher: answer.matcher as unknown as Prisma.InputJsonValue,
            title: answer.title
              ? clip(answer.title, MAX_GUARDRAIL_TITLE)
              : null,
            reason: answer.reason,
          }
        : {
            outcome: 'unbindable',
            matcher: Prisma.DbNull,
            title: null,
            reason: answer.reason,
          };
    await this.prisma.guardrailDraft.upsert({
      where: {
        conventionId_bodyHash: { conventionId: rule.id, bodyHash: hash },
      },
      create: { workspaceId, conventionId: rule.id, bodyHash: hash, ...data },
      update: data,
    });
    return true;
  }

  /**
   * "Stop it": create each suggestion as a guardrail that blocks.
   *
   * **Built from the server's own copy of the suggestion, never from the
   * request.** The page sends keys; what gets enforced is what this workspace's
   * rules and repos actually ask for, recomputed here.
   *
   * Created, then armed, through the two existing doors. `create` keeps
   * its one-id-per-rule check and `promote` stamps who armed it and when, which
   * is the record a blocking rule has to carry.
   */
  async accept(
    workspaceId: string,
    userId: string,
    readableSpaceIds: string[],
    keys: string[]
  ): Promise<AcceptResult> {
    const { suggestions } = await this.list(workspaceId, readableSpaceIds);
    const byKey = new Map(suggestions.map((s) => [s.key, s]));
    for (const entry of await this.libraryOnly(workspaceId, keys, byKey)) {
      byKey.set(entry.matcher.id, librarySuggestion(entry));
    }
    const guardrails = serviceRegistry.getGuardrailService();

    const created: AcceptResult['created'] = [];
    const missing: string[] = [];
    for (const key of [...new Set(keys)]) {
      const suggestion = byKey.get(key);
      if (!suggestion) {
        missing.push(key);
        continue;
      }
      const rule = suggestion.sources.find((s) => s.kind === 'rule');
      const spaceId = rule?.kind === 'rule' ? rule.spaceId : null;
      const scopeLevel = spaceId
        ? ContextScopeLevel.PROJECT
        : ContextScopeLevel.WORKSPACE;

      const row = await guardrails.create(workspaceId, userId, {
        title: clip(suggestion.title, MAX_GUARDRAIL_TITLE),
        matcher: suggestion.matcher as unknown as Prisma.InputJsonValue,
        origin: GuardrailOrigin.AUTHORED,
        scopeLevel,
        spaceId,
        conventionId: rule?.kind === 'rule' ? rule.conventionId : null,
        remedy: suggestion.remedy as unknown as Prisma.InputJsonValue | null,
        // Added from the library: nothing the workspace wrote asked for it.
        suggestedFrom:
          suggestion.sources.length > 0
            ? storedSources(suggestion.sources)
            : null,
      });
      await guardrails.promote(
        row.id,
        workspaceId,
        userId,
        GuardrailMode.BLOCK,
        readableSpaceIds
      );
      created.push({ id: row.id, key, title: row.title });
    }
    return { created, missing };
  }

  /**
   * The library entries among `keys` that are not suggested, because no repo
   * uses their tool or somebody said "Not for us", and are not on yet either.
   *
   * The library offers all of them, so Add must work for all of them.
   * A key the suggestions dropped as COVERED stays refused here too: one
   * command never gets two guardrails.
   */
  private async libraryOnly(
    workspaceId: string,
    keys: readonly string[],
    suggested: ReadonlyMap<string, unknown>
  ): Promise<CatalogEntry[]> {
    const entries = [...new Set(keys)]
      .filter((key) => !suggested.has(key))
      .flatMap((key) => catalogEntry(key) ?? [])
      .filter(isOffered);
    if (entries.length === 0) return [];

    const existing = await this.prisma.guardrail.findMany({
      where: { workspaceId },
      select: { matcher: true },
    });
    const coveredIds = new Set(
      existing.map((g) => (g.matcher as { id?: unknown } | null)?.id)
    );
    const coveredShapes = new Set(existing.map((g) => shapeKey(g.matcher)));
    return entries.filter(
      (entry) =>
        !coveredIds.has(entry.matcher.id) &&
        !coveredShapes.has(shapeKey(entry.matcher))
    );
  }

  /**
   * "Not for us": stop offering it, and when the person said why, file the
   * reason into Review as a proposed rule, so agents learn it as well.
   */
  async dismiss(
    workspaceId: string,
    userId: string,
    readableSpaceIds: string[],
    key: string,
    note: string | null
  ): Promise<{ proposalId: string | null }> {
    const reason = note?.trim() ?? '';
    let proposalId: string | null = null;

    if (reason !== '') {
      const { suggestions } = await this.list(workspaceId, readableSpaceIds);
      const command = suggestions.find((s) => s.key === key)?.command ?? null;
      const body =
        command === null || reason.toLowerCase().includes(command.toLowerCase())
          ? reason
          : `About \`${command}\`: ${reason}`;
      const proposal = await serviceRegistry
        .getRecommendationService()
        .createProposal({
          type: RecommendationType.CONVENTION,
          body,
          category: ConventionCategory.WORKFLOW,
          workspaceId,
          // A person typed it on /guardrails, which is what MANUAL means.
          sourceType: RecommendationSourceType.MANUAL,
          confidence: RecommendationConfidence.HIGH,
          capturedBy: 'guardrail-suggestion',
          originatorId: userId,
          scopeLevel: ContextScopeLevel.WORKSPACE,
        });
      proposalId = proposal?.id ?? null;
    }

    await this.prisma.guardrailSuggestionDismissal.upsert({
      where: { workspaceId_key: { workspaceId, key } },
      create: { workspaceId, key, recommendationId: proposalId },
      update: { recommendationId: proposalId },
    });
    return { proposalId };
  }
}
