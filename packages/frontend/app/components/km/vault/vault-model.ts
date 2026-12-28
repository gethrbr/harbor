/**
 * Data model for the Obsidian-style Memory Vault (`/knowledge`).
 *
 * Turns Harbor's flat `KnowledgeItemView[]` into a collapsible folder-and-file
 * tree: `Global` first, then one folder per project, each holding `Learnings`
 * (Harbor cross-agent rules), real rules files (`CLAUDE.md`, `AGENTS.md`, etc.),
 * agent memory notes, and skills.
 */
import type {
  AgentId,
  Finding,
  KnowledgeItemView,
} from "@/lib/api/knowledge-contract";

import { kindOf } from "../manager";
import { flagsByItem, type ItemFlag } from "../model";

export type VaultDocKind = "learnings" | "rules" | "notes" | "skills";

export interface VaultDoc {
  readonly id: string;
  readonly folderId: string;
  readonly folderLabel: string;
  readonly repoId: string | null;
  readonly kind: VaultDocKind;
  readonly title: string;
  /** Real file path on disk for file-backed docs; null for Harbor learnings or virtual groups. */
  readonly path: string | null;
  readonly items: readonly KnowledgeItemView[];
  readonly agents: readonly AgentId[];
  readonly problemCount: number;
}

export interface VaultFolder {
  readonly id: string;
  readonly label: string;
  readonly repoId: string | null;
  readonly docs: readonly VaultDoc[];
  readonly totalItems: number;
}

const KIND_ORDER: Record<VaultDocKind, number> = {
  learnings: 0,
  rules: 1,
  notes: 2,
  skills: 3,
};

/** Short display filename from a disk path (e.g. `/Users/me/sway/CLAUDE.md` -> `CLAUDE.md`). */
export function fileTitleOf(path: string, repoPath?: string | null): string {
  const clean = path.replace(/\\/g, "/");
  if (repoPath) {
    const base = repoPath.replace(/\\/g, "/").replace(/\/+$/, "");
    if (clean.startsWith(`${base}/`)) {
      return clean.slice(base.length + 1);
    }
  }
  const parts = clean.split("/").filter(Boolean);
  // Keep `.cursor/rules/foo.mdc` or `.claude/CLAUDE.md` readable instead of just `foo.mdc`.
  const dotIndex = parts.findIndex(
    (part) =>
      part === ".cursor" ||
      part === ".claude" ||
      part === ".github" ||
      part === ".agents" ||
      part === ".agent",
  );
  if (dotIndex >= 0 && parts.length - dotIndex <= 3) {
    return parts.slice(dotIndex).join("/");
  }
  return parts[parts.length - 1] ?? path;
}

function docKindOf(item: KnowledgeItemView): VaultDocKind {
  const k = kindOf(item.source.kind);
  if (k === "harbor") return "learnings";
  if (k === "notes") return "notes";
  if (k === "skills") return "skills";
  return "rules";
}

function uniqueAgents(items: readonly KnowledgeItemView[]): AgentId[] {
  const seen = new Set<AgentId>();
  for (const item of items) {
    for (const agent of item.loadedBy) seen.add(agent);
  }
  return [...seen];
}

function itemMatches(item: KnowledgeItemView, q: string): boolean {
  if (q === "") return true;
  const hay =
    `${item.text} ${item.said ?? ""} ${item.source.path} ${item.topic}`.toLowerCase();
  return hay.includes(q);
}

/**
 * Group items into an Obsidian-style Vault tree (`Global` + one folder per project).
 * When `query` is non-empty, only documents with matching title/path or matching items stay,
 * and each document's `items` narrows to its matching items (unless the doc title itself matched).
 */
