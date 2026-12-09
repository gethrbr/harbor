// The Graph's model: everything agents know, as Obsidian draws a vault. One dot
// per rule, note and skill; one per rules file, MEMORY.md and plugin; one per
// project. Pure, so it is tested on its own (rule-graph.test.ts);
// `rule-graph-canvas.tsx` draws it.
//
// Lines:
// - "part": what holds a dot. A rule is in its file, a file in its project; a
//   note is listed in its MEMORY.md (or else sits in its project); a skill is in
//   its project or plugin; a plugin is in its project. They make the clumps.
// - "same": the same rule written twice (same words, nearly the same, read twice)
// - "disagree": two rules that say opposite things (drawn amber)
// - "import": a file another project imports, or a rule that points to another (dashed)
// - "skill": a rule that names a skill
// Topic neighbours are left out: they only say two rules are on a nearby subject.

import type { KnowledgeItemView } from "@/lib/api/knowledge-contract";

import { EVERYWHERE_PLACE, placeOf } from "./copies";
import {
  type KnowledgeLink,
  type LinkKind,
  skillName,
} from "./knowledge-links";
import { kindOf as ruleKind } from "./manager";
import { baseName } from "./model";
import { ALL_PROJECTS } from "./paths";

export type GraphNodeKind =
  | "rule"
  | "skill"
  | "note"
  | "project"
  | "file"
  | "index"
  | "plugin";
export type GraphLinkKind = "same" | "disagree" | "import" | "skill" | "part";

export interface GraphNode {
  id: string;
  /** Its whole words, for the search. */
  label: string;
  /** What the dot is called on screen: a skill's or project's name, or a rule's first words. */
  short: string;
  kind: GraphNodeKind;
  /** The project it is in, or `everywhere` for what every project gets. */
  group: string;
  /** How many lines touch it; the dot grows with it. */
  degree: number;
  /** A note its agent cannot find (its MEMORY.md does not list it). */
  unseen?: boolean;
}

export interface GraphLink {
  id: string;
  source: string;
  target: string;
  kind: GraphLinkKind;
  /** The two places a line between two places joins (sorted), else null. */
  places: readonly [string, string] | null;
  /** A "same" line between words that are only nearly the same. */
  near?: boolean;
}

export interface GraphGroup {
  id: string;
  name: string;
  /** Index into the group colours; -1 for `everywhere` (light grey), -2 for `elsewhere` (dark grey). */
  hue: number;
  /** How many dots are in it. */
  size: number;
}

export interface RuleGraph {
  nodes: GraphNode[];
  links: GraphLink[];
  /** All projects first, then the projects by name. */
  groups: GraphGroup[];
}

export interface GraphSettings {
  notes: boolean;
  skills: boolean;
  /** Dots no line touches. */
  orphans: boolean;
}

export const DEFAULT_GRAPH_SETTINGS: GraphSettings = {
  notes: true,
  skills: true,
  orphans: true,
};

export interface RuleGraphInput {
  rows: readonly KnowledgeItemView[];
  links: readonly KnowledgeLink[];
  /** Repo id to its name. */
  names: ReadonlyMap<string, string>;
  settings?: GraphSettings;
}

/** A project's own dot. */
export const projectNodeId = (repoId: string): string => `project:${repoId}`;

const LINK_OF: Partial<Record<LinkKind, GraphLinkKind>> = {
  conflict: "disagree",
  double: "same",
  "same-words": "same",
  similar: "same",
  "points-to": "import",
  skill: "skill",
};

/** When two lines join the same two dots, the one that says more is kept. */
const RANK: Record<GraphLinkKind, number> = {
  disagree: 3,
  same: 2,
  import: 1,
  skill: 0,
  part: -1,
};

/** Notes from a folder that is none of your projects (a deleted repo, say). */
export const ELSEWHERE_PLACE = "elsewhere";
export const ELSEWHERE_NAME = "Folders that aren't projects";

/** The plugins' skills among the skills each agent lists, each once. */
export function pluginSkillsOf(
  skills: readonly {
    source: string;
    plugin: string | null;
    name: string;
    repoId: string | null;
  }[],
): PluginSkill[] {
  const seen = new Map<string, PluginSkill>();
  for (const skill of skills) {
    if (skill.source !== "plugin" || !skill.plugin) continue;
    const key = `${skill.plugin}/${skill.name}`;
    if (!seen.has(key))
      seen.set(key, {
        plugin: skill.plugin,
        name: skill.name,
        repoId: skill.repoId,
      });
  }
  return [...seen.values()];
}

