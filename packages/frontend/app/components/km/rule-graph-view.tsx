// The Graph page, in the spirit of Obsidian's graph view: everything agents
// know as tiny dots (instructions, memory notes, skills, plugins' skills),
// clumped round the file, MEMORY.md, plugin and project that hold them, each
// project in its own colour, what every project gets in the middle. Lines say
// what holds a dot, the same rule twice, a disagreement (amber), an import
// (dashed). Hover lights a dot and its neighbours; a dot opens the rule pane; a
// line between two places opens what they share.

import { useMemo, useState } from "react";

import { Settings2 } from "lucide-react";
import { Link } from "react-router";

import { PaneResizeHandle } from "@/components/shared/pane-resize-handle";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { usePaneWidth } from "@/hooks/use-pane-width";
import type { KnowledgeItemView } from "@/lib/api/knowledge-contract";
import { KM_NAMES } from "@/lib/constants/km-names";
import { cn } from "@/lib/utils";

import { useSkills } from "./api";
import { type Band, type CopiesScene, EVERYWHERE_PLACE } from "./copies";
import type { ItemWrite } from "./item-writes";
import {
  type GraphLink,
  type GraphNode,
  type GraphNodeKind,
  type GraphSettings,
  graphMatches,
  isolateGroup,
  localGraph,
  pluginSkillsOf,
  type RuleGraph,
  withPlugins,
} from "./rule-graph";
import { groupColour, RuleGraphCanvas } from "./rule-graph-canvas";
import { type CopiesDone, SharedRulesPane } from "./shared-rules-pane";

export interface RuleGraphViewProps {
  graph: RuleGraph;
  /** The bands between places, for the pane a line between two places opens. */
  scene: CopiesScene;
  /** Every place (unmerged), for the files a fix rewrites. */
  items: readonly KnowledgeItemView[];
  settings: GraphSettings;
  onSettings: (next: GraphSettings) => void;
  linkStrength: number;
  onLinkStrength: (next: number) => void;
  /** The search box's words: matching dots stay lit. */
  query: string;
  /** The rule pane's dot. */
  selected: string | null;
  /** The one project shown alone (`?project=`), or null. */
  isolated: string | null;
  onIsolate: (groupId: string | null) => void;
  /** The open line between two places (`?pair=`), or null. */
  band: string | null;
  onBand: (bandId: string | null) => void;
  onOpenRule: (id: string) => void;
  onWrite: (write: ItemWrite, done: CopiesDone) => void;
  busy: boolean;
  canWrite: (write: ItemWrite) => boolean;
  /** A rule's own pane is open: the shared-rules pane steps aside. */
  ruleOpen: boolean;
}

/** The band a line between two places belongs to. */
export function bandOfLink(
  scene: CopiesScene,
  link: GraphLink,
): Band | undefined {
  if (!link.places) return undefined;
  const [a, b] = link.places;
  return [...scene.bands, ...scene.quiet].find(
    (band) =>
      (band.from === a && band.to === b) || (band.from === b && band.to === a),
  );
}

