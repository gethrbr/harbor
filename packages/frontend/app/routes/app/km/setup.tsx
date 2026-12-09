/**
 * `/fix`: To fix, the app's first screen. One line of numbers, then the
 * things to fix as one list, worst first, with the open one in a pane on the
 * right. Under the list, always open (Roei, 2026-12-09: "it should be
 * visible"): for every agent found on this Mac, what it reads in all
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
import { ListGroupHead, PAGE_GUTTER } from "@/components/km/page-frame";
import { Loading, PageBar } from "@/components/km/parts";
import { KM_NAMES } from "@/components/km/paths";
import { statusOf, useDecisions } from "@/components/km/session-store";
import { agentFixes, AgentCards } from "@/components/km/setup/agent-cards";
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
  const learned = useContextInboxCount();

  const repos = summary.data?.repos;
  // Found projects: Harbor reads their files, but is not on there.
  const connected = connectedById(repos);
  const notConnected = useMemo(
    () =>
      new Set(
        (repos ?? []).filter((r) => r.connected === false).map((r) => r.name),
      ),
    [repos],
  );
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
  // What each agent reads where, under the things to fix and always shown:
  // the page's proof of what Harbor sees (Roei, 2026-12-09).
  const setup = (
    <>
      <TableSection
        title="Your agents"
        line="How many rules each agent reads, and where it misses some."
      >
        <AgentCards
          statuses={statuses}
          sessions={sessions?.byAgent ?? null}
          notConnected={notConnected}
          fixes={fixes}
        />
      </TableSection>
      <TableSection
        title="Place by place"
        line={
          gaps > 0
            ? "Your rules for all projects first, then each project. An amber mark is a place where that agent misses rules. Click any cell to see its files and how to fix it."
            : "Your rules for all projects first, then each project. Every agent gets every rule. Click any cell to see its files."
        }
      >
        <SetupMatrix
          rows={rows}
          agents={agents}
          onOpen={open}
          connected={connected}
        />
      </TableSection>
      <Collapsible open={skillsShown} onOpenChange={setSkillsShown}>
        <FoldRow open={skillsShown}>Where your skills are installed</FoldRow>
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
    </>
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
 * A row of the list that opens what is folded under it: 44px, from the
 * gutter, with the hairline and hover of every other row.
 */
function FoldRow({
  open,
  children,
}: {
  open: boolean;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <CollapsibleTrigger asChild>
      <Button
        variant="ghost"
        className={cn(
          "h-[44px] w-full justify-start gap-1.5 rounded-none border-b border-border/70 text-sm font-normal text-text-secondary hover:bg-accent/40 active:scale-100",
          PAGE_GUTTER,
        )}
      >
        <ChevronRight
          aria-hidden
          className={cn(
            "size-4 flex-none transition-transform",
            open && "rotate-90",
          )}
        />
        {children}
      </Button>
    </CollapsibleTrigger>
  );
}

/**
 * A table under the list: its name as a group head, one quiet line on how
 * to read it, then the table edge to edge.
 */
function TableSection({
  title,
  line,
  children,
}: {
  title: string;
  line: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <section aria-label={title}>
      <ListGroupHead as="h2" label={title} />
      <p
        className={cn(
          "border-b border-border/70 py-2 text-xs leading-5 text-text-tertiary",
          PAGE_GUTTER,
        )}
      >
        {line}
      </p>
      {children}
    </section>
  );
}
