/**
 * What Harbor will give the agent for the message being typed: the rules the
 * prompt hook would send for these words, asked of Harbor's own recall once
 * typing pauses.
 *
 * The hook itself (`POST /context/session-bundle`) takes only the agent's
 * sign-in and records every answer as served, the record the memory meter and
 * reinforcement count, so the page asks `POST .../context/recall-preview`
 * instead: the same selection, recorded nowhere (`lib/api/recall-preview.ts`).
 * Its answer says "will". The preview skips the paid reader the hook can run,
 * so on a workspace that runs it the order can differ.
 *
 * When the route does not answer (an older Harbor, or an error), the words are
 * matched against the folder's Harbor rules the page already holds, by the
 * words they share, and the line says "may".
 *
 * Work waits until typing has paused for `PREVIEW_WAIT_MS`; each keystroke
 * before that drops the pending one, and a new pause cancels the request
 * still on its way, so one is in flight at most.
 */
import { useEffect, useMemo, useState } from "react";

import { useKnowledgeItems } from "@/components/km/api";
import { meaningfulWords } from "@/components/km/knowledge-links";
import type { KnowledgeItem } from "@/lib/api/knowledge-contract";
import {
  type RecallPreview,
  type RecallPreviewAsk,
  useRecallPreview,
} from "@/lib/api/recall-preview";

import { firstLine, useFolderMemory } from "./folder-memory";
import { agentIdOf } from "./model";

/** How long typing must pause before the guess is made again. */
export const PREVIEW_WAIT_MS = 400;
/** Fewer typed words than this say too little to match on. */
export const PREVIEW_MIN_WORDS = 4;
/** The most rules the list names. */
export const PREVIEW_MAX_RULES = 6;

/** One Harbor rule the agent may be reminded of. */
export interface PreviewRule {
  /** A key for the rule in the list. */
  id: string;
  /** The knowledge item `?item=` opens; null when the page holds none for it. */
  itemId: string | null;
  /** The rule's first line of words. */
  text: string;
  /** Null when the rule is for every project. */
  project: string | null;
}

export interface MemoryPreview {
  /**
   * "will": Harbor's recall picked these for the words. "may": the recall did
   * not answer, so they were matched here by shared words.
   */
  certainty: "may" | "will";
  rules: PreviewRule[];
  /** How many rules matched, `rules` and the ones past the cap. */
  total: number;
}

/** Typed words, counted the plain way: runs of non-space. */
export function wordCount(text: string): number {
  const words = text.trim().split(/\s+/);
  return words[0] === "" ? 0 : words.length;
}

/** "tests" and "test", "package" and "packages" count as one word. */
function stem(word: string): string {
  return word.length > 4 ? word.replace(/(?:ing|ed|es|e|s)$/, "") : word;
}

function stems(text: string): Set<string> {
  return new Set([...meaningfulWords(text)].map(stem));
}

/**
 * The folder's Harbor rules that share a meaningful word with `text`, most
 * shared words first, the project's own before every project's. Only Harbor's
 * own rules: the files (CLAUDE.md, AGENTS.md) the agent reads by itself, and
 * Harbor does not send them.
 */
export function matchRules(
  text: string,
  items: readonly KnowledgeItem[],
  repoId: string,
  project: string,
): { rules: PreviewRule[]; total: number } {
  const typed = stems(text);
  if (typed.size === 0) return { rules: [], total: 0 };
  const scored = items
    .filter(
      (item) =>
        item.source.kind === "harbor" &&
        (item.repoId === repoId || item.repoId === null),
    )
    .map((item) => {
      let shared = 0;
      for (const word of stems(item.text)) if (typed.has(word)) shared += 1;
      return { item, shared };
    })
    .filter(({ shared }) => shared > 0)
    .sort(
      (a, b) =>
        b.shared - a.shared ||
        Number(a.item.repoId === null) - Number(b.item.repoId === null),
    );
  const rules = scored.slice(0, PREVIEW_MAX_RULES).map(({ item }) => ({
    id: item.id,
    itemId: item.id,
    text: firstLine(item.text) || item.text.trim(),
    project: item.repoId === null ? null : project,
  }));
  return { rules, total: scored.length };
}

/**
 * `value`, once it has stayed the same for `ms`. Starts empty, so words already
 * there (a kept draft) wait their turn like typed ones.
 */
function useSettled(value: string, ms: number): string {
  const [settled, setSettled] = useState("");
  useEffect(() => {
    if (value === settled) return;
    const timer = setTimeout(() => setSettled(value), ms);
    // A newer keystroke drops the pending one.
    return () => clearTimeout(timer);
  }, [value, settled, ms]);
  return settled;
}

/**
 * The rules Harbor's recall picked, as the list shows them: each linked to its
 * item on Learnings when the page holds one (`harbor:<rule id>`).
 */
export function recalledRules(
  answer: RecallPreview,
  items: readonly KnowledgeItem[],
  project: string,
): { rules: PreviewRule[]; total: number } {
  const itemOf = new Map(
    items
      .filter((item) => item.source.kind === "harbor")
      .map((item) => [item.source.path, item.id]),
  );
  const rules = answer.rules.slice(0, PREVIEW_MAX_RULES).map((rule) => ({
    id: rule.id,
    itemId: itemOf.get(`harbor:${rule.id}`) ?? null,
    text: firstLine(rule.text) || rule.title,
    project: rule.scope === "project" ? project : null,
  }));
  return { rules, total: Math.max(answer.total, rules.length) };
}

/**
 * What Harbor will (or, on the fallback, may) remind the agent of for
 * `text`, or null: while the words are too few, a Harbor command (`/rule`),
 * the folder is not a Harbor project, the agent is not one Harbor knows, the
 * first answer is on its way, or nothing is picked.
 */
export function useMemoryPreview(
  text: string,
  cwd: string | null,
  vendor: string | null,
): MemoryPreview | null {
  const settled = useSettled(text, PREVIEW_WAIT_MS);
  const agent = vendor ? agentIdOf(vendor) : null;
  const memory = useFolderMemory(cwd, agent);
  const items = useKnowledgeItems();
  const words = settled.trim();
  const asks =
    !words.startsWith("/") && wordCount(words) >= PREVIEW_MIN_WORDS && !!memory;
  const repoId = memory?.repoId ?? null;
  // The folder goes as its repo in the knowledge summary; the server reads the
  // git remote the scan recorded for it, which finds the Space as the hook's does.
  const ask = useMemo<RecallPreviewAsk | null>(
    () =>
      asks && agent && repoId ? { taskContext: words, agent, repoId } : null,
    [asks, words, agent, repoId],
  );
  const recall = useRecallPreview(ask);
  return useMemo(() => {
    // While typing goes on, the answer for the last pause stays up, so the
    // line does not blink on every key.
    if (!ask || !memory) return null;
    if (recall.isError) {
      if (!items.data) return null;
      const { rules, total } = matchRules(
        words,
        items.data,
        memory.repoId,
        memory.project,
      );
      return rules.length > 0 ? { certainty: "may", rules, total } : null;
    }
    if (!recall.data) return null;
    const { rules, total } = recalledRules(
      recall.data,
      items.data ?? [],
      memory.project,
    );
    return rules.length > 0 ? { certainty: "will", rules, total } : null;
  }, [ask, memory, words, items.data, recall.isError, recall.data]);
}