export function RuleGraphView({
  graph,
  scene,
  items,
  settings,
  onSettings,
  linkStrength,
  onLinkStrength,
  query,
  selected,
  isolated,
  onIsolate,
  band: bandId,
  onBand,
  onOpenRule,
  onWrite,
  busy,
  canWrite,
  ruleOpen,
}: RuleGraphViewProps): React.ReactElement {
  // Plugins' skills come from the skills each agent lists, not the rows.
  const skills = useSkills();
  const plugins = useMemo(
    () => (settings.skills ? pluginSkillsOf(skills.data ?? []) : []),
    [settings.skills, skills.data],
  );
  const all = useMemo(() => withPlugins(graph, plugins), [graph, plugins]);
  const shown = useMemo(
    () =>
      isolated && all.groups.some((g) => g.id === isolated)
        ? isolateGroup(all, isolated)
        : all,
    [all, isolated],
  );
  const searched = useMemo(() => graphMatches(shown, query), [shown, query]);
  // The page's answer in words: how many rules are written twice, and how
  // many pairs disagree. A click lights those dots and dims the rest.
  const problems = useMemo(() => problemsOf(shown), [shown]);
  const [lit, setLit] = useState<ProblemKind | null>(null);
  const matches = lit ? problems[lit].dots : searched;
  const names = useMemo(
    () => new Map(all.groups.map((g) => [g.id, g.name])),
    [all],
  );
  const nameOf = (id: string): string => names.get(id) ?? id;
  const band = bandId
    ? [...scene.bands, ...scene.quiet].find((b) => b.id === bandId)
    : undefined;
  const paneOpen = !ruleOpen && band !== undefined;
  // The shared rules pane, as wide as the person last dragged a pane.
  const paneWidth = usePaneWidth();
  // One grey for every dot, as Obsidian; colour by project is a setting.
  const [colourByProject, setColourByProject] = useState(false);

  const pickNode = (node: GraphNode | null): void => {
    if (node === null) return;
    // A dot picked shows its own lines, not every lit one.
    setLit(null);
    if (node.kind === "project")
      onIsolate(isolated === node.group ? null : node.group);
    else onOpenRule(node.id);
  };
  const pickLink = (link: GraphLink): void => {
    const found = bandOfLink(scene, link);
    if (found) onBand(found.id);
  };

  return (
    <div
      ref={paneWidth.containerRef}
      className="relative grid min-h-0 flex-1"
      style={paneWidth.columns(paneOpen)}
    >
      <div className="flex min-h-0 flex-col">
        <div className="flex min-h-9 flex-none items-center gap-3 border-b border-border px-8 text-xs text-text-tertiary">
          {!ruleOpen && (
            <p className="min-w-0 truncate">Everything your agents know.</p>
          )}
          {(
            [
              [
                "twice",
                `${problems.twice.count.toLocaleString()} read twice`,
                "Rules and memories whose exact words sit in two files one agent reads (one project, or a project and All projects), so that agent gets them twice. Click to light them.",
              ],
              [
                "shared",
                `${problems.shared.count.toLocaleString()} shared across projects`,
                "Rules and memories whose exact words sit in two projects' files. Each project's agent reads only its own copy, so this is fine. Click to light them.",
              ],
              [
                "disagree",
                problems.disagree.count === 1
                  ? "1 pair disagrees"
                  : `${problems.disagree.count.toLocaleString()} pairs disagree`,
                "Two rules that say opposite things. Click to light them.",
              ],
            ] as const
          ).map(([kind, words, hint]) =>
            problems[kind].count === 0 ? (
              <span key={kind} className="flex-none">
                {kind === "disagree"
                  ? "None disagree"
                  : kind === "twice"
                    ? "Nothing read twice"
                    : null}
              </span>
            ) : (
              <button
                key={kind}
                type="button"
                title={hint}
                aria-pressed={lit === kind}
                onClick={() => setLit(lit === kind ? null : kind)}
                className={cn(
                  "flex-none rounded-md border px-2 py-0.5 transition-colors hover:bg-muted hover:text-text-primary",
                  lit === kind
                    ? "border-text-tertiary bg-muted text-text-primary"
                    : "border-border",
                  kind !== "shared" && "text-status-warning",
                )}
              >
                {lit === kind && <span aria-hidden>● </span>}
                {words}
              </button>
            ),
          )}
          {lit && (
            <>
              {lit !== "shared" && (
                <Link
                  to="/overview"
                  className="flex-none text-text-secondary underline underline-offset-2 hover:text-text-primary"
                >
                  Clean them up in Overview
                </Link>
              )}
              <button
                type="button"
                onClick={() => setLit(null)}
                className="ml-auto flex-none hover:text-text-primary"
              >
                Show everything
              </button>
            </>
          )}
        </div>
        <div className="relative min-h-0 flex-1 select-none">
          {shown.nodes.length === 0 ? (
            <div className="grid h-full place-items-center px-6">
              <p className="text-sm text-text-secondary">
                Nothing to show with these settings.
              </p>
            </div>
          ) : (
            <RuleGraphCanvas
              graph={shown}
              selected={selected}
              matches={matches}
              linkStrength={linkStrength}
              onPickNode={pickNode}
              onPickLink={pickLink}
              colourByProject={colourByProject}
              label={`${shown.nodes.length.toLocaleString()} dots and ${shown.links.length.toLocaleString()} lines`}
            />
          )}
          {isolated && (
            <div className="absolute left-4 top-3">
              <Button
                variant="outline"
                size="sm"
                className="bg-background/90"
                onClick={() => onIsolate(null)}
              >
                Show every project
              </Button>
            </div>
          )}
          <div className="absolute right-4 top-3">
            <GraphSettingsButton
              settings={settings}
              onSettings={onSettings}
              linkStrength={linkStrength}
              onLinkStrength={onLinkStrength}
              colourByProject={colourByProject}
              onColourByProject={setColourByProject}
            >
              <KindKey graph={shown} />
              <LineKey />
              <Legend
                graph={all}
                isolated={isolated}
                onIsolate={onIsolate}
                coloured={colourByProject}
              />
            </GraphSettingsButton>
          </div>
        </div>
      </div>
      {paneOpen && band && (
        <SharedRulesPane
          band={band}
          items={items}
          nameOf={nameOf}
          onClose={() => onBand(null)}
          onOpenRule={onOpenRule}
          onWrite={onWrite}
          busy={busy}
          canWrite={canWrite}
        />
      )}
      {paneOpen && <PaneResizeHandle pane={paneWidth} />}
    </div>
  );
}