/** A plugin's skill, from the skills each agent lists. */
export interface PluginSkill {
  /** `name@marketplace`. */
  plugin: string;
  name: string;
  /** Set when only that project turns the plugin on. */
  repoId: string | null;
}

function kindOf(row: KnowledgeItemView): GraphNodeKind {
  const kind = ruleKind(row.source.kind);
  return kind === "skills" ? "skill" : kind === "notes" ? "note" : "rule";
}

/** A rule's first words, without the markdown around them: "Never use any type…". */
export function firstWords(text: string, count = 4): string {
  const words = text
    .replace(/[`*_#>[\]]/g, "")
    .split(/\s+/)
    .filter(Boolean);
  const head = words
    .slice(0, count)
    .join(" ")
    .replace(/[:,;.]$/, "");
  return words.length > count ? `${head}…` : head;
}

/** A dot's name on screen: a skill by its name, anything else by its first words. */
export function shortName(row: KnowledgeItemView): string {
  if (kindOf(row) === "skill") return skillName(row) ?? firstWords(row.text);
  return firstWords(row.text);
}

/**
 * The place a dot sits in: its project, the middle for what every project
 * gets, or "Folders that aren't projects" for a note from a folder that is none of them.
 */
function groupOf(row: KnowledgeItemView): string {
  return placeOf(row) ?? row.repoId ?? ELSEWHERE_PLACE;
}

const dirOf = (path: string): string => path.slice(0, path.lastIndexOf("/"));
/**
 * A folder's own name. Claude keeps a project's memory in a folder named for
 * its path: "-Users-me-harbor-landing-page" is /Users/me/harbor-landing-page.
 */
const folderName = (dir: string): string => {
  const own = baseName(dir);
  if (!own.startsWith("-")) return own;
  const rest = own.replace(/^-(?:Users|home)-[^-]+-/, "");
  return rest === own ? (own.split("-").pop() ?? own) : rest;
};
/**
 * A rules file with its folder, so two CLAUDE.md files can be told apart. A
 * file in a dot folder of the home says so, with the ~.
 */
const fileName = (path: string): string => {
  const dir = dirOf(path);
  const home = dir.match(/^\/(?:Users|home)\/[^/]+\/(\.[^/]+)$/);
  if (home) return `~/${home[1]}/${baseName(path)}`;
  return `${folderName(dir)}/${baseName(path)}`;
};
const fileNodeId = (path: string): string => `file:${path}`;
const indexNodeId = (dir: string): string => `index:${dir}`;
const pluginNodeId = (plugin: string): string => `plugin:${plugin}`;

/** The graph for these rows, with the settings' kinds of dot. */
export function ruleGraph({
  rows,
  links,
  names,
  settings = DEFAULT_GRAPH_SETTINGS,
}: RuleGraphInput): RuleGraph {
  const shown = rows.filter((row) => {
    const kind = kindOf(row);
    if (kind === "note") return settings.notes;
    if (kind === "skill") return settings.skills;
    return true;
  });
  const nodes = new Map<string, GraphNode>();
  for (const row of shown) {
    nodes.set(row.id, {
      id: row.id,
      label: row.text,
      short: shortName(row),
      kind: kindOf(row),
      group: groupOf(row),
      degree: 0,
      ...(kindOf(row) === "note" && row.indexed === false
        ? { unseen: true }
        : {}),
    });
  }
  const node = (
    id: string,
    kind: GraphNodeKind,
    group: string,
    label: string,
  ): void => {
    if (!nodes.has(id))
      nodes.set(id, { id, label, short: label, kind, group, degree: 0 });
  };
  // Rules files and MEMORY.md indexes, so what they hold clumps round them.
  for (const row of shown) {
    const kind = kindOf(row);
    const group = groupOf(row);
    if (kind === "rule" && row.source.kind !== "harbor")
      node(
        fileNodeId(row.source.path),
        "file",
        group,
        fileName(row.source.path),
      );
    if (kind === "note" && row.indexed === true)
      node(
        indexNodeId(dirOf(row.source.path)),
        "index",
        group,
        `${folderName(dirOf(dirOf(row.source.path)))}/MEMORY.md`,
      );
  }
  const nameOf = (id: string): string =>
    id === EVERYWHERE_PLACE
      ? ALL_PROJECTS
      : id === ELSEWHERE_PLACE
        ? ELSEWHERE_NAME
        : (names.get(id) ?? id);
  const projectIds = new Set<string>();
  for (const each of nodes.values()) projectIds.add(each.group);
  for (const row of shown) {
    for (const id of row.importedBy ?? []) projectIds.add(id);
  }
  for (const id of projectIds)
    node(projectNodeId(id), "project", id, nameOf(id));
  // A MEMORY.md in a project is named for the project ("gtm-cockpit"), not
  // for the folder Claude keeps it in, whose name is the path with dashes.
  for (const each of nodes.values()) {
    if (each.kind !== "index" || !names.has(each.group)) continue;
    each.label = `${nameOf(each.group)}/MEMORY.md`;
    each.short = each.label;
  }

  const kept = new Map<string, GraphLink>();
  const add = (a: string, b: string, kind: GraphLinkKind): void => {
    if (a === b) return;
    const one = nodes.get(a);
    const two = nodes.get(b);
    if (!one || !two) return;
    const [source, target] = a < b ? [a, b] : [b, a];
    const id = `${source}|${target}`;
    const had = kept.get(id);
    if (had && RANK[had.kind] >= RANK[kind]) return;
    const crossing =
      kind !== "part" &&
      one.group !== two.group &&
      one.kind !== "project" &&
      two.kind !== "project";
    const places = crossing
      ? ([one.group, two.group].sort() as [string, string])
      : null;
    kept.set(id, { id, source, target, kind, places });
  };
  // The same rule written many times is a star on its first copy, never a chain of
  // copies: a chain draws as a straight row of dots that means nothing.
  const sameRoot = new Map<string, string>();
  const rootOf = (id: string): string => {
    let at = id;
    while (sameRoot.has(at) && sameRoot.get(at) !== at)
      at = sameRoot.get(at) ?? at;
    return at;
  };
  const near: [string, string][] = [];
  for (const link of links) {
    const kind = LINK_OF[link.kind];
    if (!kind) continue;
    // Nearly the same words is its own pair, never part of a rule's copies.
    if (link.kind === "similar") {
      near.push([link.source, link.target]);
      continue;
    }
    if (kind !== "same") {
      add(link.source, link.target, kind);
      continue;
    }
    if (!nodes.has(link.source) || !nodes.has(link.target)) continue;
    const a = rootOf(link.source);
    const b = rootOf(link.target);
    if (a === b) continue;
    const [root, child] = a < b ? [a, b] : [b, a];
    sameRoot.set(root, root);
    sameRoot.set(child, root);
  }
  for (const id of sameRoot.keys()) {
    const root = rootOf(id);
    if (root !== id) add(root, id, "same");
  }
  for (const [a, b] of near) {
    const id = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (kept.has(id)) continue;
    add(a, b, "same");
    const line = kept.get(id);
    if (line) kept.set(id, { ...line, near: true });
  }
  for (const row of shown) {
    // A file another project imports is read there too.
    for (const id of row.importedBy ?? [])
      add(row.id, projectNodeId(id), "import");
    // What holds it: a rule its file, a note its MEMORY.md, else its project.
    const kind = kindOf(row);
    const hub = projectNodeId(groupOf(row));
    if (kind === "rule" && row.source.kind !== "harbor") {
      add(row.id, fileNodeId(row.source.path), "part");
      add(fileNodeId(row.source.path), hub, "part");
    } else if (kind === "note" && row.indexed === true) {
      const index = indexNodeId(dirOf(row.source.path));
      add(row.id, index, "part");
      add(index, hub, "part");
    } else {
      add(row.id, hub, "part");
    }
  }

  const out = [...kept.values()];
  for (const link of out) {
    const one = nodes.get(link.source);
    const two = nodes.get(link.target);
    if (one) one.degree += 1;
    if (two) two.degree += 1;
  }
  const drawn = [...nodes.values()].filter(
    (node) => settings.orphans || node.degree > 0,
  );

  const groups = groupsFrom(drawn, nameOf);
  const ids = new Set(drawn.map((node) => node.id));
  return {
    nodes: drawn,
    links: out.filter((link) => ids.has(link.source) && ids.has(link.target)),
    groups,
  };
}

/** The legend's groups for these dots: All projects, the projects by name, then the rest. */
function groupsFrom(
  drawn: readonly GraphNode[],
  nameOf: (id: string) => string,
): GraphGroup[] {
  const sizes = new Map<string, number>();
  for (const node of drawn)
    sizes.set(node.group, (sizes.get(node.group) ?? 0) + 1);
  const projects = [...sizes.keys()]
    .filter((id) => id !== EVERYWHERE_PLACE && id !== ELSEWHERE_PLACE)
    .sort((a, b) =>
      nameOf(a).localeCompare(nameOf(b), undefined, { sensitivity: "base" }),
    );
  return [
    ...(sizes.has(EVERYWHERE_PLACE)
      ? [
          {
            id: EVERYWHERE_PLACE,
            name: ALL_PROJECTS,
            hue: -1,
            size: sizes.get(EVERYWHERE_PLACE) ?? 0,
          },
        ]
      : []),
    ...projects.map((id, at) => ({
      id,
      name: nameOf(id),
      hue: at,
      size: sizes.get(id) ?? 0,
    })),
    ...(sizes.has(ELSEWHERE_PLACE)
      ? [
          {
            id: ELSEWHERE_PLACE,
            name: ELSEWHERE_NAME,
            hue: -2,
            size: sizes.get(ELSEWHERE_PLACE) ?? 0,
          },
        ]
      : []),
  ];
}

/**
 * The graph with each plugin as a ring and its skills round it, each skill
 * once. A plugin one project turns on sits in that project; the rest in the
 * middle. Pure: the graph passed in is left as it was.
 */
export function withPlugins(
  graph: RuleGraph,
  plugins: readonly PluginSkill[],
): RuleGraph {
  if (plugins.length === 0) return graph;
  const nodes = new Map(graph.nodes.map((n) => [n.id, { ...n }]));
  const links = new Map(graph.links.map((l) => [l.id, l]));
  const names = new Map(graph.groups.map((g) => [g.id, g.name]));
  const nameOf = (id: string): string =>
    id === EVERYWHERE_PLACE ? ALL_PROJECTS : (names.get(id) ?? id);
  const node = (
    id: string,
    kind: GraphNodeKind,
    group: string,
    label: string,
  ): void => {
    if (!nodes.has(id))
      nodes.set(id, { id, label, short: label, kind, group, degree: 0 });
  };
  const add = (a: string, b: string): void => {
    const [source, target] = a < b ? [a, b] : [b, a];
    const id = `${source}|${target}`;
    if (links.has(id)) return;
    links.set(id, { id, source, target, kind: "part", places: null });
    const one = nodes.get(a);
    const two = nodes.get(b);
    if (one) one.degree += 1;
    if (two) two.degree += 1;
  };
  for (const skill of plugins) {
    const group = skill.repoId ?? EVERYWHERE_PLACE;
    const plugin = pluginNodeId(skill.plugin);
    const hub = projectNodeId(group);
    node(hub, "project", group, nameOf(group));
    node(
      plugin,
      "plugin",
      group,
      `${skill.plugin.split("@")[0] ?? skill.plugin} plugin`,
    );
    node(`${plugin}/${skill.name}`, "skill", group, skill.name);
    add(`${plugin}/${skill.name}`, plugin);
    add(plugin, hub);
  }
  const drawn = [...nodes.values()];
  return {
    nodes: drawn,
    links: [...links.values()],
    groups: groupsFrom(drawn, nameOf),
  };
}

/** One group alone: its dots and the lines between them. */
export function isolateGroup(graph: RuleGraph, groupId: string): RuleGraph {
  const nodes = graph.nodes.filter((node) => node.group === groupId);
  const ids = new Set(nodes.map((node) => node.id));
  return {
    nodes,
    links: graph.links.filter(
      (link) => ids.has(link.source) && ids.has(link.target),
    ),
    groups: graph.groups.filter((group) => group.id === groupId),
  };
}

/** A dot and the dots one line away, for the rule pane's small graph. */
export function localGraph(graph: RuleGraph, nodeId: string): RuleGraph {
  const near = new Set([nodeId]);
  for (const link of graph.links) {
    if (link.source === nodeId) near.add(link.target);
    if (link.target === nodeId) near.add(link.source);
  }
  const nodes = graph.nodes.filter((node) => near.has(node.id));
  const groupIds = new Set(nodes.map((node) => node.group));
  return {
    nodes,
    links: graph.links.filter(
      (link) => near.has(link.source) && near.has(link.target),
    ),
    groups: graph.groups.filter((group) => groupIds.has(group.id)),
  };
}

/** The dots whose words hold every word of `query`, case aside. */
export function graphMatches(graph: RuleGraph, query: string): Set<string> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return new Set();
  return new Set(
    graph.nodes
      .filter((node) => {
        const label = node.label.toLowerCase();
        return words.every((word) => label.includes(word));
      })
      .map((node) => node.id),
  );
}
