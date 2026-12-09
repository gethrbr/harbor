/**
 * The Graph page's one question: where is the same rule written in more than
 * one place, and where do two places disagree?
 *
 * A place is All projects (what an agent loads in every project) or one
 * project. A band joins two places when knowledge-links found rows of one
 * that are the same words as, or nearly the same as, rows of the other, or
 * when an open finding names a row in each (`conflict`: they disagree;
 * `double`: an agent reads it twice). Links inside one place are the
 * Instructions list's business ("Written in N places"), not a band.
 * Claude memory notes stay out: a note belongs to its own folder, and notes
 * copied between folders say nothing about a project's rules.
 */
import type { AgentId, KnowledgeItemView } from "@/lib/api/knowledge-contract";

import type { ItemWrite } from "./item-writes";
import {
  type KnowledgeLink,
  type LinkKind,
  skillName,
} from "./knowledge-links";
import { ALL_PROJECTS, homePath } from "./paths";

/** The place id of All projects; a project's is its repo id. */
export const EVERYWHERE_PLACE = "everywhere";

/** Link kinds a band is made of: copies, and the two findings. */
const COPY_KINDS: ReadonlySet<LinkKind> = new Set<LinkKind>([
  "same-words",
  "similar",
]);
const CLASH_KINDS: ReadonlySet<LinkKind> = new Set<LinkKind>([
  "conflict",
  "double",
]);

/** A rule in this many projects or more may go to every project instead. */
export const EVERY_PROJECT_AT = 3;

export interface Place {
  id: string;
  name: string;
  /** Rows that are rules (not skills). */
  rules: number;
  skills: number;
}

/** Two rows, one in each of a band's places. `a` is in `band.from`. */
export interface BandPair {
  a: KnowledgeItemView;
  b: KnowledgeItemView;
  kind: LinkKind;
}

export interface Band {
  /** `from~to`, the two place ids in scene order. */
  id: string;
  from: string;
  to: string;
  pairs: BandPair[];
  /** Rules written in both: the larger side's count, so 33 lines copied read 33. */
  rules: number;
  skills: number;
  /** Pairs an open finding says disagree. */
  disagree: number;
  /** Pairs an open finding says an agent reads twice. */
  twice: number;
}

export interface CopiesScene {
  /** Null when no row loads everywhere. */
  everywhere: Place | null;
  /** Projects, ordered so the places a band joins sit side by side. */
  projects: Place[];
  /** Heaviest first: the bands drawn. */
  bands: Band[];
  /**
   * Bands of only a skill or two: listed in a place's pane, not drawn, so a
   * skill every project installed does not tangle the page.
   */
  quiet: Band[];
}

export interface CopiesInput {
  /** The rows in view (merged rules), whatever the filters left. */
  rows: readonly KnowledgeItemView[];
  links: readonly KnowledgeLink[];
  /** Repo id to its name. */
  names: ReadonlyMap<string, string>;
}

const isNote = (row: KnowledgeItemView): boolean =>
  row.source.kind === "claude-memory";
const isSkill = (row: KnowledgeItemView): boolean =>
  row.source.kind === "skill";

/**
 * The place a row belongs to; null for a note, or for a row with no project
 * that no agent loads. A repo-less row loads in every project only when an
 * agent loads it.
 */
export function placeOf(row: KnowledgeItemView): string | null {
  if (isNote(row)) return null;
  if (row.repoId !== null) return row.repoId;
  return row.loadedBy.length > 0 ? EVERYWHERE_PLACE : null;
}

/** A band holds this many skills, with no rule or finding, before it is drawn. */
export const DRAWN_SKILLS_AT = 3;

function isDrawn(band: Band): boolean {
  return (
    band.rules > 0 ||
    band.disagree + band.twice > 0 ||
    band.skills >= DRAWN_SKILLS_AT
  );
}

/** What a count counts once: a rule's row, or a skill by its name. */
function countKey(row: KnowledgeItemView): string {
  return isSkill(row) ? `skill:${skillName(row) ?? row.text}` : row.id;
}

export function bandId(from: string, to: string): string {
  return `${from}~${to}`;
}

/** How heavy a band draws: rules count fully, skills less, findings most. */
export function bandWeight(band: Band): number {
  return band.rules + band.skills * 0.25 + (band.disagree + band.twice) * 2;
}

