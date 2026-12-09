/**
 * `/machines`: This Mac. The agents Harbor found here, whether Harbor is
 * set up in each (from the same source as Settings > Coding agents),
 * what Harbor read of each, and when this Mac was last read, with a Rescan
 * that runs the Harbor app's own scan (hidden in a plain browser). Other
 * machines come later; nothing here is made up.
 */
import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Laptop, RefreshCw } from "lucide-react";
import { Link } from "react-router";
import { toast } from "sonner";

import { AgentLogo } from "@/components/km/agent-logo";
import {
  kmKeys,
  useKnowledgeItems,
  useSkills,
  useSummary,
} from "@/components/km/api";
import { harborBridge } from "@/components/km/bridge";
import { useLaunchScan } from "@/components/km/launch-scan";
import { AGENTS, dayLabel, timeLabel } from "@/components/km/model";
import { KM_FOCUS, Loading, PageBar } from "@/components/km/parts";
import { StateMark, plural, usedLine } from "@/components/km/setup/parts";
import { useFoundAgents } from "@/components/km/summary";
import {
  agentPath,
  machineAgents,
  type MachineAgent,
} from "@/components/km/where";
import {
  WhereHeader,
  WherePage,
  WhereSection,
} from "@/components/km/where-parts";
import { LoadError } from "@/components/shared/load-error";
import { Button } from "@/components/ui/button";
import { extractErrorMessage } from "@/lib/api/api-error";
import { useMcpConnectionStatus } from "@/lib/api/mcp-setup";
import { thisComputer, thisComputerTitle } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

export function meta(): { title: string }[] {
  return [{ title: "Machines | Harbor" }];
}

const TITLE = "Machines";

function whenLabel(at: string): string {
  return `${dayLabel(at, new Date())} at ${timeLabel(at)}`;
}

function ConnectionLine({ row }: { row: MachineAgent }): React.ReactElement {
  if (row.connected === null) {
    return <span className="text-text-tertiary">Not known if set up</span>;
  }
  if (!row.connected) {
    return (
      <span className="flex items-center gap-1.5 text-text-secondary">
        <StateMark state="missing" className="size-3.5" />
        Harbor not set up
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1.5 text-text-secondary">
      <StateMark state="clear" className="size-3.5" />
      Set up
      {row.lastUsedAt && (
        <span className="text-text-tertiary">
          · Last used {whenLabel(row.lastUsedAt)}
        </span>
      )}
    </span>
  );
}

function AgentRow({ row }: { row: MachineAgent }): React.ReactElement {
  const name = AGENTS[row.agent].name;
  const counts = [plural(row.rules, "rule")];
  if (row.notes > 0) counts.push(plural(row.notes, "memory", "memories"));
  if (row.skills > 0) counts.push(plural(row.skills, "skill"));
  const used = usedLine(row.sessions);
  const body = (
    <>
      <AgentLogo id={row.agent} size={20} />
      <div className="min-w-0 flex-1">
        <p className="text-[14px] font-medium text-text-primary">{name}</p>
        <div className="mt-1 text-[13px]">
          {row.found ? (
            <ConnectionLine row={row} />
          ) : (
            <span className="text-text-tertiary">
              Not found on {thisComputer()}
            </span>
          )}
        </div>
      </div>
      {row.found && (
        <span className="hidden flex-none text-right text-[13px] tabular-nums text-text-tertiary md:block">
          {counts.join(" · ")}
          {used && <span className="block">{used}</span>}
        </span>
      )}
    </>
  );
  return (
    <li>
      {row.found ? (
        <Link
          to={agentPath(row.agent)}
          className={cn(
            "flex items-center gap-4 px-4 py-3.5 hover:bg-accent",
            KM_FOCUS,
          )}
        >
          {body}
        </Link>
      ) : (
        <div className="flex items-center gap-4 px-4 py-3.5 opacity-70">
          {body}
        </div>
      )}
    </li>
  );
}

/** Rescan through the Harbor app; absent in a plain browser. */
function RescanButton(): React.ReactElement | null {
  const client = useQueryClient();
  const scan = useLaunchScan();
  const [asked, setAsked] = useState(false);
  const bridge = harborBridge();
  if (!bridge) return null;
  const reading = asked || scan?.state === "reading";
  const rescan = async (): Promise<void> => {
    setAsked(true);
    try {
      await bridge.scanNow();
      await client.invalidateQueries({ queryKey: kmKeys.all });
    } catch (error) {
      toast.error(
        extractErrorMessage(
          error,
          `Harbor couldn't read ${thisComputer()} again.`,
        ),
      );
    } finally {
      setAsked(false);
    }
  };
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={reading}
      onClick={() => void rescan()}
      className="h-8 gap-2 rounded-lg px-3 text-[13px] font-medium"
    >
      <RefreshCw
        aria-hidden
        className={cn("size-3.5", reading && "animate-spin")}
      />
      {reading ? `Reading ${thisComputer()}…` : "Rescan"}
    </Button>
  );
}

export default function MachinesRoute(): React.ReactElement {
  const summary = useSummary();
  const found = useFoundAgents();
  const items = useKnowledgeItems();
  const skills = useSkills();
  const connection = useMcpConnectionStatus();

  if (items.isError || skills.isError) {
    return (
      <>
        <PageBar title={TITLE} />
        <div className="p-10">
          <LoadError
            what={thisComputer()}
            onRetry={() => {
              void items.refetch();
              void skills.refetch();
            }}
          />
        </div>
      </>
    );
  }
  if (!found.ready || !items.data || !skills.data) {
    return (
      <>
        <PageBar title={TITLE} />
        <Loading what={thisComputer()} />
      </>
    );
  }

  const rows = machineAgents({
    found: found.agents,
    items: items.data,
    skills: skills.data,
    sessions: found.sessions?.byAgent ?? null,
    lastAt: found.sessions?.lastAt,
    connection: connection.data ?? null,
  });
  const takenAt = summary.data?.takenAt ?? null;
  const repos = summary.data?.repos.length ?? 0;

  return (
    <>
      <PageBar title={TITLE} />
      <WherePage>
        <WhereHeader
          icon={<Laptop aria-hidden className="size-6 text-text-tertiary" />}
          title={thisComputerTitle()}
          line={
            takenAt
              ? `Last read ${whenLabel(takenAt)}. ${plural(found.agents.length, "agent")} and ${plural(repos, "project")} found.`
              : `Harbor has not read ${thisComputer()} yet.`
          }
          actions={<RescanButton />}
        />
        <WhereSection title={`Agents on ${thisComputer()}`}>
          <ul
            aria-label={`Agents on ${thisComputer()}`}
            className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card"
          >
            {rows.map((row) => (
              <AgentRow key={row.agent} row={row} />
            ))}
          </ul>
          {rows.some((r) => r.found && r.connected === false) && (
            <p className="mt-3 text-[13px] leading-5 text-text-tertiary">
              To set up an agent you installed after Harbor, run{" "}
              <code className="font-mono text-text-secondary">
                harbor local
              </code>{" "}
              in a terminal.
            </p>
          )}
        </WhereSection>
        <p className="text-[14px] leading-6 text-text-tertiary">
          Harbor shows {thisComputer()} for now. Your other machines will show
          up here later.
        </p>
      </WherePage>
    </>
  );
}
