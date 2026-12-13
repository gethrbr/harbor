/**
 * Search Harbor's memory from a chat: `/recall <words>` in the box and the
 * search field on top of the Memory panel. The words go to Harbor's recall the
 * way an agent's prompt does (`POST .../context/recall-preview`, the hook's own
 * selection, recorded nowhere), with the chat's folder and agent. The how-tos
 * that reach the folder are matched by their title and when-line, as an
 * agent's how-to list is.
 *
 * Rules every session gets whatever is asked (always on) come back with every
 * answer, so a search keeps one only when it shares a word with what was
 * typed. When the recall does not answer, or the words are too thin for it to
 * rank on, the folder's Harbor rules are matched by shared words instead.
 * Scores are never shown.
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
import { howToPath, rulePath } from "@/lib/constants/routes";

import { firstLine, useFolderMemory } from "./folder-memory";
import { learningPath } from "./memory-preview";
import { agentIdOf } from "./model";
import { matchRules } from "./use-memory-preview";
import type { HowToHere } from "./work-here";

/** How long typing must pause before the search is asked. */
export const SEARCH_WAIT_MS = 300;
/** The most lines one search shows. */
export const SEARCH_MAX = 8;

/** One thing Harbor's memory holds that matched. */
export interface MemoryHit {
  key: string;
  kind: "rule" | "howto";
  /** The Harbor rule's id (for its menu); null for a how-to. */
  conventionId: string | null;
  /** The rule's first line, or the how-to's title. */
  text: string;
  /** Where it applies, or when to use the how-to, in a few words. */
  where: string;
  /** Where Open goes. */
  href: string;
  /** What "Add to message" puts in the box. */
  reference: string;
}

/** A short line naming the hit, for the message: the agent can look it up. */
export function hitReference(kind: MemoryHit["kind"], text: string): string {
  const words = text.replace(/\s+/g, " ").trim();
  return kind === "howto"
    ? `Harbor how-to: "${words}"`
    : `Harbor rule: "${words}"`;
}

/** "tests" and "test" count as one word, as the preview counts them. */
function stem(word: string): string {
  return word.length > 4 ? word.replace(/(?:ing|ed|es|e|s)$/, "") : word;
}

function stems(text: string): Set<string> {
  return new Set([...meaningfulWords(text)].map(stem));
}

function sharesWord(text: string, typed: ReadonlySet<string>): boolean {
  for (const word of stems(text)) if (typed.has(word)) return true;
  return false;
}

/** The how-tos whose title or when-line shares a word with the search. */
export function howToHits(
  howTos: readonly HowToHere[],
  words: string,
): MemoryHit[] {
  const typed = stems(words);
  if (typed.size === 0) return [];
  return howTos
    .filter((howTo) => sharesWord(`${howTo.title} ${howTo.whenToUse}`, typed))
    .map((howTo) => ({
      key: `howto:${howTo.id}`,
      kind: "howto" as const,
      conventionId: null,
      text: howTo.title,
      where: howTo.whenToUse || "How-to",
      href: howToPath(howTo.id),
      reference: hitReference("howto", howTo.title),
    }));
}

function where(project: string | null): string {
  return project ? `Rule for ${project}` : "Rule for every project";
}

/** The rules the recall picked, as hits; standing rules only when they share a word. */
export function recallHits(
  answer: RecallPreview,
  items: readonly KnowledgeItem[],
  project: string,
  words: string,
): MemoryHit[] {
  const typed = stems(words);
  const itemOf = new Map(
    items
      .filter((item) => item.source.kind === "harbor")
      .map((item) => [item.source.path, item.id]),
  );
  return answer.rules
    .filter((rule) => !rule.alwaysOn || sharesWord(rule.text, typed))
    .map((rule) => {
      const text = firstLine(rule.text) || rule.title;
      const itemId = itemOf.get(`harbor:${rule.id}`);
      return {
        key: `rule:${rule.id}`,
        kind: "rule" as const,
        conventionId: rule.id,
        text,
        where: where(rule.scope === "project" ? project : null),
        href: itemId ? learningPath(itemId) : rulePath(rule.id),
        reference: hitReference("rule", text),
      };
    });
}