interface Problem {
  /** Rules with copies (one per set of copies), or pairs that disagree. */
  count: number;
  /** Every dot on such a line, to light. */
  dots: Set<string>;
}

type ProblemKind = "twice" | "shared" | "disagree";

/**
 * What the Graph says in words. A copy is read twice when one agent reads
 * both files: both in one project, or one in All projects. A copy in another
 * project is only shared: each project's agent reads its own.
 */
export function problemsOf(graph: RuleGraph): Record<ProblemKind, Problem> {
  const groupOf = new Map(graph.nodes.map((n) => [n.id, n.group]));
  const unseen = new Set(graph.nodes.filter((n) => n.unseen).map((n) => n.id));
  const degreeIn = new Map<string, number>();
  // Only the same words count: nearly the same is a different rule.
  const copies = graph.links.filter((l) => l.kind === "same" && !l.near);
  for (const link of copies) {
    degreeIn.set(link.source, (degreeIn.get(link.source) ?? 0) + 1);
    degreeIn.set(link.target, (degreeIn.get(link.target) ?? 0) + 1);
  }
  const roots: Record<"twice" | "shared", Set<string>> = {
    twice: new Set(),
    shared: new Set(),
  };
  const out: Record<ProblemKind, Problem> = {
    twice: { count: 0, dots: new Set() },
    shared: { count: 0, dots: new Set() },
    disagree: { count: 0, dots: new Set() },
  };
  for (const link of graph.links) {
    if (link.kind === "disagree") {
      out.disagree.count += 1;
      out.disagree.dots.add(link.source);
      out.disagree.dots.add(link.target);
      continue;
    }
    if (link.kind !== "same" || link.near) continue;
    // A note its agent cannot find is not read even once.
    if (unseen.has(link.source) || unseen.has(link.target)) continue;
    const one = groupOf.get(link.source);
    const two = groupOf.get(link.target);
    const kind =
      one === two || one === EVERYWHERE_PLACE || two === EVERYWHERE_PLACE
        ? "twice"
        : "shared";
    out[kind].dots.add(link.source);
    out[kind].dots.add(link.target);
    // A rule's copies hang on its first copy, so each star is one rule.
    const a = degreeIn.get(link.source) ?? 0;
    const b = degreeIn.get(link.target) ?? 0;
    const root =
      a > b
        ? link.source
        : b > a
          ? link.target
          : [link.source, link.target].sort()[0];
    if (root) roots[kind].add(root);
  }
  out.twice.count = roots.twice.size;
  out.shared.count = roots.shared.size;
  return out;
}

