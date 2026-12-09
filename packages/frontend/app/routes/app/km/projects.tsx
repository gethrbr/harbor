/**
 * `/projects` and `/projects/:repoId`: each repo, and who reads what there.
 * The list says, per project, which agents read rules there and which miss
 * them. One project's page is its Instructions table: one line saying which
 * agents miss how many rules here, the one action, a strip of the agents
 * (a click shows what one misses), and the same rules table and detail pane.
 * Each says whether Harbor is on there; a project where it is off offers
 * Turn Harbor on (`harbor bind`, through the Harbor app).
 */

import { ChevronRight, FolderGit2, FolderSearch } from "lucide-react";
import { Link, useParams, useSearchParams } from "react-router";

import { AgentLogo } from "@/components/km/agent-logo";
import { AgentLogos } from "@/components/km/agent-logos";
import { useSummary } from "@/components/km/api";
import {
  AddProjectButton,
  ConnectButton,
  ConnectionMark,
  connectedById,
  HARBOR_ON_ADDS,
  useConnected,
} from "@/components/km/connect-project";
import {
  FrameHead,
  LookAt,
  namesList,
  NoteLink,
  type StripItem,
} from "@/components/km/frame-head";
import { SortHead, sortRows, useListSort } from "@/components/km/list-sort";
import { AGENTS } from "@/components/km/model";
import { KM_FOCUS, Loading, PageBar } from "@/components/km/parts";
import { KM_NAMES, kmMany, placePath, skillsPath } from "@/components/km/paths";
import { ProjectMenu } from "@/components/km/project-menu";
import { StateMark, plural, usedLine } from "@/components/km/setup/parts";
import type { SetupRow } from "@/components/km/setup/setup-model";
import { useFoundAgents } from "@/components/km/summary";
import {
  findingsIn,
  loudestGap,
  projectPath,
  projectSummaries,
  projectGapLine,
  reachOf,
  WHERE_PATHS,
  type ProjectSummary,
} from "@/components/km/where";
import { useWhereData } from "@/components/km/where-data";
import { FixButton, WhereEmpty, WherePage } from "@/components/km/where-parts";
import { LoadError } from "@/components/shared/load-error";
import { Button } from "@/components/ui/button";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";
import { FramedRules } from "@/routes/app/km/knowledge";

export function meta(): { title: string }[] {
  return [{ title: "Projects | Harbor" }];
}

const TITLE = "Projects";

/**
 * The landing mock's table (AppShot `as__rows li`): Project, Agents (each
 * agent's logo, faded where it misses rules here), Rules, Used.
 */
const PROJECT_GRID =
  "grid grid-cols-[minmax(0,1fr)_84px_110px_200px_16px] items-center gap-4 px-8";

function ProjectRow({
  project,
  connected,
  agents,
}: {
  project: ProjectSummary;
  /** Undefined when the scan does not say. */
  connected: boolean | undefined;
  agents: readonly AgentId[];
}): React.ReactElement {
  const gap = projectGapLine(project);
  // Every agent's chats here together.
  const used = usedLine(project.uses);
  const missing = new Set([...project.blind, ...project.partial]);
  const full = agents.filter((id) => !missing.has(id));
  return (
    // Right-click, or the "..." on hover where the chevron sits: Open, Show
    // in Finder, Remove from Harbor (`project-menu.tsx`).
    <ProjectMenu
      project={{ id: project.id, name: project.name, connected }}
      buttonClassName="absolute right-[20px] top-1/2 -translate-y-1/2"
    >
      {(moreButton) => (
        <li className="group/project relative">
          <Link
            to={projectPath(project.id)}
            className={cn(
              PROJECT_GRID,
              "h-[44px] border-b border-border/70 text-[13px] text-text-secondary transition-colors hover:bg-accent/40",
              KM_FOCUS,
            )}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              {/* The name keeps its width; the status line is what gets cut.
                  Both shrinking evenly left "sho..." and "sho..." for
                  shop-api and shop-web (walk, 2026-12-09). */}
              <span
                className="max-w-[60%] flex-none truncate text-text-primary"
                title={project.name}
              >
                {project.name}
              </span>
              <span className="flex flex-none items-center">
                <ConnectionMark connected={connected} />
              </span>
              {/* What is missing here, in words: the one status on the row. */}
              {project.rules === 0 ? (
                <span className="truncate text-text-tertiary">
                  Nothing written for agents here
                </span>
              ) : (
                gap && (
                  <span className="flex min-w-0 items-center gap-1.5 text-text-tertiary">
                    <StateMark state="missing" className="size-3.5" />
                    <span className="truncate" title={gap}>
                      {gap}
                    </span>
                  </span>
                )
              )}
            </span>
            <AgentLogos
              readers={full}
              agents={agents}
              nothing={project.rules === 0}
            />
            <span className="truncate text-right tabular-nums text-text-tertiary">
              {plural(project.rules, "rule")}
              {project.findings > 0 && (
                <span
                  className="text-status-warning"
                  title={`${project.findings} open in ${KM_NAMES.toFix}`}
                >
                  {" "}
                  · {project.findings}
                  <span className="sr-only"> open in {KM_NAMES.toFix}</span>
                </span>
              )}
            </span>
            <span className="truncate text-right tabular-nums text-text-tertiary">
              {used ?? ""}
            </span>
            <ChevronRight
              aria-hidden
              className="size-4 flex-none text-text-tertiary group-hover/project:invisible"
            />
          </Link>
          {moreButton}
        </li>
      )}
    </ProjectMenu>
  );
}

