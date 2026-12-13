/**
 * `/coverage`: Who gets what (KNOWLEDGE_UI_RESEARCH_PLAN, section 2). The
 * rules files and the skills down the side, the agents across, each cell
 * "Reads it" or "Misses it", with only the rows that differ shown first. It is a
 * view of `harbor instructions list <agent>` and `harbor skills list <agent>`:
 * an agent's column header shows what that agent reads, and a "Misses it" cell
 * opens the rules that agent misses in Knowledge, where they can be given
 * (`harbor instructions give <id> to <agent>|everyone`). The sidebar's
 * project picker narrows it.
 */
import { useMemo, useState } from "react";

import { Users } from "lucide-react";
import { Link, useLocation, useSearchParams } from "react-router";

import { AgentLogo } from "@/components/km/agent-logo";
import { useKnowledgeItems, useSkills } from "@/components/km/api";
import { EmptyState } from "@/components/km/empty-state";
import { SortHead, sortRows, useListSort } from "@/components/km/list-sort";
import { AGENTS, fileInProject, reposOf } from "@/components/km/model";
import {
  LIST_GRID,
  LIST_ROW,
  LIST_ROW_TITLE,
  PAGE_GUTTER,
  PageNote,
  PageScroll,
  PageToolbar,
} from "@/components/km/page-frame";
import { KM_FOCUS, Loading, PageBar } from "@/components/km/parts";
import { ALL_PROJECTS, KM_NAMES, missingPath } from "@/components/km/paths";
import { PROJECT_PARAM, withProject } from "@/components/km/picked-project";
import { useFoundAgents } from "@/components/km/summary";
import { harborCommand, TerminalLine } from "@/components/km/terminal-line";
import {
  differs,
  HARBOR_ROW,
  type ReachRow,
  ruleFileRows,
  ruleReach,
  skillRowName,
  skillRows,
} from "@/components/km/who-gets-what";
import { LoadError } from "@/components/shared/load-error";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

export function meta(): { title: string }[] {
  return [{ title: `${KM_NAMES.coverage} | Harbor` }];
}

type By = "rules" | "skills";

const BY_LABEL: Record<By, string> = { rules: "Rules files", skills: "Skills" };
const BY_KEYS: readonly By[] = ["rules", "skills"];

/** The id that ties the "Only rows that differ" box to its label. */
const DIFF_ONLY_ID = "coverage-diff-only";

/**
 * The list's columns: the file, then one column per agent. The file column
 * holds a path like `.github/copilot-instructions.md` whole (15rem); each
 * agent column holds its logo and a "Misses it" badge (5.5rem), its name
 * truncating in the header with the full name on hover. In a window too
 * narrow for all of them (the app's minimum is 900px) the list scrolls
 * sideways rather than cutting file names short.
 */
function columnsFor(agentCount: number): React.CSSProperties {
  return {
    gridTemplateColumns: `minmax(15rem,1fr) repeat(${agentCount}, minmax(5.5rem,7rem))`,
  };
}

/** The list's own minimum: every column's minimum, the 1rem gaps and the 1rem sides. */
function tableMinWidth(agentCount: number): string {
  return `calc(15rem + ${agentCount} * 5.5rem + ${agentCount} * 1rem + 2rem)`;
}

/** "44 rules", "1 skill": what a row holds. */
function countLabel(by: By, count: number): string {
  const one = by === "rules" ? "rule" : "skill";
  return `${count} ${count === 1 ? one : `${one}s`}`;
}

/** One agent's answer for one row: reads it, or misses it with the way to fix it. */
function ReachCell({
  by,
  reads,
  agent,
  fixPath,
}: {
  by: By;
  reads: boolean;
  agent: AgentId;
  /** Where the rules this agent misses can be given to it. */
  fixPath: string;
}): React.ReactElement {
  if (reads) {
    return (
      <span className="text-text-tertiary">
        {by === "rules" ? "Reads it" : "Has it"}
      </span>
    );
  }
  if (by === "skills") {
    return <span className="text-text-tertiary">{"Doesn't have it"}</span>;
  }
  return (
    <Link
      to={fixPath}
      title={`See the rules ${AGENTS[agent].name} misses here, and give them`}
      // The words in ink, no chip or dot: a column of amber marks read as
      // a wall of warnings.
      className={cn(
        "inline-flex h-6 items-center whitespace-nowrap rounded-md px-1.5 -mx-1.5 text-text-primary transition-colors duration-fast hover:bg-accent",
        KM_FOCUS,
      )}
    >
      Misses it
    </Link>
  );
}