export function buildVaultTree({
  items,
  findings,
  repoNames,
  repoPaths,
  solo = false,
  pickedRepo = null,
  query = "",
}: {
  items: readonly KnowledgeItemView[];
  findings: readonly Finding[];
  repoNames: ReadonlyMap<string, string>;
  repoPaths?: ReadonlyMap<string, string>;
  solo?: boolean;
  pickedRepo?: string | null;
  query?: string;
}): {
  folders: VaultFolder[];
  docsById: Map<string, VaultDoc>;
  flags: Map<string, ItemFlag>;
} {
  const flags = flagsByItem(items, findings, solo);
  const q = query.trim().toLowerCase();

  const scoped = pickedRepo
    ? items.filter((item) => item.repoId === null || item.repoId === pickedRepo)
    : items;

  const byFolder = new Map<
    string,
    {
      id: string;
      label: string;
      repoId: string | null;
      byDoc: Map<
        string,
        {
          id: string;
          kind: VaultDocKind;
          title: string;
          path: string | null;
          items: KnowledgeItemView[];
        }
      >;
    }
  >();

  const ensureFolder = (repoId: string | null) => {
    const id = repoId ?? "global";
    let folder = byFolder.get(id);
    if (!folder) {
      folder = {
        id,
        label: repoId === null ? "Global" : (repoNames.get(repoId) ?? repoId),
        repoId,
        byDoc: new Map(),
      };
      byFolder.set(id, folder);
    }
    return folder;
  };

  for (const item of scoped) {
    const folder = ensureFolder(item.repoId);
    const kind = docKindOf(item);
    let docId: string;
    let title: string;
    let path: string | null;

    if (kind === "learnings") {
      docId = `${folder.id}:learnings`;
      title = "Learnings";
      path = null;
    } else if (kind === "skills") {
      docId = `${folder.id}:skills`;
      title = "Skills";
      path = null;
    } else {
      path = item.source.path;
      docId = `${folder.id}:file:${path}`;
      title = fileTitleOf(
        path,
        item.repoId ? repoPaths?.get(item.repoId) : null,
      );
    }

    let doc = folder.byDoc.get(docId);
    if (!doc) {
      doc = { id: docId, kind, title, path, items: [] };
      folder.byDoc.set(docId, doc);
    }
    doc.items.push(item);
  }

  const docsById = new Map<string, VaultDoc>();
  const folders: VaultFolder[] = [];

  const orderedFolders = [...byFolder.values()].sort((a, b) => {
    if (pickedRepo) {
      if (a.repoId === pickedRepo) return -1;
      if (b.repoId === pickedRepo) return 1;
    }
    if (a.repoId === null) return -1;
    if (b.repoId === null) return 1;
    return a.label.localeCompare(b.label);
  });

  for (const rawFolder of orderedFolders) {
    const docs: VaultDoc[] = [];
    for (const rawDoc of rawFolder.byDoc.values()) {
      const sortedItems = [...rawDoc.items].sort(
        (a, b) =>
          (a.source.line ?? Number.MAX_SAFE_INTEGER) -
            (b.source.line ?? Number.MAX_SAFE_INTEGER) ||
          a.id.localeCompare(b.id),
      );
      const titleHit =
        q !== "" &&
        (rawDoc.title.toLowerCase().includes(q) ||
          rawFolder.label.toLowerCase().includes(q) ||
          (rawDoc.path?.toLowerCase().includes(q) ?? false));
      const matchedItems =
        q === "" || titleHit
          ? sortedItems
          : sortedItems.filter((item) => itemMatches(item, q));
      if (q !== "" && matchedItems.length === 0) continue;

      const problemCount = matchedItems.reduce(
        (sum, item) => sum + (flags.has(item.id) ? 1 : 0),
        0,
      );
      const doc: VaultDoc = {
        id: rawDoc.id,
        folderId: rawFolder.id,
        folderLabel: rawFolder.label,
        repoId: rawFolder.repoId,
        kind: rawDoc.kind,
        title: rawDoc.title,
        path: rawDoc.path,
        items: matchedItems,
        agents: uniqueAgents(matchedItems),
        problemCount,
      };
      docs.push(doc);
      docsById.set(doc.id, doc);
    }

    if (docs.length === 0) continue;
    docs.sort(
      (a, b) =>
        KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
        a.title.localeCompare(b.title),
    );
    folders.push({
      id: rawFolder.id,
      label: rawFolder.label,
      repoId: rawFolder.repoId,
      docs,
      totalItems: docs.reduce((sum, d) => sum + d.items.length, 0),
    });
  }

  return { folders, docsById, flags };
}
