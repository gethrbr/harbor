/**
 * A repo's own agent-rules files (`CLAUDE.md`, `AGENTS.md`), sent once by
 * `harbor init` and filed as proposals in /review: the GitHub connector's rules
 * arm run once, from the CLI.
 *
 * The read is the arm's (`sectionizeRules`, then the shared distill engine); the
 * write is a person's capture (`captureLearning`), so every capture check
 * applies. Where the edition holds captures, each uses `holdForReview`, gating
 * both auto paths; the local edition goes live at once. Once per repo and path: a finished file's
 * path goes on `rulesImportedPaths`; a file whose every section failed at the
 * model is not marked and is retried. No cost ceiling, since a person waits.
 */
import { isProviderAvailable } from '@harbor/ai';
import { ContextScopeLevel, LearningKind } from '@prisma/client';

import { KG_RULES_DISTILL_MODEL } from '@/lib/constants/kg-models';
import {
  readWorkspaceRoster,
  type KnownPerson,
} from '@/lib/kg/workspace-people';
import { prisma } from '@/lib/utils/db';
import logger from '@/lib/utils/logger';
import { redactSecretsInString } from '@/lib/utils/secret-patterns';
import { RULES_IMPORT_MAX_FILES } from '@/lib/validations/repo-binding.validation';
import { RULES_IMPORT_SESSION_PREFIX } from '@/services/capture-origin';
import { captureLearning } from '@/services/learning-capture.service';
import {
  REPO_RULES_L2_SYSTEM,
  REPO_RULES_L3_SYSTEM,
} from '@/services/sources/distill/core-prompts';
import {
  distillSourceEvent,
  RULES_MAX_ATOMS_PER_SECTION,
  type DistillSource,
} from '@/services/sources/distill/distill-engine';
import {
  documentTitleFromMarkdown,
  isAgentRulesPath,
} from '@/services/sources/distill/repo-doc';
import {
  RULES_PER_SECTION,
  rulesFileVerbatim,
  sectionizeRulesFile,
} from '@/services/sources/distill/sectionize';
import type { CandidateAtomType, SourceEvent } from '@/services/sources/types';
import { extractDisplayName } from '@/utils/origin-url';

/**
 * Sections distilled at once. Each is two model calls; eight sections of ten
 * files in one burst would be 160, so they queue four at a time.
 */
const SECTION_CONCURRENCY = 4;

/**
 * Rules filed at once. Each capture is a contradiction check with its own model
 * calls, and filing one at a time is slow enough to pass the CLI's 120 s wait.
 * Four overlaps the network waits.
 *
 * Two identical rules in flight could both stage, since the session dedupe
 * checks before it writes. A pair that slips through is two cards a reviewer
 * merges, not a wrong rule.
 */
const CAPTURE_CONCURRENCY = 4;

/**
 * One section's session: the binding, the path, the section. Per SECTION
 * rather than per file because staging rate-limits a session to 30 captures a
 * minute and a file can yield 48 (8 sections of 6).
 */
export function rulesImportSessionId(
  bindingId: string,
  path: string,
  section: number
): string {
  return `${RULES_IMPORT_SESSION_PREFIX}${bindingId}:${path}#${section}`;
}

export interface RulesImportFile {
  path: string;
  content: string;
}

interface RulesImportBinding {
  id: string;
  originUrl: string;
  spaceId: string;
}

export type RulesFileOutcome =
  | {
      path: string;
      status: 'imported';
      /** New rows waiting in /review. */
      proposed: number;
      /** Rules live at once (the local edition): agents get them now. */
      added: number;
      /** Rules the brain already held; the live rule was reinforced instead. */
      alreadyKnown: number;
      /** Rules a reviewer dismissed before; not proposed again. */
      dismissedBefore: number;
      /**
       * Sections the model call failed on, plus rules the capture refused.
       * Said rather than swallowed: the file counts as imported once any of
       * its sections was read, so what failed here is not retried by the next
       * `init`; the GitHub connector reads it on the next push. Only a file
       * whose every section failed is tried again.
       */
      failed: number;
      /**
       * Only on a file past the rules ceiling (`MAX_RULES_SECTIONS`): the
       * rules read, and the rules after them that were not. Absent when the
       * whole file was read.
       */
      rulesRead?: number;
      rulesNotRead?: number;
    }
  | { path: string; status: 'already_imported' }
  | { path: string; status: 'not_a_rules_file' };

