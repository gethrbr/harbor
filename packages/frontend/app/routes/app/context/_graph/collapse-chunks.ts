/**
 * One node per document, not one per chunk.
 *
 * Long docs are split at ingestion: `doc` atoms share a `docId`,
 * `memory-chunk` atoms share a `filePath`. Rendering them raw spams the
 * canvas with dots for what the user thinks of as one file.
 *
 * Edges are rewritten, not dropped. Sibling links become self-loops after the
 * merge and are removed; foreign links to any chunk are retargeted to the
 * merged id and deduped by `(target, type)`.
 */
import type { KgAtom, KgEdge } from "@/lib/api/kg";

function groupKey(atom: KgAtom): string | null {
  if (atom.type === "doc" && atom.docId) return `doc:${atom.docId}`;
  if (atom.type === "memory-chunk" && atom.filePath)
    return `mchunk:${atom.filePath}`;
  return null;
}

function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

export function collapseChunks(atoms: KgAtom[]): KgAtom[] {
  const groups = new Map<string, KgAtom[]>();
  const singles: KgAtom[] = [];

  for (const atom of atoms) {
    const key = groupKey(atom);
    if (!key) {
      singles.push(atom);
      continue;
    }
    const arr = groups.get(key);
    if (arr) arr.push(atom);
    else groups.set(key, [atom]);
  }

  // Build remap: every chunk id → its merged group id, so foreign atoms can
  // retarget their edges in a single pass.
  const remap = new Map<string, string>();
  for (const [key, chunks] of groups.entries()) {
    const groupId = `g:${key}`;
    for (const c of chunks) remap.set(c.id, groupId);
  }

  const rewriteEdges = (edges: KgEdge[], selfId: string): KgEdge[] => {
    const seen = new Set<string>();
    const out: KgEdge[] = [];
    for (const e of edges) {
      const target = remap.get(e.targetId) ?? e.targetId;
      if (target === selfId) continue;
      const key = `${target}|${e.type}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...e, targetId: target });
    }
    return out;
  };

  const merged: KgAtom[] = [];
  for (const [key, chunks] of groups.entries()) {
    const sorted = [...chunks].sort(
      (a, b) => (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0),
    );
    const canonical = sorted[0];
    const groupId = `g:${key}`;
    const allEdges: KgEdge[] = [];
    for (const c of sorted) {
      for (const e of c.edges) allEdges.push(e);
    }
    const displayName =
      canonical.name ??
      (canonical.filePath ? basename(canonical.filePath) : null) ??
      canonical.body.slice(0, 40);
    merged.push({
      ...canonical,
      id: groupId,
      name: displayName,
      body: displayName,
      edges: rewriteEdges(allEdges, groupId),
      // The group's real item ids, kept because `groupId` is synthetic and
      // therefore matches nothing in any other API response - see `mergedFrom`
      // in `lib/api/kg.ts` for the colour bug that cost.
      mergedFrom: sorted.map((c) => c.id),
    });
  }

  const remappedSingles = singles.map((a) => ({
    ...a,
    edges: rewriteEdges(a.edges, a.id),
  }));

  return [...merged, ...remappedSingles];
}