/** The columns the projects sort by; by name is the page's own order. */
const PROJECT_SORTS = ["project", "agents", "rules", "used"] as const;

function ProjectList({
  rows,
  open,
}: {
  rows: readonly SetupRow[];
  open: Parameters<typeof projectSummaries>[1];
}): React.ReactElement {
  const connected = useConnected();
  const { agents } = useFoundAgents();
  const { sort, onSort } = useListSort(PROJECT_SORTS);
  const projects = sortRows(projectSummaries(rows, open), sort, {
    project: (p) => p.name,
    agents: (p) => {
      const missing = new Set([...p.blind, ...p.partial]);
      return agents.filter((id) => !missing.has(id)).length;
    },
    rules: (p) => p.rules,
    used: (p) => p.uses,
  });
  const withGaps = projects.filter(
    (p) => p.blind.length > 0 || p.partial.length > 0,
  ).length;
  return (
    <>
      <PageBar title={TITLE} actions={<AddProjectButton />} />
      <div className="min-h-0 flex-1 overflow-y-auto pb-20">
        <header className="px-8 pb-3 pt-4">
          <h1 className="sr-only">{TITLE}</h1>
          <p className="max-w-[72ch] text-[13px] leading-5 text-text-secondary">
            {/* One line that leads with the answer, then what turning
                Harbor on and Hide do (Roei, 2026-12-07: "what if he doesn't want" to). */}
            {projects.length === 0
              ? "Every folder where your agents work shows up here."
              : withGaps > 0
                ? `In ${plural(withGaps, "project")} an agent misses rules the others read. Turn Harbor on in a project to add ${kmMany("blocked")} and learning there, or hide it to leave it out.`
                : `Every agent reads all the rules in each project. Turn Harbor on in a project to add ${kmMany("blocked")} and learning there, or hide it to leave it out.`}
          </p>
        </header>
        {projects.length === 0 ? (
          <WhereEmpty
            icon={FolderGit2}
            title="No projects yet"
            description="Harbor lists a project once an agent works in it, or once you add it."
          />
        ) : (
          <>
            <div
              role="row"
              className={cn(
                PROJECT_GRID,
                "h-[34px] border-y border-border text-xs text-text-tertiary",
              )}
            >
              <SortHead
                label="Project"
                col="project"
                sort={sort}
                onSort={onSort}
              />
              <SortHead
                label="Agents"
                col="agents"
                sort={sort}
                onSort={onSort}
                first="desc"
              />
              <SortHead
                label="Rules"
                col="rules"
                sort={sort}
                onSort={onSort}
                first="desc"
                align="end"
              />
              <SortHead
                label="Used"
                col="used"
                sort={sort}
                onSort={onSort}
                first="desc"
                align="end"
              />
              <span />
            </div>
            <ul aria-label="Projects">
              {projects.map((project) => (
                <ProjectRow
                  key={project.id}
                  project={project}
                  connected={connected?.get(project.id)}
                  agents={agents}
                />
              ))}
            </ul>
          </>
        )}
      </div>
    </>
  );
}

/** The address with only this agent's misses showing, or with none. */
function missingSearch(params: URLSearchParams, agent: AgentId | null): string {
  const next = new URLSearchParams(params);
  next.delete("item");
  if (agent) next.set("missing", agent);
  else next.delete("missing");
  const query = next.toString();
  return query ? `?${query}` : "?";
}

/**
 * "19 rules here. Codex and Copilot miss 5, Claude Code misses 14." Agents
 * that miss the same number share a clause; the most missed comes last.
 */
export function projectLine(row: SetupRow): string {
  if (row.rules === 0) return "Nothing is written here for agents to read.";
  const byMissed = new Map<number, string[]>();
  for (const cell of row.cells) {
    const missed = cell.gap?.missed ?? 0;
    if (missed === 0) continue;
    byMissed.set(missed, [
      ...(byMissed.get(missed) ?? []),
      AGENTS[cell.agent].name,
    ]);
  }
  const head = `${plural(row.rules, "rule")} here.`;
  if (byMissed.size === 0) return `${head} Every agent reads all of them.`;
  const clauses = [...byMissed.entries()]
    .sort(([a], [b]) => a - b)
    .map(
      ([missed, names]) =>
        `${namesList(names)} ${names.length === 1 ? "misses" : "miss"} ${missed}`,
    );
  return `${head} ${clauses.join(", ")}.`;
}

