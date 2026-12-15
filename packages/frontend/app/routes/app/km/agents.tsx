/**
 * `/agents` and `/agents/:agentId`: each agent, what it gets and where it
 * gets no rules. One agent's page is the project page turned around: the
 * rules it reads, one line on where it misses some, one action ("Give it
 * what it misses"), and a strip of places (a click shows what it misses
 * there) over the same rules table and detail pane.
 */
import { Bot, ChevronRight, Folder, Globe } from "lucide-react";
import { Link, useParams, useSearchParams } from "react-router";

import { AgentLogo } from "@/components/km/agent-logo";
import { useSkills } from "@/components/km/api";
import {
  FrameHead,
  LookAt,
  namesList,
  NoteLink,
  type StripItem,
} from "@/components/km/frame-head";
import { EVERYWHERE } from "@/components/km/manager";
import { McpServersSection } from "@/components/km/mcp-servers-section";
import { AGENTS } from "@/components/km/model";
import { KM_FOCUS, Loading, PageBar } from "@/components/km/parts";
import { needsPath, skillsPath } from "@/components/km/paths";
import { StateMark, plural, usedLine } from "@/components/km/setup/parts";
import type { SetupRow } from "@/components/km/setup/setup-model";
import { useFoundAgents } from "@/components/km/summary";
import {
  agentClear,
  agentFindings,
  agentPath,
  agentView,
  loudestGap,
  isAgentId,
  reachOf,
  skillSpread,
  agentLine,
  WHERE_PATHS,
  type AgentView,
  type SkillSpread,
} from "@/components/km/where";
import { useWhereData } from "@/components/km/where-data";
import { WhereEmpty, WherePage } from "@/components/km/where-parts";
import { LoadError } from "@/components/shared/load-error";
import { Button } from "@/components/ui/button";
import type { AgentId, Finding } from "@/lib/api/knowledge-contract";
import { thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";
import { FramedRules } from "@/routes/app/km/knowledge";

export function meta(): { title: string }[] {
  return [{ title: "Agents | Harbor" }];
}

const TITLE = "Agents";

function AgentList({
  rows,
  agents,
  sessions,
}: {
  rows: readonly SetupRow[];
  agents: readonly AgentId[];
  sessions: Partial<Record<AgentId, number>> | null;
}): React.ReactElement {
  return (
    <>
      <PageBar title={TITLE} />
      <WherePage>
        {/* The bar names the page, as on Projects and History: no second
            title, one line that leads with the answer. */}
        <h1 className="sr-only">{TITLE}</h1>
        <p className="-mt-2 mb-3 max-w-[72ch] text-xs leading-5 text-text-secondary">
          {agentsIntro(rows, agents)}
        </p>
        {agents.length === 0 ? (
          <WhereEmpty
            icon={Bot}
            title="No agents found yet"
            description={`Harbor looks for Claude Code, Codex, Cursor and Copilot when it reads ${thisComputer()}.`}
          />
        ) : (
          <ul
            aria-label="Agents"
            className="-mx-6 divide-y divide-border/70 border-y border-border"
          >
            {agents.map((agent) => {
              const view = agentView(rows, agent);
              const clear = agentClear(view);
              const used = usedLine(sessions ? (sessions[agent] ?? 0) : null);
              return (
                <li key={agent}>
                  <Link
                    to={agentPath(agent)}
                    className={cn(
                      "flex items-center gap-4 px-8 py-3 transition-colors hover:bg-accent/40",
                      KM_FOCUS,
                    )}
                  >
                    <AgentLogo id={agent} size={20} />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-text-primary">
                        {AGENTS[agent].name}
                      </p>
                      <p className="mt-1 flex items-center gap-1.5 text-xs text-text-secondary">
                        <StateMark
                          state={clear ? "clear" : "missing"}
                          className="size-3.5"
                        />
                        <span className="truncate">{agentLine(view)}</span>
                      </p>
                    </div>
                    <span className="hidden flex-none text-xs tabular-nums text-text-tertiary md:block">
                      {used ?? ""}
                    </span>
                    <ChevronRight
                      aria-hidden
                      className="size-4 flex-none text-text-tertiary"
                    />
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
        <McpServersSection />
      </WherePage>
    </>
  );
}

/** The list's one line: how many agents miss rules, then what to do. */
export function agentsIntro(
  rows: readonly SetupRow[],
  agents: readonly AgentId[],
): string {
  if (agents.length === 0) {
    return `The AI coding agents Harbor finds on ${thisComputer()} show up here.`;
  }
  const missing = agents.filter((a) => !agentClear(agentView(rows, a))).length;
  if (missing === 0)
    return `Every agent on ${thisComputer()} reads all your rules.`;
  const who =
    missing === agents.length
      ? `All ${plural(agents.length, "agent")} miss`
      : `${missing} of ${plural(agents.length, "agent")} ${missing === 1 ? "misses" : "miss"}`;
  return `${who} some of your rules. Open one to see where.`;
}

/**
 * "Claude Code reads 139 rules. It misses 14 in myhealth and 3 in harbor."
 */
export function agentHeadLine(view: AgentView): string {
  const name = AGENTS[view.agent].name;
  const head = `${name} reads ${plural(view.rules, "rule")}.`;
  const places = view.everywhere
    ? [view.everywhere, ...view.projects]
    : view.projects;
  const misses = places
    .filter((place) => (place.cell.gap?.missed ?? 0) > 0)
    .sort((a, b) => (b.cell.gap?.missed ?? 0) - (a.cell.gap?.missed ?? 0))
    .map((place) => `${place.cell.gap?.missed ?? 0} in ${place.row.name}`);
  if (misses.length === 0) return `${head} It misses none of your rules.`;
  const shown =
    misses.length > 3
      ? [...misses.slice(0, 3), `${misses.length - 3} more projects`]
      : misses;
  return `${head} It misses ${namesList(shown)}.`;
}

/** The address with one place's misses showing, or none. */
function placeSearch(params: URLSearchParams, place: string | null): string {
  const next = new URLSearchParams(params);
  next.delete("item");
  if (place) next.set("in", place);
  else next.delete("in");
  const query = next.toString();
  return query ? `?${query}` : "?";
}

function AgentDetail({
  view,
  spread,
  findings,
  sessions,
}: {
  view: AgentView;
  spread: SkillSpread | null;
  findings: readonly Finding[];
  sessions: number | null;
}): React.ReactElement {
  const [searchParams] = useSearchParams();
  const name = AGENTS[view.agent].name;
  // All projects first, then each project.
  const places = view.everywhere
    ? [view.everywhere, ...view.projects]
    : view.projects;
  const loud = loudestGap(places, { [view.agent]: sessions ?? 0 });
  const inPlace = places.find(
    (place) => place.row.id === searchParams.get("in"),
  )?.row.id;
  const strip: StripItem[] = places.map((place) => ({
    key: place.row.id,
    icon:
      place.row.id === EVERYWHERE ? (
        <Globe aria-hidden className="size-4 text-text-tertiary" />
      ) : (
        <Folder aria-hidden className="size-4 text-text-tertiary" />
      ),
    name: place.row.name,
    reads: place.cell.rules,
    misses: place.cell.gap?.missed ?? 0,
    empty: reachOf(place.cell) === "empty",
    why: place.cell.gap?.reason,
    on: place.row.id === inPlace,
    to: placeSearch(
      searchParams,
      place.row.id === inPlace || !place.cell.gap ? null : place.row.id,
    ),
  }));
  // The one action: its loudest gap's card in Needs you, or the rules it
  // misses there, where they can be picked and given.
  const loudGap = loud?.cell.gap;
  const action = loudGap ? (
    loudGap.findingId ? (
      <Button
        asChild
        size="sm"
        className="h-8 rounded-lg px-3 text-xs font-medium"
      >
        <Link to={needsPath(loudGap.findingId)}>
          Give {name} what it misses
        </Link>
      </Button>
    ) : loud.row.id !== inPlace ? (
      <Button
        asChild
        size="sm"
        className="h-8 rounded-lg px-3 text-xs font-medium"
      >
        <Link to={placeSearch(searchParams, loud.row.id)} replace>
          Show what {name} misses in {loud.row.name}
        </Link>
      </Button>
    ) : undefined
  ) : undefined;
  const used = usedLine(sessions);
  const note = (
    <p className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <LookAt findings={findings} />
      {used && <span>{used}</span>}
      {spread && spread.total > 0 && (
        <NoteLink to={skillsPath({ agent: view.agent })}>
          {plural(spread.total, "skill")}
        </NoteLink>
      )}
    </p>
  );
  return (
    <FramedRules
      frame={{
        title: name,
        view: inPlace
          ? { by: "missing", id: view.agent, repoId: inPlace }
          : { by: "agent", id: view.agent },
        head: (
          <FrameHead
            title={name}
            line={agentHeadLine(view)}
            action={action}
            note={note}
            label={`Where ${name} gets rules`}
            strip={strip}
          />
        ),
      }}
    />
  );
}

export default function AgentsRoute(): React.ReactElement {
  const { agentId } = useParams();
  const data = useWhereData();
  const found = useFoundAgents();
  const skills = useSkills();
  const agent = isAgentId(agentId) ? agentId : null;
  const sessions = found.sessions?.byAgent ?? null;
  // The trail's last crumb: the agent's own name ("Claude Code"), never its id.
  const label = agent ? AGENTS[agent].name : (agentId ?? TITLE);

  if (data.error) {
    return (
      <>
        <PageBar title={label} />
        <div className="p-10">
          <LoadError what="your agents" onRetry={data.retry} />
        </div>
      </>
    );
  }
  if (!data.ready) {
    return (
      <>
        <PageBar title={label} />
        <Loading what="your agents" />
      </>
    );
  }
  if (agentId && (!agent || !found.agents.includes(agent))) {
    return (
      <>
        <PageBar title={label} />
        <WherePage>
          <WhereEmpty
            icon={Bot}
            title={
              agent
                ? `${AGENTS[agent].name} wasn't found on ${thisComputer()}`
                : "Harbor doesn't know this agent"
            }
            description={`Harbor shows an agent once the last scan of ${thisComputer()} found it.`}
            action={
              <Button asChild variant="outline" size="sm">
                <Link to={WHERE_PATHS.agents}>See every agent</Link>
              </Button>
            }
          />
        </WherePage>
      </>
    );
  }
  if (!agent) {
    return (
      <AgentList rows={data.rows} agents={found.agents} sessions={sessions} />
    );
  }
  return (
    <AgentDetail
      view={agentView(data.rows, agent)}
      spread={skills.data ? skillSpread(skills.data, agent) : null}
      findings={agentFindings(data.open, agent)}
      sessions={sessions ? (sessions[agent] ?? 0) : null}
    />
  );
}
