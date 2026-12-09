/**
 * Harbor's own live rules as knowledge items. The scanner never sends them:
 * they live in the database, so the backend puts them into every snapshot it
 * builds from and every read it answers, and the checks see them next to the
 * rules in files.
 */
import { createHash } from 'node:crypto';

import { normalizeOriginUrl } from '@/utils/origin-url';

import type {
  Finding,
  KnowledgeItem,
  KnowledgeRepo,
  KnowledgeSnapshot,
} from './contract';
import { normalizeRule } from './text';

/** One live rule in Harbor, and where it reaches. */
export interface LiveRule {
  id: string;
  text: string;
  createdAt: Date;
  /** The origins of the repos its Spaces bind; null when it reaches the whole workspace. */
  origins: string[] | null;
  /**
   * The repo file it was copied in from (`harbor init`'s rules import, e.g.
   * `CLAUDE.md`); null or absent for a rule written any other way.
   */
  copiedFrom?: string | null;
}

/** The contract's item id for a Harbor rule: sha1 of its path and normalized text. */
export function harborItemId(conventionId: string, text: string): string {
  return createHash('sha1')
    .update(`harbor:${conventionId}\n${normalizeRule(text)}`)
    .digest('hex');
}

function sameRepo(repo: KnowledgeRepo, origin: string): boolean {
  const bound = normalizeOriginUrl(origin);
  if (repo.origin) return normalizeOriginUrl(repo.origin) === bound;
  // No origin from the scan: the folder name an origin usually ends in.
  return bound
    .toLowerCase()
    .replace(/\.git$/, '')
    .endsWith(`/${repo.name.toLowerCase()}`);
}

/**
 * The project a rule belongs to in this scan: null for a workspace rule, the
 * one scanned repo its Spaces bind, null again when it binds several (it then
 * reaches each of them), and undefined when it binds none that was scanned.
 */
function repoOf(
  rule: LiveRule,
  repos: readonly KnowledgeRepo[]
): string | null | undefined {
  if (rule.origins === null) return null;
  const origins = rule.origins;
  const matched = repos.filter((r) => origins.some((o) => sameRepo(r, o)));
  if (matched.length === 0) return undefined;
  return matched.length === 1 ? matched[0]!.id : null;
}

/**
 * The snapshot with its Harbor items replaced by the live rules: a rule
 * retired or rewritten since the scan is gone or shows its new text. Every
 * agent on this Mac gets a Harbor rule, so each one reads it.
 */
export function withLiveRules(
  snapshot: KnowledgeSnapshot,
  rules: readonly LiveRule[]
): KnowledgeSnapshot {
  const live: KnowledgeItem[] = [];
  for (const rule of rules) {
    const text = rule.text.trim();
    if (!text) continue;
    const repoId = repoOf(rule, snapshot.repos);
    if (repoId === undefined) continue;
    live.push({
      id: harborItemId(rule.id, text),
      text,
      source: { kind: 'harbor', path: `harbor:${rule.id}`, line: null },
      repoId,
      loadedBy: [...snapshot.agents],
      heading: null,
      writtenAt: rule.createdAt.toISOString(),
      ...(rule.copiedFrom ? { copiedFrom: rule.copiedFrom } : {}),
    });
  }
  return {
    ...snapshot,
    items: [
      ...snapshot.items.filter((i) => i.source.kind !== 'harbor'),
      ...live,
    ],
  };
}

/**
 * Open findings that still describe Harbor as it is: one quoting a Harbor
 * rule that was retired or rewritten since the scan is dropped until the
 * next scan rebuilds it. Decided findings stay, as a record.
 */
export function stillTrue(
  findings: readonly Finding[],
  snapshot: KnowledgeSnapshot
): Finding[] {
  const textOf = new Map(
    snapshot.items
      .filter((i) => i.source.kind === 'harbor')
      .map((i) => [i.source.path, i.text])
  );
  return findings.filter(
    (f) =>
      f.status !== 'open' ||
      f.evidence.every(
        (e) =>
          e.path === null ||
          !e.path.startsWith('harbor:') ||
          textOf.get(e.path) === e.text
      )
  );
}
