/**
 * `/fix`: To fix, the app's first screen. One line of numbers, then the
 * things to fix as one list, worst first, with the open one in a pane on the
 * right. Under the list, always open (decided 2026-12-09: it
 * stays visible): for every agent found on this Mac, what it reads in all
 * projects and in each one, and where it misses rules the others get. Which
 * skills are installed where is folded behind one row. `/needs` and
 * `/overview` open this page, keeping their query.
 *
 * Everything here is worked out from what the app already reads: the rules,
 * the skills, the open decisions and the summary (`setup-model.ts`).
 */
import { useCallback, useMemo, useState } from "react";

import { ChevronRight } from "lucide-react";
import { useSearchParams } from "react-router";

import {
  useFindings,
  useKnowledgeItems,
  useSkills,
  useSummary,
} from "@/components/km/api";
import { connectedById } from "@/components/km/connect-project";
import { PAGE_CARD, PAGE_GUTTER } from "@/components/km/page-frame";
import { Loading, PageBar } from "@/components/km/parts";
import { KM_NAMES } from "@/components/km/paths";
import { statusOf, useDecisions } from "@/components/km/session-store";
import { agentFixes } from "@/components/km/setup/agent-cards";
import { AgentStrip } from "@/components/km/setup/agent-strip";
import { CellPane } from "@/components/km/setup/cell-sheet";
import { SetupMatrix } from "@/components/km/setup/setup-matrix";
import {
  agentStatuses,
  installedSkills,
  setupRows,
  type UsageByRepo,
} from "@/components/km/setup/setup-model";
import { SkillsTable } from "@/components/km/setup/skills-table";
import { SidePaneLayout } from "@/components/km/side-pane";
import { useFoundAgents } from "@/components/km/summary";
import { ruleReach } from "@/components/km/who-gets-what";
import { LoadError } from "@/components/shared/load-error";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { useContextInboxCount } from "@/lib/api/context-inbox-count";
import {
  AGENT_IDS,
  type AgentId,
  type KnowledgeSummary,
} from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

import { NeedsYou } from "./needs";

export function meta() {
  return [{ title: `${KM_NAMES.toFix} | Harbor` }];
}

/** Chats per project per agent; absent from an older scan. */
function usageOf(
  sessions: KnowledgeSummary["sessions"] | null,
): UsageByRepo | undefined {
  return sessions?.byRepo;
}