export function copiesScene({ rows, links, names }: CopiesInput): CopiesScene {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const placed = new Map<string, Place>();
  const place = (id: string): Place => {
    const had = placed.get(id);
    if (had) return had;
    const made: Place = {
      id,
      name: id === EVERYWHERE_PLACE ? ALL_PROJECTS : (names.get(id) ?? id),
      rules: 0,
      skills: 0,
    };
    placed.set(id, made);
    return made;
  };
  // A skill is listed once per agent that lists it: counted once by name.
  const skillKeys = new Map<string, Set<string>>();
  for (const row of rows) {
    const id = placeOf(row);
    if (id === null) {
      // A project that holds only notes still gets its card.
      if (row.repoId !== null) place(row.repoId);
      continue;
    }
    const at = place(id);
    if (isSkill(row)) {
      skillKeys.set(id, (skillKeys.get(id) ?? new Set()).add(countKey(row)));
    } else at.rules += 1;
  }

  // Bands: links whose two ends are in two places.
  const raw = new Map<string, BandPair[]>();
  for (const link of links) {
    if (!COPY_KINDS.has(link.kind) && !CLASH_KINDS.has(link.kind)) continue;
    const one = byId.get(link.source);
    const two = byId.get(link.target);
    if (!one || !two) continue;
    const p1 = placeOf(one);
    const p2 = placeOf(two);
    if (p1 === null || p2 === null || p1 === p2) continue;
    const [a, b, from, to] =
      placeRank(p1, names) <= placeRank(p2, names)
        ? [one, two, p1, p2]
        : [two, one, p2, p1];
    const key = bandId(from, to);
    raw.set(key, [...(raw.get(key) ?? []), { a, b, kind: link.kind }]);
  }
  const bands: Band[] = [...raw].map(([id, pairs]) => {
    const [from, to] = id.split("~") as [string, string];
    const sideCount = (skills: boolean): number => {
      const copies = pairs.filter(
        (p) => COPY_KINDS.has(p.kind) && isSkill(p.a) === skills,
      );
      return Math.max(
        new Set(copies.map((p) => countKey(p.a))).size,
        new Set(copies.map((p) => countKey(p.b))).size,
      );
    };
    return {
      id,
      from,
      to,
      pairs,
      rules: sideCount(false),
      skills: sideCount(true),
      disagree: pairs.filter((p) => p.kind === "conflict").length,
      twice: pairs.filter((p) => p.kind === "double").length,
    };
  });
  bands.sort(
    (x, y) => bandWeight(y) - bandWeight(x) || x.id.localeCompare(y.id),
  );
  const drawn = bands.filter(isDrawn);
  const projects = orderProjects(
    [...placed.values()].filter((p) => p.id !== EVERYWHERE_PLACE),
    drawn,
  );
  for (const [id, keys] of skillKeys) {
    const at = placed.get(id);
    if (at) at.skills = keys.size;
  }
  return {
    everywhere: placed.get(EVERYWHERE_PLACE) ?? null,
    projects,
    bands: drawn,
    quiet: bands.filter((b) => !isDrawn(b)),
  };
}

/** All projects first, then projects by name: which end of a band is `from`. */
function placeRank(id: string, names: ReadonlyMap<string, string>): string {
  return id === EVERYWHERE_PLACE ? "" : `~${names.get(id) ?? id}`;
}

/**
 * Projects side by side where a band joins them: heaviest band first, each
 * new end next to the one already placed; projects that share nothing last,
 * by name.
 */