interface RulesImportResult {
  files: RulesFileOutcome[];
}

function learningKindFor(type: CandidateAtomType): LearningKind {
  switch (type) {
    case 'pattern':
      return LearningKind.PATTERN;
    case 'gotcha':
      return LearningKind.GOTCHA;
    case 'fact':
      return LearningKind.FACT;
    case 'convention':
    default:
      return LearningKind.CONVENTION;
  }
}

async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const at = next++;
      out[at] = await fn(items[at]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return out;
}

/**
 * The rules arm's distill source, for one section of one file.
 *
 * The twin of the `isRules` branch of `GithubConnector.distill`
 * (`services/connectors/github.connector.ts`): the same prompt pair, the same
 * atom budget, `atomIsAgentDirective` for the same reason. `connectorId` is
 * nominal (the engine stamps it on provenance and the meter tag, and no
 * connector read this file); the writer below files by evidence, not by it.
 */
export function rulesDistillSource(
  spaceId: string,
  userId: string
): DistillSource {
  return {
    connectorId: 'github',
    atomIsAgentDirective: true,
    armReportsChanges: false,
    l2System: REPO_RULES_L2_SYSTEM,
    l3System: REPO_RULES_L3_SYSTEM,
    l3Model: KG_RULES_DISTILL_MODEL,
    maxAtomsPerItem: RULES_MAX_ATOMS_PER_SECTION,
    scope: { level: ContextScopeLevel.PROJECT, spaceId },
    // The person who ran `init` is the author on record; the file names no
    // one, and the capture below is theirs.
    resolveAtomOrigin: () => ({
      resolvedUserId: userId,
      confidenceSignals: [true],
    }),
  };
}

/**
 * The binding's mark, or, for a file imported before the mark existed, a row
 * it staged then.
 */