export default function SetupRoute(): React.ReactElement {
  const items = useKnowledgeItems();
  const skills = useSkills();
  const findings = useFindings();
  const summary = useSummary();
  const { agents, sessions, ready } = useFoundAgents();
  const done = useDecisions((s) => s.done);
  const [searchParams, setSearchParams] = useSearchParams();
  const [skillsShown, setSkillsShown] = useState(false);
  const [placesShown, setPlacesShown] = useState(false);
  const learned = useContextInboxCount();

  const repos = summary.data?.repos;
  // Found projects: Harbor reads their files, but is not on there.
  const connected = connectedById(repos);
  const usage = usageOf(sessions);
  const rows = useMemo(
    () =>
      setupRows({
        agents,
        items: items.data ?? [],
        skills: skills.data ?? [],
        findings: findings.data ?? [],
        repos: repos ?? [],
        isOpen: (f) => statusOf(f, done) === "open",
        usage,
        // Chats anywhere count for All projects, whose files every chat reads.
        usageAll: usage ? sessions?.byAgent : undefined,
      }),
    [
      agents,
      items.data,
      skills.data,
      findings.data,
      repos,
      done,
      usage,
      sessions,
    ],
  );
  const statuses = useMemo(() => agentStatuses(rows, agents), [rows, agents]);
  // Each agent's rules counted as Who gets what counts them, so both agree.
  const reach = useMemo(
    () => ruleReach(items.data ?? [], agents, null),
    [items.data, agents],
  );
  const fixes = useMemo(
    () => agentFixes(rows, agents, sessions?.byAgent ?? null),
    [rows, agents, sessions],
  );
  const repoNames = useMemo(
    () => new Map(rows.map((r) => [r.id, r.name])),
    [rows],
  );
  const skillPlaces = useMemo(
    () => installedSkills(skills.data ?? [], agents, repoNames),
    [skills.data, agents, repoNames],
  );

  const openPlace = searchParams.get("place");
  const openAgent = AGENT_IDS.find((id) => id === searchParams.get("agent"));
  const openRow = rows.find((r) => r.id === openPlace) ?? null;
  const openCell = openRow?.cells.find((c) => c.agent === openAgent) ?? null;
  const open = (place: string, agent: AgentId): void => {
    const next = new URLSearchParams(searchParams);
    next.set("place", place);
    next.set("agent", agent);
    setSearchParams(next, { replace: true });
  };
  // Stable, so the open pane keeps its place in the column between renders.
  const close = useCallback((): void => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("place");
        next.delete("agent");
        return next;
      },
      { replace: true },
    );
  }, [setSearchParams]);

  if (items.isError || findings.isError) {
    return (
      <>
        <PageBar title={KM_NAMES.toFix} />
        <div className="p-10">
          <LoadError
            what="your agents' setup"
            onRetry={() => {
              void items.refetch();
              void findings.refetch();
            }}
            retrying={items.isFetching || findings.isFetching}
          />
        </div>
      </>
    );
  }
  if (!items.data || !findings.data || !ready || skills.isPending) {
    return (
      <>
        <PageBar title={KM_NAMES.toFix} />
        <Loading what="your agents' setup" />
      </>
    );
  }

  const gaps = rows.reduce(
    (n, row) => n + row.cells.filter((c) => c.state === "gap").length,
    0,
  );
  // What each agent reads where, under the things to fix: folded, since the
  // strip above says it at a glance and Who gets what says it in full.
  const setup = (
    <div className={cn(PAGE_CARD, "mt-6 overflow-hidden")}>
      <Collapsible open={placesShown} onOpenChange={setPlacesShown}>
        <FoldRow
          open={placesShown}
          hint={gaps > 0 ? `${gaps} gaps` : "No gaps"}
        >
          Place by place
        </FoldRow>
        <CollapsibleContent>
          <p
            className={cn(
              "border-b border-border/70 py-2 text-xs leading-5 text-text-tertiary",
              PAGE_GUTTER,
            )}
          >
            {gaps > 0
              ? "Your rules for all projects first, then each project. An amber mark is a place where that agent misses rules. Click any cell to see its files and how to fix it."
              : "Your rules for all projects first, then each project. Every agent gets every rule. Click any cell to see its files."}
          </p>
          <SetupMatrix
            rows={rows}
            agents={agents}
            onOpen={open}
            connected={connected}
          />
        </CollapsibleContent>
      </Collapsible>
      <Collapsible open={skillsShown} onOpenChange={setSkillsShown}>
        <FoldRow open={skillsShown} last>
          Where your skills are installed
        </FoldRow>
        <CollapsibleContent>
          {skills.isError ? (
            <div className={cn(PAGE_GUTTER, "py-4")}>
              <LoadError
                what="your agents' skills"
                onRetry={() => void skills.refetch()}
                retrying={skills.isFetching}
              />
            </div>
          ) : (
            <SkillsTable places={skillPlaces} agents={agents} />
          )}
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
  return (
    <>
      <PageBar title={KM_NAMES.toFix} />
      {/* The bar names the page; the h1 is for screen readers. */}
      <h1 className="sr-only">{KM_NAMES.toFix}</h1>
      {/* A cell opens in the pane beside the list, as every row does. */}
      <SidePaneLayout>
        <NeedsYou
          findings={findings.data}
          items={items.data}
          agents={agents}
          learned={learned}
          missingAgents={statuses.filter((s) => !s.allClear).length}
          top={
            <AgentStrip
              statuses={statuses}
              reads={reach.byAgent}
              total={reach.total}
              fixes={fixes}
            />
          }
          below={setup}
        />
        {openCell && openRow ? (
          <CellPane
            key={`${openRow.id}:${openCell.agent}`}
            cell={openCell}
            row={openRow}
            onClose={close}
          />
        ) : null}
      </SidePaneLayout>
    </>
  );
}

/**
 * A row that opens what is folded under it: 44px, from the gutter, with the
 * hairline and hover of every other row, and a quiet count on the right.
 */
function FoldRow({
  open,
  hint,
  last = false,
  children,
}: {
  open: boolean;
  hint?: string;
  last?: boolean;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <CollapsibleTrigger asChild>
      <Button
        variant="ghost"
        className={cn(
          "h-11 w-full justify-start gap-2 rounded-none text-[13px] font-normal text-text-secondary hover:bg-accent/40 hover:text-text-primary active:scale-100",
          !last && "border-b border-border/60",
          last && open && "border-b border-border/60",
          PAGE_GUTTER,
        )}
      >
        <ChevronRight
          aria-hidden
          className={cn(
            "size-3.5 flex-none text-text-tertiary transition-transform duration-fast",
            open && "rotate-90",
          )}
        />
        {children}
        {hint && (
          <span className="ml-auto text-xs tabular-nums text-text-tertiary">
            {hint}
          </span>
        )}
      </Button>
    </CollapsibleTrigger>
  );
}