function orderProjects(projects: Place[], bands: readonly Band[]): Place[] {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const order: string[] = [];
  for (const band of bands) {
    if (!byId.has(band.from) || !byId.has(band.to)) continue;
    const hasFrom = order.includes(band.from);
    const hasTo = order.includes(band.to);
    if (hasFrom && hasTo) continue;
    if (!hasFrom && !hasTo) {
      order.push(band.from, band.to);
    } else if (hasFrom) {
      order.splice(order.indexOf(band.from) + 1, 0, band.to);
    } else {
      order.splice(order.indexOf(band.to), 0, band.from);
    }
  }
  const alone = projects
    .filter((p) => !order.includes(p.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  return [...order.flatMap((id) => byId.get(id) ?? []), ...alone];
}

/** The bands that touch one place, the quiet ones after. */
export function bandsOf(scene: CopiesScene, placeId: string): Band[] {
  return [...scene.bands, ...scene.quiet].filter(
    (b) => b.from === placeId || b.to === placeId,
  );
}

// ----- Make one file read the other -----

/** The text with case and punctuation gone, as "same words" compares it. */
function bare(text: string): string {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).join(" ");
}

export interface ImportFix {
  /** The CLAUDE.md that keeps its lines. */
  keeper: string;
  keeperPlace: string;
  /** The CLAUDE.md that drops the shared lines and imports the keeper. */
  importer: string;
  importerPlace: string;
  /** The importer's lines that go: the same words as one of the keeper's. */
  shared: KnowledgeItemView[];
  /** Keeper lines the importer does not have yet, which it starts to read. */
  gained: number;
  /** The line the importer gets: a Claude Code import of the keeper. */
  line: string;
  /** Agents that read the importer but do not follow its imports. */
  losers: AgentId[];
}

/** Claude Code follows a CLAUDE.md `@path` import; the other agents do not. */
const FOLLOWS_IMPORTS: ReadonlySet<AgentId> = new Set<AgentId>(["claude"]);

/**
 * When a band's two places each have a CLAUDE.md and those files share lines
 * word for word, the fix that keeps one copy and stays in both projects: the
 * file that would gain the fewest new lines drops the shared ones and imports
 * the other with `@path`. Ties keep the first place's file. Null when no two
 * CLAUDE.md files share a line.
 */
export function importFix(
  band: Band,
  items: readonly KnowledgeItemView[],
): ImportFix | null {
  const filesIn = (placeId: string): Map<string, KnowledgeItemView[]> => {
    const files = new Map<string, KnowledgeItemView[]>();
    for (const item of items) {
      if (item.source.kind !== "claude-md" || placeOf(item) !== placeId)
        continue;
      files.set(item.source.path, [
        ...(files.get(item.source.path) ?? []),
        item,
      ]);
    }
    return files;
  };
  let best: ImportFix | null = null;
  for (const [fromPath, fromLines] of filesIn(band.from)) {
    for (const [toPath, toLines] of filesIn(band.to)) {
      const fromWords = new Set(fromLines.map((i) => bare(i.text)));
      const toWords = new Set(toLines.map((i) => bare(i.text)));
      const both = [...fromWords].filter((w) => w && toWords.has(w));
      if (both.length === 0) continue;
      const gainTo = fromWords.size - both.length;
      const gainFrom = toWords.size - both.length;
      // The importer gains the keeper's other lines: keep the smaller gain.
      const toImports = gainTo <= gainFrom;
      const [keeper, keeperPlace, importer, importerPlace, importerLines] =
        toImports
          ? [fromPath, band.from, toPath, band.to, toLines]
          : [toPath, band.to, fromPath, band.from, fromLines];
      const sharedWords = new Set(both);
      const shared = importerLines.filter((i) => sharedWords.has(bare(i.text)));
      const readers = new Set(importerLines.flatMap((i) => i.loadedBy));
      const fix: ImportFix = {
        keeper,
        keeperPlace,
        importer,
        importerPlace,
        shared,
        gained: toImports ? gainTo : gainFrom,
        line: `@${homePath(keeper)}`,
        losers: [...readers].filter((a) => !FOLLOWS_IMPORTS.has(a)).sort(),
      };
      if (!best || fix.shared.length > best.shared.length) best = fix;
    }
  }
  return best;
}

/** The write that makes the importer read the keeper: one Undo for both parts. */
export function importWrite(fix: ImportFix): ItemWrite {
  return {
    type: "many",
    writes: [
      // The import first, so the importer never goes without the rules.
      {
        type: "add",
        text: fix.line,
        target: { kind: "file", path: fix.importer },
      },
      { type: "remove", items: fix.shared },
    ],
  };
}

// ----- Give to every project -----

/** A rule whose same words are written in {@link EVERY_PROJECT_AT} projects or more. */
export interface WideCopy {
  text: string;
  rows: KnowledgeItemView[];
  projects: string[];
}

/** Rules written word for word in three projects or more, most projects first. */
export function wideCopies(rows: readonly KnowledgeItemView[]): WideCopy[] {
  const groups = new Map<string, KnowledgeItemView[]>();
  for (const row of rows) {
    if (isSkill(row) || isNote(row) || row.repoId === null) continue;
    const words = bare(row.text);
    if (!words) continue;
    groups.set(words, [...(groups.get(words) ?? []), row]);
  }
  const out: WideCopy[] = [];
  for (const list of groups.values()) {
    const projects = [...new Set(list.flatMap((r) => r.repoId ?? []))];
    if (projects.length < EVERY_PROJECT_AT) continue;
    out.push({
      text: list[0]?.text ?? "",
      rows: list,
      projects: projects.sort(),
    });
  }
  return out.sort(
    (a, b) =>
      b.projects.length - a.projects.length || a.text.localeCompare(b.text),
  );
}

/** One rule for every project in place of its copies: Harbor keeps it for all projects. */
export function everyProjectWrite(copy: WideCopy): ItemWrite {
  return {
    type: "relocate",
    items: copy.rows,
    to: { kind: "harbor", repoId: null },
  };
}
