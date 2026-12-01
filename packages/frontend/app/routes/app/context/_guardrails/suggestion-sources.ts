/**
 * Where a suggested guardrail came from, said in plain words.
 *
 * Every line names the workspace's own work, because that is the whole case
 * for the suggestion: a rule somebody wrote, a deny list somebody committed, a
 * script somebody added. The catalog line is last and says only which tool the
 * repo uses, since a ready-made guardrail is the weakest reason there is.
 */
import type {
  GuardrailSuggestion,
  StoredSuggestionSource,
  SuggestionSource,
} from "@/lib/api/guardrails";
import { OWN_RULE, UNNAMED_PERSON_START } from "@/lib/edition-copy";
import { displayName } from "@/lib/utils/display-name";
import {
  isOutsideReposOrigin,
  OUTSIDE_REPOS_LABEL,
} from "@/lib/utils/outside-repos";

/** How a tool from the repo scan reads in a sentence. Mirrors `CATALOG_TOOLS` on the server. */
const TOOL_LABELS: Record<string, string> = {
  prisma: "Prisma",
  "prisma-migrations": "Prisma migrations",
  compose: "Docker Compose",
  docker: "Docker",
  kubernetes: "Kubernetes",
  terraform: "Terraform",
  aws: "AWS",
  postgres: "Postgres",
  "npm-package": "a published npm package",
  "git-hooks": "git hooks",
  github: "GitHub",
  "github-workflows": "GitHub Actions",
  dotenv: ".env files",
};

/** One tool as a short tag: "Docker", "npm package". */
export function toolLabel(tool: string): string {
  return (TOOL_LABELS[tool] ?? tool).replace(/^a (published )?/, "");
}

/**
 * `https://github.com/acme/api` → `acme/api`, and the reserved key for work
 * outside a repo → its label. Anything else comes back as it was.
 */
export function repoName(originUrl: string): string {
  if (isOutsideReposOrigin(originUrl)) return OUTSIDE_REPOS_LABEL;
  try {
    const path = new URL(originUrl).pathname.replace(/^\/+|\/+$/g, "");
    return path === "" ? originUrl : path;
  } catch {
    return originUrl;
  }
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

function orList(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

/** One sentence for one source. A stored rule source carries no text, so it says less. */
export function sourceLine(
  source: SuggestionSource | StoredSuggestionSource,
): string {
  switch (source.kind) {
    case "rule":
      // A rule a person stated to their agent: their own words are the
      // strongest case there is, so they replace the rule's.
      if ("statedBy" in source && source.statedBy) {
        const who = source.saidBy
          ? displayName(source.saidBy)
          : UNNAMED_PERSON_START;
        return `${who} said: “${clip(source.statedBy, 110)}”`;
      }
      return "body" in source
        ? `${OWN_RULE}: “${clip(source.body, 110)}”`
        : `${OWN_RULE}.`;
    case "deny":
      return `${repoName(source.originUrl)}'s committed Claude settings deny it.`;
    case "script": {
      const where =
        source.file === "package.json"
          ? repoName(source.originUrl)
          : `${repoName(source.originUrl)} (${source.file})`;
      return `The \`${source.name}\` script in ${where} runs it.`;
    }
    case "catalog": {
      if (source.tools.length === 0) return "Ready-made for any git repo.";
      const tools = orList(source.tools.map((t) => TOOL_LABELS[t] ?? t));
      return `Ready-made for repos that use ${tools}.`;
    }
  }
}

/**
 * The tools a ready-made suggestion is for, as words. Empty when it fits any
 * git repo, which is the default and needs no tag.
 */
export function catalogToolLabels(suggestion: GuardrailSuggestion): string[] {
  const catalog = suggestion.sources.find((s) => s.kind === "catalog");
  if (catalog?.kind !== "catalog") return [];
  // A tag, not a sentence: "a published npm package" reads as one mid-line.
  return catalog.tools.map(toolLabel);
}

/** The lines a card shows: the workspace's own work, and the catalog only when there is nothing else. */
export function whyLines(
  sources: readonly (SuggestionSource | StoredSuggestionSource)[],
): string[] {
  const own = sources.filter((s) => s.kind !== "catalog");
  return (own.length > 0 ? own : sources).map(sourceLine);
}