/** The agent the page shows, from `?agent=`. */
function agentIn(
  params: URLSearchParams,
  agents: readonly AgentId[],
): AgentId | null {
  return agents.find((id) => id === params.get("agent")) ?? null;
}

/** The name column sorts; the agents' heads pick an agent instead. */
const COVERAGE_SORTS = ["name"] as const;

export default function CoverageRoute(): React.ReactElement {
  const items = useKnowledgeItems();
  const skills = useSkills();
  const { agents } = useFoundAgents();
  const [params, setParams] = useSearchParams();
  const { search } = useLocation();
  const [diffOnly, setDiffOnly] = useState(true);
  const by: By = params.get("by") === "skills" ? "skills" : "rules";
  const project = params.get(PROJECT_PARAM);
  const focus = agentIn(params, agents);
  const { sort, onSort } = useListSort(COVERAGE_SORTS);

  const set = (key: string, value: string | null): void => {
    const next = new URLSearchParams(params);
    if (value === null) next.delete(key);
    else next.set(key, value);
    setParams(next, { replace: true });
  };

  const rows = useMemo((): ReachRow[] => {
    if (by === "skills") return skillRows(skills.data ?? [], agents, project);
    return ruleFileRows(items.data ?? [], agents, project);
  }, [by, items.data, skills.data, agents, project]);
  const reach = useMemo(
    () => ruleReach(items.data ?? [], agents, project),
    [items.data, agents, project],
  );
  const repoIds = useMemo(() => reposOf(items.data ?? []), [items.data]);

  const loading = by === "skills" ? skills : items;
  if (loading.isError) {
    return (
      <>
        <PageBar title={KM_NAMES.coverage} />
        <div className="px-6 pt-4">
          <LoadError
            what="what your agents get"
            retrying={loading.isFetching}
            onRetry={() => void loading.refetch()}
          />
        </div>
      </>
    );
  }
  if (!loading.data) {
    return (
      <>
        <PageBar title={KM_NAMES.coverage} />
        <Loading what="what your agents get" />
      </>
    );
  }

  const shown = focus
    ? rows.filter((r) => r.readers.includes(focus))
    : diffOnly
      ? rows.filter((r) => differs(r, agents))
      : rows;
  const hidden = rows.length - shown.length;
  const where = project ? ` in ${project}` : "";
  const noun = by === "rules" ? "rules files" : "skills";

  const answer = focus
    ? by === "rules"
      ? `${AGENTS[focus].name} reads rules from ${shown.length} ${shown.length === 1 ? "file" : "files"}${where}: ${reach.byAgent.get(focus) ?? 0} of ${reach.total} rules.`
      : `${AGENTS[focus].name} has ${shown.length} of ${rows.length} skills${where}.`
    : by === "rules"
      ? `${agents.map((id) => `${AGENTS[id].name} gets ${reach.byAgent.get(id) ?? 0}`).join(", ")} of ${reach.total} rules${where}.`
      : `${rows.length} skills${where}, and which agents have each.`;
  // A placeholder stays as typed: quoting it would read "'<agent>'".
  const command = `${harborCommand(by === "rules" ? "instructions" : "skills", "list")} ${focus ?? "<agent>"}`;

  const columns = columnsFor(agents.length);
  const rowName = (row: ReachRow): string => {
    if (by === "skills") return skillRowName(row.key);
    return row.key === HARBOR_ROW
      ? KM_NAMES.learnings
      : fileInProject(row.key, repoIds);
  };

  return (
    <>
      <PageBar title={KM_NAMES.coverage} />
      <PageToolbar className="gap-3">
        <Tabs
          value={by}
          onValueChange={(value) =>
            set("by", value === "skills" ? value : null)
          }
        >
          <TabsList aria-label="Show" className="h-8 p-0.5">
            {BY_KEYS.map((key) => (
              <TabsTrigger key={key} value={key} className="h-7 px-2 text-xs">
                {BY_LABEL[key]}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {focus ? (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-text-secondary"
            onClick={() => set("agent", null)}
          >
            Show every agent
          </Button>
        ) : (
          <div className="flex items-center gap-2">
            <Checkbox
              id={DIFF_ONLY_ID}
              checked={diffOnly}
              onCheckedChange={(checked) => setDiffOnly(checked === true)}
            />
            <Label
              htmlFor={DIFF_ONLY_ID}
              className="text-xs font-normal text-text-secondary"
            >
              Only rows that differ
            </Label>
          </div>
        )}
        {!focus && diffOnly && hidden > 0 && (
          <span className="truncate text-xs text-text-tertiary">
            {hidden} {hidden === 1 ? "row" : "rows"} every agent gets{" "}
            {hidden === 1 ? "is" : "are"} hidden
          </span>
        )}
      </PageToolbar>
      <PageNote>
        <span className="text-text-primary">{answer}</span>{" "}
        {!focus && (
          <span className="text-text-tertiary">
            Click an agent to see what it reads.
          </span>
        )}
      </PageNote>
      <PageScroll className="overflow-x-auto">
        <h1 className="sr-only">{KM_NAMES.coverage}</h1>
        <div
          role="table"
          aria-label={KM_NAMES.coverage}
          style={{ minWidth: tableMinWidth(agents.length) }}
        >
          {/* The frame's `ListHead` measures, drawn here because these
              column names are buttons: `ListHead` is hidden from screen
              readers, and a button must not be. */}
          <div
            role="row"
            style={columns}
            className={cn(
              LIST_GRID,
              "h-[34px] border-b border-border text-xs text-text-tertiary",
            )}
          >
            <SortHead
              label={by === "rules" ? "File" : "Skill"}
              col="name"
              sort={sort}
              onSort={onSort}
            />
            {agents.map((id) => (
              <span key={id} role="columnheader" className="min-w-0">
                <Button
                  variant="ghost"
                  size="sm"
                  aria-pressed={focus === id}
                  onClick={() => set("agent", focus === id ? null : id)}
                  className={cn(
                    "-ml-1.5 h-auto min-h-7 max-w-full gap-1 px-1.5 py-1 text-left text-xs font-normal leading-tight text-text-tertiary hover:text-text-primary",
                    focus === id && "bg-muted text-text-primary",
                  )}
                >
                  <AgentLogo id={id} size={14} />
                  <span
                    className="min-w-0 truncate whitespace-nowrap"
                    title={AGENTS[id].name}
                  >
                    {AGENTS[id].name}
                  </span>
                </Button>
              </span>
            ))}
          </div>
          {sortRows(shown, sort, { name: rowName }).map((row) => (
            <div
              key={row.key}
              role="row"
              style={columns}
              className={cn(LIST_GRID, LIST_ROW, "h-[52px]")}
            >
              <div role="cell" className="min-w-0">
                <div
                  className={LIST_ROW_TITLE}
                  title={
                    by === "rules" && row.key !== HARBOR_ROW
                      ? row.key
                      : undefined
                  }
                >
                  {rowName(row)}
                </div>
                <div className="truncate text-xs text-text-tertiary">
                  {countLabel(by, row.count)}
                  {!project &&
                    ` · ${row.place === "everywhere" ? ALL_PROJECTS : row.place}`}
                </div>
              </div>
              {agents.map((id) => (
                <span
                  key={id}
                  role="cell"
                  className={cn(
                    "truncate text-xs",
                    focus && focus !== id && "opacity-40",
                  )}
                >
                  <ReachCell
                    by={by}
                    reads={row.readers.includes(id)}
                    agent={id}
                    fixPath={withProject(missingPath(id, row.place), search)}
                  />
                </span>
              ))}
            </div>
          ))}
        </div>
        {shown.length === 0 && (
          <EmptyState
            icon={Users}
            title={
              focus
                ? `${AGENTS[focus].name} reads none of these ${noun}${where}`
                : `Every agent gets the same ${noun}${where}`
            }
            description={
              focus
                ? "Show every agent to see who does."
                : 'Untick "Only rows that differ" to see them all.'
            }
          />
        )}
        <div
          className={cn(
            "flex flex-wrap items-center gap-x-6 gap-y-1 py-3",
            PAGE_GUTTER,
          )}
        >
          <TerminalLine command={command} />
          {by === "rules" && (
            // One footer, one "Also from the terminal:": the second line
            // keeps its label for screen readers only.
            <TerminalLine
              className="[&>span:first-child]:sr-only"
              command={`${harborCommand("instructions", "give")} <id> to ${focus ?? "everyone"}`}
            />
          )}
        </div>
      </PageScroll>
    </>
  );
}