/** The projects and their colours; a click shows one project alone. */
function Legend({
  graph,
  isolated,
  onIsolate,
  coloured,
}: {
  graph: RuleGraph;
  isolated: string | null;
  onIsolate: (groupId: string | null) => void;
  coloured: boolean;
}): React.ReactElement {
  return (
    <div className="mt-3 flex max-h-56 flex-col overflow-auto border-t border-border pt-2 text-xs">
      <p className="mb-1 px-1.5 font-medium text-text-tertiary">
        Show one project
      </p>
      <div aria-label="Projects" className="flex flex-col gap-0.5">
        {graph.groups.map((group) => {
          const on = isolated === group.id;
          return (
            <button
              key={group.id}
              type="button"
              aria-pressed={on}
              onClick={() => onIsolate(on ? null : group.id)}
              className={cn(
                "flex items-center gap-2 rounded px-1.5 py-1 text-left transition-colors hover:bg-muted",
                on ? "text-text-primary" : "text-text-secondary",
                isolated && !on && "opacity-50",
              )}
            >
              <span
                aria-hidden
                className="size-2.5 flex-none rounded-full"
                style={{
                  background: coloured
                    ? groupColour(group.hue)
                    : "hsl(var(--text-tertiary))",
                }}
              />
              <span className="min-w-0 flex-1 truncate">{group.name}</span>
              <span className="flex-none tabular-nums text-text-tertiary">
                {group.size}
              </span>
            </button>
          );
        })}
        {isolated && (
          <button
            type="button"
            onClick={() => onIsolate(null)}
            className="mt-1 rounded px-1.5 py-1 text-left text-text-tertiary hover:bg-muted hover:text-text-primary"
          >
            Show every project
          </button>
        )}
      </div>
    </div>
  );
}

const KINDS: { kind: GraphNodeKind; name: string }[] = [
  { kind: "rule", name: KM_NAMES.instructions },
  { kind: "note", name: KM_NAMES.memory },
  { kind: "skill", name: "Skills" },
  { kind: "file", name: "Rules files" },
  { kind: "index", name: "MEMORY.md" },
  { kind: "plugin", name: "Plugins" },
];

/** How each kind of dot looks, as the canvas draws it, in grey. */
function KindGlyph({ kind }: { kind: GraphNodeKind }): React.ReactElement {
  const ink = "hsl(var(--text-secondary))";
  return (
    <svg aria-hidden width="12" height="12" className="flex-none">
      {kind === "skill" ? (
        <path d="M6 2.5 9.5 6 6 9.5 2.5 6Z" fill={ink} />
      ) : kind === "file" || kind === "index" || kind === "plugin" ? (
        <circle
          cx="6"
          cy="6"
          r="3.4"
          fill="none"
          stroke={ink}
          strokeWidth="1.3"
        />
      ) : (
        <circle
          cx="6"
          cy="6"
          r="2.8"
          fill={ink}
          opacity={kind === "note" ? 0.6 : 1}
        />
      )}
    </svg>
  );
}

/** Each kind of dot and how many are drawn. */
function KindKey({ graph }: { graph: RuleGraph }): React.ReactElement {
  const counts = new Map<GraphNodeKind, number>();
  for (const node of graph.nodes)
    counts.set(node.kind, (counts.get(node.kind) ?? 0) + 1);
  return (
    <ul
      aria-label="Kinds"
      className="flex flex-col gap-1 px-1.5 text-text-tertiary"
    >
      {KINDS.filter(({ kind }) => (counts.get(kind) ?? 0) > 0).map(
        ({ kind, name }) => (
          <li key={kind} className="flex items-center gap-2">
            <KindGlyph kind={kind} />
            <span className="min-w-0 flex-1 truncate">{name}</span>
            <span className="tabular-nums">
              {(counts.get(kind) ?? 0).toLocaleString()}
            </span>
          </li>
        ),
      )}
    </ul>
  );
}

