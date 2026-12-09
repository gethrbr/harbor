/**
 * What the "Only some agents get it" card writes (decided 2026-12-09:
 * real files): each rule goes into a rules file every agent that misses it
 * reads, made when it is not there yet: AGENTS.md for Codex and OpenCode,
 * GEMINI.md for Gemini CLI, CLAUDE.md for Claude Code. An agent that keeps
 * no such file (Cursor and Copilot, for every project) gets the rule from
 * Harbor instead. The same Give the knowledge page runs (`giveToEach`), so
 * the card, the page and `harbor needs fix` write the same lines.
 */
import { AppError } from '@/middleware/error-handler';

import {
  AGENT_IDS,
  type AgentId,
  type Change,
  type KnowledgeItem,
  type KnowledgeSnapshot,
} from './contract';
import { giveToEach, groupRules, rulesOf } from './relocate';
import { fileName, normalizeRule } from './text';
import { type ItemOp, planWrites } from './writes';

export interface ShareGive {
  /** The file side first (one per file), then a Harbor rule for each rule some agent has no file for. */
  changes: Change[];
  /** The names of the files written, "AGENTS.md", each once, in order. */
  files: string[];
  /** Agents that get the rules from Harbor: they keep no file for them. */
  fromHarbor: AgentId[];
  /** The names of the files a copy moved out of: its readers read a new copy. */
  movedFrom: string[];
}

/**
 * The changes that give `chosen` to every agent on this Mac that does not
 * read them yet (`missingOf`, when the caller knows better). Null when Harbor cannot write the files (a file's text is
 * unknown or changed since the scan): the card then sends every rule to
 * Harbor, as before.
 */
export function shareGive(
  snapshot: KnowledgeSnapshot,
  files: ReadonlyMap<string, string>,
  chosen: readonly KnowledgeItem[],
  missingOf?: (item: KnowledgeItem) => readonly AgentId[]
): ShareGive | null {
  const here = AGENT_IDS.filter((a) => snapshot.agents.includes(a));
  const ops: ItemOp[] = [];
  const harbor: Change[] = [];
  const fromHarbor = new Set<AgentId>();
  const movedFrom = new Set<string>();
  // The same words in two files are one rule: given once.
  const seen = new Set<string>();
  const grouped = groupRules(snapshot.items);
  try {
    for (const item of chosen) {
      const key = `${item.repoId ?? ''}\n${normalizeRule(item.text)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const [rule] = rulesOf(snapshot.items, [item.id], false, grouped);
      if (!rule) continue;
      // A rule's first copy speaks for it, whichever copy was picked.
      const text = rule.lead.text;
      const given = giveToEach(
        rule,
        text,
        // A near copy another agent reads counts as read (the card's own
        // reckoning); without it, every agent that reads no copy.
        missingOf ? here.filter((a) => missingOf(item).includes(a)) : here,
        snapshot.items,
        snapshot
      );
      ops.push(...given.ops);
      for (const item of given.moved) movedFrom.add(fileName(item.source.path));
      if (given.without.length > 0) {
        for (const agent of given.without) fromHarbor.add(agent);
        harbor.push({
          type: 'harbor-rule',
          text,
          repoId: item.repoId,
        });
      }
    }
    const plan = planWrites(snapshot, files, ops);
    // The files the rules are added to: not the ones a copy only moves out of.
    const targets = new Set(
      ops.flatMap((op) =>
        op.kind === 'create' && op.to.kind === 'file' ? [op.to.path] : []
      )
    );
    return {
      changes: [...plan.changes, ...harbor],
      files: [
        ...new Set(
          plan.changes.flatMap((c) =>
            (c.type === 'file-edit' || c.type === 'file-create') &&
            targets.has(c.path)
              ? [fileName(c.path)]
              : []
          )
        ),
      ],
      fromHarbor: AGENT_IDS.filter((a) => fromHarbor.has(a)),
      movedFrom: [...movedFrom],
    };
  } catch (error) {
    // A file Harbor cannot write: the caller falls back to Harbor rules.
    if (error instanceof AppError) return null;
    throw error;
  }
}
