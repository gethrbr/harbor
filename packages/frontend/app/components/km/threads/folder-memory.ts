/**
 * What an agent will know in a folder before a new chat starts: the rules
 * and memory notes Harbor has seen it load there, counted from the lists the
 * app already holds (the knowledge summary and the items), so it costs no
 * new request. Harbor names a project by its folder's name, so the folder's
 * last part is the project.
 */
import { useMemo } from "react";

import { useKnowledgeItems, useSummary } from "@/components/km/api";
import type {
  AgentId,
  KnowledgeItem,
  SourceKind,
} from "@/lib/api/knowledge-contract";

import type { ThreadLearning } from "./model";

/** Notes an agent wrote for itself, as against rules a person wrote. */
const NOTE_KINDS: ReadonlySet<SourceKind> = new Set([
  "claude-memory",
  "codex-memory",
]);

export interface FolderMemory {
  /** The project's name, as Harbor shows it. */
  project: string;
  /** The project's id in the knowledge summary. */
  repoId: string;
  rules: number;
  notes: number;
  /** A few of the rules, one line each: Harbor's own first. */
  sample: string[];
  /** Every rule's first line, in the same order as `sample` (blank ones left out). */
  lines: string[];
  /**
   * Which rule each of `lines` is, at the same index: its knowledge item, and
   * the Harbor rule's id (null for a rule in a file). For the rows' menus.
   */
  refs?: FolderRuleRef[];
}

/** One of a folder's rules, as a row's menu needs it. */
export interface FolderRuleRef {
  itemId: string;
  /** The Harbor rule's id; null for a rule in a file. */
  conventionId: string | null;
}

/** A Harbor rule that reaches a project, as the Threads panel lists it. */
export interface HarborLearning {
  /** The knowledge item's id, the one `?item=` opens. */
  id: string;
  text: string;
  /** When Harbor wrote it down, ISO; null when unknown. */
  at: string | null;
  /** The Harbor rule's id, for the row's menu; absent or null when unknown. */
  ruleId?: string | null;
}

/** A rule's first line of words, without its list mark or heading hashes. */
export function firstLine(text: string): string {
  const line =
    text
      .split("\n")
      .map((part) => part.trim())
      .find((part) => part !== "") ?? "";
  return line.replace(/^(?:[-*+]\s+|#+\s+|\d+\.\s+)/, "").replace(/\*\*/g, "");
}

/**
 * Counts what `agent` loads in the project named `project` (its own rules
 * and notes, and the ones for every project), with three of the rules.
 */
export function countFolderMemory(
  items: readonly KnowledgeItem[],
  repoId: string,
  project: string,
  agent: AgentId,
): FolderMemory {
  const here = items.filter(
    (item) =>
      (item.repoId === repoId || item.repoId === null) &&
      item.source.kind !== "skill" &&
      (item.loadedBy.includes(agent) || item.source.kind === "harbor"),
  );
  const rules = here.filter((item) => !NOTE_KINDS.has(item.source.kind));
  const rank = (item: KnowledgeItem): number =>
    (item.source.kind === "harbor" ? 0 : 2) + (item.repoId === null ? 1 : 0);
  const ranked = [...rules]
    .sort((a, b) => rank(a) - rank(b))
    .map((item) => ({ item, line: firstLine(item.text) }))
    .filter(({ line }) => line !== "");
  const lines = ranked.map(({ line }) => line);
  const refs = ranked.map(({ item }) => ({
    itemId: item.id,
    conventionId: harborRuleId(item),
  }));
  const sample = lines.filter((line) => line.length > 12).slice(0, 3);
  return {
    project,
    repoId,
    rules: rules.length,
    notes: here.length - rules.length,
    sample,
    lines,
    refs,
  };
}

const HARBOR_PATH = "harbor:";

/** The rule id in a Harbor item's path (`harbor:<rule id>`), else null. */
function harborRuleId(item: KnowledgeItem): string | null {
  return item.source.kind === "harbor" &&
    item.source.path.startsWith(HARBOR_PATH)
    ? item.source.path.slice(HARBOR_PATH.length)
    : null;
}

/** The parts of a learning `otherChatLearnings` compares. */
type LearnedHere = Pick<ThreadLearning, "text" | "rule">;

/**
 * The newest Harbor rules that reach project `repoId` and did not come from
 * this chat, newest first. A rule is this chat's when one of `learnedHere`
 * landed as it, or has its words. The items carry no agent or session, so
 * which other chat a rule came from is not known; only when it was written.
 */
export function otherChatLearnings(
  items: readonly KnowledgeItem[],
  repoId: string,
  learnedHere: readonly LearnedHere[],
  limit = 3,
): HarborLearning[] {
  const ruleIds = new Set(
    learnedHere.flatMap((learning) =>
      learning.rule ? [learning.rule.id] : [],
    ),
  );
  const texts = new Set(learnedHere.map((learning) => learning.text.trim()));
  const time = (item: KnowledgeItem): number =>
    item.writtenAt === null ? 0 : Date.parse(item.writtenAt) || 0;
  return items
    .filter((item) => {
      if (item.source.kind !== "harbor") return false;
      if (item.repoId !== repoId && item.repoId !== null) return false;
      const ruleId = harborRuleId(item);
      if (ruleId !== null && ruleIds.has(ruleId)) return false;
      return !texts.has(item.text.trim());
    })
    .sort((a, b) => time(b) - time(a))
    .slice(0, limit)
    .map((item) => ({
      id: item.id,
      text: item.text,
      at: item.writtenAt,
      ruleId: harborRuleId(item),
    }));
}

/**
 * What `agent` will know in `folder`, with the newest Harbor rules there that
 * did not come from this chat (none while `learnedHere` is unknown, since
 * then this chat's own could not be told apart).
 */
export function useThreadMemory(
  folder: string | null,
  agent: AgentId | null,
  learnedHere: readonly ThreadLearning[] | null,
): { memory: FolderMemory | null; elsewhere: HarborLearning[] } {
  const memory = useFolderMemory(folder, agent);
  const items = useKnowledgeItems();
  const elsewhere = useMemo(
    () =>
      memory && items.data && learnedHere
        ? otherChatLearnings(items.data, memory.repoId, learnedHere)
        : [],
    [memory, items.data, learnedHere],
  );
  return { memory, elsewhere };
}

/** What `agent` will know in `folder`; null while unknown or not a project. */
export function useFolderMemory(
  folder: string | null,
  agent: AgentId | null,
): FolderMemory | null {
  const summary = useSummary();
  const items = useKnowledgeItems();
  return useMemo(() => {
    if (!folder || !agent || !items.data || !summary.data) return null;
    const name = folder.split("/").filter(Boolean).pop();
    const repo = summary.data.repos.find((r) => r.name === name);
    if (!repo) return null;
    return countFolderMemory(items.data, repo.id, repo.name, agent);
  }, [folder, agent, items.data, summary.data]);
}