/** The folder's Harbor rules matched by shared words: when the recall cannot answer. */
export function wordHits(
  items: readonly KnowledgeItem[],
  repoId: string,
  project: string,
  words: string,
): MemoryHit[] {
  const pathOf = new Map(items.map((item) => [item.id, item.source.path]));
  return matchRules(words, items, repoId, project).rules.map((rule) => {
    const path = pathOf.get(rule.id) ?? "";
    const conventionId = path.startsWith("harbor:")
      ? path.slice("harbor:".length)
      : null;
    return {
      key: `rule:${rule.id}`,
      kind: "rule" as const,
      conventionId,
      text: rule.text,
      where: where(rule.project),
      href: learningPath(rule.id),
      reference: hitReference("rule", rule.text),
    };
  });
}

/** `first`, then the hits of `then` that name a rule `first` does not. */
export function mergeHits(
  first: readonly MemoryHit[],
  then: readonly MemoryHit[],
): MemoryHit[] {
  // A rule can come back under two ids (its row and its convention), so its
  // words count as a name too.
  const names = (hit: MemoryHit): string[] => [
    hit.key,
    hit.conventionId ?? hit.key,
    hit.text.trim().toLowerCase(),
  ];
  const seen = new Set<string>();
  const out: MemoryHit[] = [];
  for (const hit of [...first, ...then]) {
    if (names(hit).some((name) => seen.has(name))) continue;
    for (const name of names(hit)) seen.add(name);
    out.push(hit);
  }
  return out;
}

/** `value` once it has stayed the same for `ms`. */
function useSettled(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (value === settled) return;
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, settled, ms]);
  return settled;
}

export type MemorySearch =
  | { state: "idle" }
  | { state: "loading" }
  /** The folder is not a Harbor project, or the agent is not one Harbor knows. */
  | { state: "none"; why: string }
  | { state: "ready"; hits: MemoryHit[] };

/**
 * What Harbor's memory holds for `words` in this chat's folder, rules first,
 * then how-tos. Idle with no words.
 */
export function useMemorySearch(
  words: string,
  cwd: string | null,
  vendor: string | null,
  howTos: readonly HowToHere[],
): MemorySearch {
  const settled = useSettled(words.trim(), SEARCH_WAIT_MS);
  const agent = vendor ? agentIdOf(vendor) : null;
  const memory = useFolderMemory(cwd, agent);
  const items = useKnowledgeItems();
  const repoId = memory?.repoId ?? null;
  const ask = useMemo<RecallPreviewAsk | null>(
    () =>
      settled !== "" && agent && repoId
        ? { taskContext: settled, agent, repoId }
        : null,
    [settled, agent, repoId],
  );
  const recall = useRecallPreview(ask);
  return useMemo((): MemorySearch => {
    if (settled === "") return { state: "idle" };
    const howToLines = howToHits(howTos, settled);
    if (!memory || !agent) {
      return howToLines.length > 0
        ? { state: "ready", hits: howToLines.slice(0, SEARCH_MAX) }
        : {
            state: "none",
            why: "Harbor has no memory for this folder yet.",
          };
    }
    const fallback = recall.isError || recall.data?.lowSignal === true;
    if (!fallback && (!recall.data || recall.isPlaceholderData)) {
      return { state: "loading" };
    }
    // Typed words are asked on purpose: the rules that hold them come first,
    // then what the recall picked by meaning.
    const byWord = wordHits(
      items.data ?? [],
      memory.repoId,
      memory.project,
      settled,
    );
    const rules =
      fallback || !recall.data
        ? byWord
        : mergeHits(
            byWord,
            recallHits(recall.data, items.data ?? [], memory.project, settled),
          );
    return {
      state: "ready",
      hits: [...rules, ...howToLines].slice(0, SEARCH_MAX),
    };
  }, [
    settled,
    howTos,
    memory,
    agent,
    items.data,
    recall.isError,
    recall.data,
    recall.isPlaceholderData,
  ]);
}

/**
 * The search with nothing drawn, for the box's `/recall`: mounted only while
 * that menu is open, so the box asks nothing of Harbor otherwise.
 */
export function MemorySearchProbe({
  words,
  cwd,
  vendor,
  howTos,
  onChange,
}: {
  words: string;
  cwd: string | null;
  vendor: string | null;
  howTos: readonly HowToHere[];
  onChange: (search: MemorySearch) => void;
}): null {
  const search = useMemorySearch(words, cwd, vendor, howTos);
  useEffect(() => onChange(search), [search, onChange]);
  return null;
}