async function alreadyImported(
  workspaceId: string,
  bindingId: string,
  path: string
): Promise<boolean> {
  const marked = await prisma.repoBinding.findFirst({
    where: { id: bindingId, workspaceId, rulesImportedPaths: { has: path } },
    select: { id: true },
  });
  if (marked) return true;
  const row = await prisma.stagedMemoryChunk.findFirst({
    where: {
      workspaceId,
      sourceSessionId: {
        startsWith: `${RULES_IMPORT_SESSION_PREFIX}${bindingId}:${path}#`,
      },
    },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Put the path on the binding's mark. One UPDATE whose WHERE skips a path
 * already there, so two `init`s finishing together still leave it once.
 *
 * A failed write is logged, not thrown: the rules already landed and the
 * person is owed the counts. The cost is one more read of the file on the
 * next `init`, which reinforces or refuses and never stages a second row.
 */
async function markImported(
  workspaceId: string,
  bindingId: string,
  path: string
): Promise<void> {
  try {
    await prisma.repoBinding.updateMany({
      where: {
        id: bindingId,
        workspaceId,
        NOT: { rulesImportedPaths: { has: path } },
      },
      data: { rulesImportedPaths: { push: path } },
    });
  } catch (err) {
    logger.warn('[rules-import] could not mark the file imported', {
      workspaceId,
      bindingId,
      path,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function importFile(args: {
  workspaceId: string;
  userId: string;
  binding: RulesImportBinding;
  file: RulesImportFile;
  people: readonly KnownPerson[];
}): Promise<RulesFileOutcome> {
  const { workspaceId, userId, binding, file, people } = args;
  if (!isAgentRulesPath(file.path)) {
    return { path: file.path, status: 'not_a_rules_file' };
  }
  if (await alreadyImported(workspaceId, binding.id, file.path)) {
    return { path: file.path, status: 'already_imported' };
  }

  // No key for the distill model (a keyless local install): every section
  // would fail at the model, and the file would stay unread on every `init`.
  if (!isProviderAvailable(KG_RULES_DISTILL_MODEL.provider)) {
    return importFileVerbatim({ workspaceId, userId, binding, file });
  }

  const repo = extractDisplayName(binding.originUrl);
  const title = documentTitleFromMarkdown(file.content, file.path);
  const { sections, rulesRead, rulesNotRead } = sectionizeRulesFile(
    file.content,
    title,
    file.path,
    'cli-rules'
  );
  const source = rulesDistillSource(binding.spaceId, userId);

  const perSection = await mapLimited(
    sections,
    SECTION_CONCURRENCY,
    async (section) => {
      const event: SourceEvent = {
        source: 'github',
        kind: 'message',
        workspaceId,
        integrationId: '',
        externalId: `rules-import:${binding.id}:${file.path}:${section.index}`,
        occurredAt: new Date().toISOString(),
        actor: {},
        // `false`, the safe side: nothing here says who could write the file,
        // and the capture below is held whatever this reads.
        unitIsClosed: false,
        text: section.text,
        // The rules arm's key shape, so a later push of the same file lands
        // on the same dedup suffix the connector would compute.
        conversationKey: `${repo}:rules:${file.path}#${section.index}`,
      };
      try {
        const candidates = await distillSourceEvent(
          event,
          { prisma, usageUserId: userId, people },
          source
        );
        return { index: section.index, candidates, failed: false };
      } catch (err) {
        logger.warn('[rules-import] section distill failed', {
          workspaceId,
          path: file.path,
          section: section.index,
          error: err instanceof Error ? err.message : String(err),
        });
        return { index: section.index, candidates: [], failed: true };
      }
    }
  );

  const outcome = {
    path: file.path,
    status: 'imported' as const,
    proposed: 0,
    added: 0,
    alreadyKnown: 0,
    dismissedBefore: 0,
    failed: 0,
    // Said, never silent: the tail past the ceiling was not read at all.
    ...(rulesNotRead > 0 ? { rulesRead, rulesNotRead } : {}),
  };
  for (const { failed } of perSection) {
    if (failed) outcome.failed += 1;
  }
  const results = await mapLimited(
    perSection.flatMap(({ index, candidates }) =>
      candidates.map((candidate) => ({ section: index, candidate }))
    ),
    CAPTURE_CONCURRENCY,
    ({ section, candidate }) =>
      captureRule({
        workspaceId,
        userId,
        binding,
        path: file.path,
        section,
        rule: {
          body: candidate.body,
          quote: candidate.provenance.sourceQuote ?? undefined,
          kind: learningKindFor(candidate.proposedType),
        },
      })
  );
  for (const result of results) {
    if (result === 'proposed') outcome.proposed += 1;
    else if (result === 'added') outcome.added += 1;
    else if (result === 'already_known') outcome.alreadyKnown += 1;
    else if (result === 'dismissed_before') outcome.dismissedBefore += 1;
    else outcome.failed += 1;
  }
  // A file whose every model call failed was never read, so it stays
  // unmarked and the next `init` tries it again.
  const nothingRead =
    perSection.length > 0 && perSection.every(({ failed }) => failed);
  if (!nothingRead) {
    await markImported(workspaceId, binding.id, file.path);
  }
  return outcome;
}

/**
 * With no AI key: the file's rules as it wrote them, each filed as a
 * held proposal like a distilled one, so a keyless install still starts with
 * the repo's written rules in /review. Same capture, same hold, same mark.
 */
async function importFileVerbatim(args: {
  workspaceId: string;
  userId: string;
  binding: RulesImportBinding;
  file: RulesImportFile;
}): Promise<RulesFileOutcome> {
  const { workspaceId, userId, binding, file } = args;
  const { rules, rulesNotRead } = rulesFileVerbatim(file.content);
  const outcome = {
    path: file.path,
    status: 'imported' as const,
    proposed: 0,
    added: 0,
    alreadyKnown: 0,
    dismissedBefore: 0,
    failed: 0,
    ...(rulesNotRead > 0 ? { rulesRead: rules.length, rulesNotRead } : {}),
  };
  const results = await mapLimited(
    rules.map((rule, at) => ({ rule, at })),
    CAPTURE_CONCURRENCY,
    ({ rule, at }) =>
      captureRule({
        workspaceId,
        userId,
        binding,
        path: file.path,
        // The session id names a section; rules are grouped as sections are.
        section: Math.floor(at / RULES_PER_SECTION),
        rule: {
          body: rule.text,
          quote: rule.quote,
          kind: LearningKind.CONVENTION,
        },
      })
  );
  for (const result of results) {
    if (result === 'proposed') outcome.proposed += 1;
    else if (result === 'added') outcome.added += 1;
    else if (result === 'already_known') outcome.alreadyKnown += 1;
    else if (result === 'dismissed_before') outcome.dismissedBefore += 1;
    else outcome.failed += 1;
  }
  await markImported(workspaceId, binding.id, file.path);
  return outcome;
}

/** A rule on its way to /review: distilled by the model, or as the file wrote it. */
interface ImportedRule {
  body: string;
  quote?: string;
  kind: LearningKind;
}

/**
 * One rule, recorded as the importing person's capture and held.
 *
 * The evidence is what /review shows as the source line: the file path, and
 * the verbatim line the rule came from (quote-checked by the engine, secrets
 * redacted here as the connector gate does). `CaptureEvidence` renders both.
 */
async function captureRule(args: {
  workspaceId: string;
  userId: string;
  binding: RulesImportBinding;
  path: string;
  section: number;
  rule: ImportedRule;
}): Promise<
  'proposed' | 'added' | 'already_known' | 'dismissed_before' | 'failed'
> {
  const { workspaceId, userId, binding, path, section, rule } = args;
  const body = redactSecretsInString(rule.body).text;
  const quote = rule.quote ? redactSecretsInString(rule.quote).text : undefined;
  let result: Awaited<ReturnType<typeof captureLearning>>;
  try {
    result = await captureLearning({
      workspaceId,
      userId,
      sessionId: rulesImportSessionId(binding.id, path, section),
      kind: rule.kind,
      content: body,
      evidence: { files: [path], ...(quote ? { snippets: [quote] } : {}) },
      spaceId: binding.spaceId,
      scope: { level: 'space', spaceId: binding.spaceId },
      autoPost: true,
      hasSidebar: false,
      originUrl: binding.originUrl,
    });
  } catch (err) {
    logger.warn('[rules-import] capture failed', {
      workspaceId,
      path,
      section,
      error: err instanceof Error ? err.message : String(err),
    });
    return 'failed';
  }
  if (result.status === 'reinforced') return 'already_known';
  if (result.status === 'dismissed_before') return 'dismissed_before';
  if (result.status === 'recorded' && result.autoPromoted) return 'added';
  return 'proposed';
}

/**
 * Read the files, file their rules as held proposals, and say what happened to
 * each. Files are read one after another so the per-section pool stays the
 * only concurrency; a failed section or capture is counted on its file and the
 * rest still land.
 */
export async function importRepoRules(args: {
  workspaceId: string;
  userId: string;
  binding: RulesImportBinding;
  files: readonly RulesImportFile[];
}): Promise<RulesImportResult> {
  const { workspaceId } = args;
  // Everyone in the workspace, so a rule that names a person reaches the
  // model masked (security #9a). Once for the whole import.
  const people = await readWorkspaceRoster(workspaceId);
  const files: RulesFileOutcome[] = [];
  for (const file of args.files.slice(0, RULES_IMPORT_MAX_FILES)) {
    files.push(
      await importFile({
        workspaceId,
        userId: args.userId,
        binding: args.binding,
        file,
        people,
      })
    );
  }
  return { files };
}