/** What each kind of line means. */
function LineKey(): React.ReactElement {
  const rows: { name: string; stroke: string; dash?: string }[] = [
    { name: "Same rule in two places", stroke: "hsl(var(--text-tertiary))" },
    { name: "Two rules disagree", stroke: "hsl(var(--status-warning))" },
    {
      name: "Read through an import",
      stroke: "hsl(var(--text-tertiary))",
      dash: "3 2",
    },
  ];
  return (
    <ul
      aria-label="Lines"
      className="mt-2 flex flex-col gap-1 border-t border-border px-1.5 pt-2 text-text-tertiary"
    >
      {rows.map((row) => (
        <li key={row.name} className="flex items-center gap-2">
          <svg aria-hidden width="14" height="6" className="flex-none">
            <line
              x1="0"
              y1="3"
              x2="14"
              y2="3"
              stroke={row.stroke}
              strokeWidth="1.5"
              strokeDasharray={row.dash}
            />
          </svg>
          {row.name}
        </li>
      ))}
    </ul>
  );
}

/** What the graph shows, as Obsidian's display settings. */
function GraphSettingsButton({
  settings,
  onSettings,
  linkStrength,
  onLinkStrength,
  colourByProject,
  onColourByProject,
  children,
}: {
  settings: GraphSettings;
  onSettings: (next: GraphSettings) => void;
  linkStrength: number;
  onLinkStrength: (next: number) => void;
  colourByProject: boolean;
  onColourByProject: (next: boolean) => void;
  /** The keys and the project list, kept off the graph itself. */
  children?: React.ReactNode;
}): React.ReactElement {
  const row = (key: keyof GraphSettings, label: string): React.ReactElement => (
    <label className="flex items-center justify-between gap-3 py-1 text-sm text-text-secondary">
      {label}
      <Switch
        checked={settings[key]}
        onCheckedChange={(checked) =>
          onSettings({ ...settings, [key]: checked })
        }
        aria-label={label}
      />
    </label>
  );
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="icon"
          aria-label="Graph settings"
          className="size-8 bg-background/90"
        >
          <Settings2 className="size-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="max-h-[min(80vh,640px)] w-64 overflow-y-auto"
      >
        <p className="mb-2 text-xs font-medium text-text-tertiary">Show</p>
        {row("notes", KM_NAMES.memory)}
        {row("skills", "Skills")}
        {row("orphans", "Dots with no lines")}
        <div className="flex items-center justify-between gap-3 py-1 text-sm text-text-secondary">
          <span id="graph-colour-by-project">Colour by project</span>
          <Switch
            aria-labelledby="graph-colour-by-project"
            checked={colourByProject}
            onCheckedChange={onColourByProject}
          />
        </div>
        <p className="mb-2 mt-4 text-xs font-medium text-text-tertiary">
          How hard lines pull
        </p>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={linkStrength}
          aria-label="How hard lines pull"
          onChange={(event) => onLinkStrength(Number(event.target.value))}
          className="w-full accent-[hsl(var(--text-secondary))]"
        />
        <div className="mt-3 border-t border-border pt-2 text-xs">
          {children}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** The rule pane's small graph: the dot and its neighbours. */
export function LocalRuleGraph({
  graph,
  nodeId,
  onOpenRule,
}: {
  graph: RuleGraph;
  nodeId: string;
  onOpenRule: (id: string) => void;
}): React.ReactElement | null {
  const local = useMemo(() => localGraph(graph, nodeId), [graph, nodeId]);
  if (!local.nodes.some((node) => node.id === nodeId)) return null;
  return (
    <div className="mb-4 h-44 overflow-hidden rounded-lg border border-border bg-background">
      <RuleGraphCanvas
        graph={local}
        selected={nodeId}
        matches={EMPTY}
        compact
        onPickNode={(node) => {
          if (node && node.kind !== "project" && node.id !== nodeId)
            onOpenRule(node.id);
        }}
        label={`This rule and the ${local.nodes.length - 1} next to it`}
      />
    </div>
  );
}

const EMPTY: ReadonlySet<string> = new Set();
