/**
 * What is wrong with one rule, in the few words a list row has room for
 * ("Ignored 61 times", "Only Claude gets it", "Written twice"), and what it
 * costs ("7 words"). The counts are To fix's own: a rule's `brokenCount`
 * (`timesBroken`), and the open `share` and `double` findings that cite one of
 * its places, so a row and its To fix card always agree.
 */
import type {
  AgentId,
  Finding,
  KnowledgeItemView,
} from "@/lib/api/knowledge-contract";

import { AGENTS } from "./model";

/** One problem badge: its words, and the kind of finding it comes from. */
export interface RuleProblem {
  kind: "broken" | "share" | "double";
  label: string;
}

const cites = (
  evidence: Finding["evidence"][number],
  place: KnowledgeItemView,
): boolean =>
  evidence.path !== null &&
  evidence.path === place.source.path &&
  evidence.line === place.source.line;

/** The open findings of `kind` that cite one of these places. */
function citing(
  kind: Finding["kind"],
  places: readonly KnowledgeItemView[],
  findings: readonly Finding[],
): Finding[] {
  return findings.filter(
    (f) =>
      f.kind === kind &&
      f.status === "open" &&
      f.evidence.some((e) => places.some((p) => cites(e, p))),
  );
}

const timesWord = (n: number): string =>
  n === 1 ? "once" : n === 2 ? "twice" : `${n.toLocaleString()} times`;

/**
 * The row's one badge, the most harmful first: agents ignore it, only some
 * agents get it, or it is written more than once. Null when nothing is wrong.
 */
export function ruleProblem(
  rule: KnowledgeItemView,
  places: readonly KnowledgeItemView[],
  findings: readonly Finding[],
  agents: readonly AgentId[],
): RuleProblem | null {
  if (rule.brokenCount > 0) {
    return { kind: "broken", label: `Ignored ${timesWord(rule.brokenCount)}` };
  }
  if (citing("share", places, findings).length > 0) {
    const readers = agents.filter((id) =>
      places.some((p) => p.loadedBy.includes(id)),
    );
    const names = readers.map((id) => AGENTS[id].name.split(" ")[0]);
    if (names.length > 0) {
      const who =
        names.length === 1
          ? names[0]
          : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
      return {
        kind: "share",
        label: `Only ${who} ${names.length === 1 ? "gets" : "get"} it`,
      };
    }
  }
  const double = citing("double", places, findings)[0];
  if (double) {
    const copies = Math.max(double.evidence.length, 2);
    return { kind: "double", label: `Written ${timesWord(copies)}` };
  }
  return null;
}

/** How many words a rule is: what every message it rides along with carries. */
export function wordCount(text: string): number {
  const words = text.trim().split(/\s+/);
  return words[0] === "" ? 0 : words.length;
}

/** "7 words". */
export function costWords(text: string): string {
  const n = wordCount(text);
  return `${n.toLocaleString()} ${n === 1 ? "word" : "words"}`;
}