function ProjectDetail({
  row,
  open,
  usageAll,
}: {
  row: SetupRow;
  open: Parameters<typeof findingsIn>[0];
  usageAll: Parameters<typeof loudestGap>[1];
}): React.ReactElement {
  const [searchParams] = useSearchParams();
  const findings = findingsIn(open, row.id);
  const summary = useSummary();
  const connected = connectedById(summary.data?.repos)?.get(row.id);
  const notConnected = connected === false;
  const loud = loudestGap(
    row.cells.map((cell) => ({ row, cell })),
    usageAll,
  );
  const missing = row.cells.find(
    (cell) => cell.agent === searchParams.get("missing"),
  )?.agent;
  const strip: StripItem[] = row.cells.map((cell) => ({
    key: cell.agent,
    icon: <AgentLogo id={cell.agent} size={16} />,
    name: AGENTS[cell.agent].name,
    reads: cell.rules,
    misses: cell.gap?.missed ?? 0,
    empty: reachOf(cell) === "empty",
    why: cell.gap?.reason,
    on: cell.agent === missing,
    to: missingSearch(
      searchParams,
      cell.agent === missing || !cell.gap ? null : cell.agent,
    ),
  }));
  // The one action: the loudest gap's card in Needs you, or its rules here,
  // where they can be picked and given.
  const action = loud?.cell.gap?.findingId ? (
    <FixButton cell={loud.cell} primary />
  ) : loud?.cell.gap && missing !== loud.cell.agent ? (
    <Button
      asChild
      size="sm"
      className="h-8 rounded-lg px-3 text-[13px] font-medium"
    >
      <Link to={missingSearch(searchParams, loud.cell.agent)} replace>
        Show the {plural(loud.cell.gap.missed, "rule")}{" "}
        {AGENTS[loud.cell.agent].name} misses
      </Link>
    </Button>
  ) : undefined;
  const extras: { label: string; to: string }[] = [];
  if (row.notes > 0) {
    extras.push({
      label: plural(row.notes, "memory", "memories"),
      to: placePath(row.id, "notes"),
    });
  }
  if (row.skills > 0) {
    extras.push({
      label: plural(row.skills, "skill"),
      to: skillsPath({ repoId: row.id }),
    });
  }
  const note =
    findings.length > 0 || notConnected || extras.length > 0 ? (
      <p className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <LookAt findings={findings} />
        {notConnected && <span>Harbor off. {HARBOR_ON_ADDS}</span>}
        {extras.map((extra) => (
          <NoteLink key={extra.label} to={extra.to}>
            {extra.label}
          </NoteLink>
        ))}
      </p>
    ) : undefined;
  return (
    <FramedRules
      frame={{
        title: row.name,
        view: missing
          ? { by: "missing", id: missing, repoId: row.id }
          : { by: "repo", id: row.id },
        actions: (
          <>
            <ConnectionMark connected={connected} className="mr-1" />
            {connected === false && <ConnectButton repoId={row.id} />}
          </>
        ),
        head: (
          <FrameHead
            title={row.name}
            line={projectLine(row)}
            action={action}
            note={note}
            label="Agents here"
            strip={strip}
          />
        ),
      }}
    />
  );
}

export default function ProjectsRoute(): React.ReactElement {
  const { repoId } = useParams();
  const data = useWhereData();
  const row = repoId ? data.rows.find((r) => r.id === repoId) : undefined;
  // The trail's last crumb: the project's own name, never a title-cased id.
  const label = repoId ? (row?.name ?? repoId) : TITLE;

  if (data.error) {
    return (
      <>
        <PageBar title={label} />
        <div className="p-10">
          <LoadError what="your projects" onRetry={data.retry} />
        </div>
      </>
    );
  }
  if (!data.ready) {
    return (
      <>
        <PageBar title={label} />
        <Loading
          what="your projects"
          cols="grid-cols-[minmax(0,1fr)_84px_110px_200px_16px]"
          toolbar={false}
        />
      </>
    );
  }
  if (repoId && !row) {
    return (
      <>
        <PageBar title={label} />
        <WherePage>
          <WhereEmpty
            icon={FolderSearch}
            title="Harbor doesn't know this project"
            description={`It may have moved, or the last scan of ${thisComputer()} did not reach it.`}
            action={
              <Button asChild variant="outline" size="sm">
                <Link to={WHERE_PATHS.projects}>See every project</Link>
              </Button>
            }
          />
        </WherePage>
      </>
    );
  }
  return row ? (
    <ProjectDetail row={row} open={data.open} usageAll={data.usageAll} />
  ) : (
    <ProjectList rows={data.rows} open={data.open} />
  );
}
