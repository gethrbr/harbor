/**
 * First look, step 2: check the setup. Each part Harbor needs is checked one
 * by one (the desktop app's `doctor()`: the harbor command, Node, and
 * `harbor doctor --json`). A part that needs you turns amber with one way
 * out; where it is safe, a button runs it. Continue is never blocked.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useReducedMotion } from "framer-motion";

import { AgentLogo } from "@/components/km/agent-logo";
import { harborBridge } from "@/components/km/bridge";
import {
  RESTART_HARBOR,
  useMainCapabilities,
} from "@/components/km/project-menu";
import {
  setupRows,
  setupSummary,
  sharedFixes,
  type SetupReport,
  type SetupRow,
} from "@/components/km/setup-checks";
import { useFoundAgents } from "@/components/km/summary";
import { Button } from "@/components/ui/button";
import { toastError } from "@/lib/api/error-toast";
import { thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

import {
  CARD,
  Command,
  Group,
  Grow,
  PRESS,
  Rise,
  Row,
  StatusMark,
  type MarkState,
} from "./parts";

/** When the first row starts, and how far apart the rows start and land (ms). */
const FIRST_START = 420;
const START_EVERY = 60;
const LAND_EVERY = 80;
/** A row spins at least this long, so a fast answer still reads as checked. */
const MIN_SPIN = 360;

const NEEDS_APP =
  "Checking the setup needs the Harbor desktop app. Run harbor doctor in your terminal instead.";

/** What the step can ask: the app's doctor, or why it cannot. */
type Asker =
  | { kind: "ready"; doctor: () => Promise<SetupReport> }
  | { kind: "unavailable"; why: string }
  | { kind: "checking" };

function useAsker(): Asker {
  const bridge = harborBridge() ? window.harbor : undefined;
  const capabilities = useMainCapabilities();
  if (!bridge) return { kind: "unavailable", why: NEEDS_APP };
  const doctor = bridge.doctor?.bind(bridge);
  if (!doctor || capabilities === "failed") {
    return { kind: "unavailable", why: RESTART_HARBOR };
  }
  if (capabilities === null) return { kind: "checking" };
  if (Array.isArray(capabilities) && !capabilities.includes("doctor")) {
    return { kind: "unavailable", why: RESTART_HARBOR };
  }
  return { kind: "ready", doctor };
}

/** The rows before the answer: Harbor's three parts, then the agents the last scan found. */
function placeholderRows(agents: readonly string[]): SetupRow[] {
  const base: SetupRow[] = [
    {
      id: "cli",
      group: "harbor",
      title: "Harbor command line",
      state: "ok",
      sub: "",
    },
    { id: "node", group: "harbor", title: "Node", state: "ok", sub: "" },
    {
      id: "local",
      group: "harbor",
      title: `Harbor on ${thisComputer()}`,
      state: "ok",
      sub: "",
    },
  ];
  const names: Record<string, string> = {
    claude: "Claude Code",
    codex: "Codex",
    cursor: "Cursor",
    copilot: "Copilot",
  };
  return [
    ...base,
    ...agents
      .filter((id) => id in names)
      .map(
        (id): SetupRow => ({
          id,
          group: "agents",
          agent: id as SetupRow["agent"],
          title: names[id]!,
          state: "ok",
          sub: "",
        }),
      ),
  ];
}

export function SetupStep({
  onNext,
  onBack,
  onRows,
}: {
  onNext: () => void;
  onBack?: () => void;
  /** The checked rows, for the report's line about corrections. */
  onRows: (rows: SetupRow[]) => void;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  const asker = useAsker();
  const { agents } = useFoundAgents();
  const [report, setReport] = useState<SetupReport | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [started, setStarted] = useState(reduced ? 99 : 0);
  const [landed, setLanded] = useState(0);
  const [updating, setUpdating] = useState(false);
  const arrivedAt = useRef<number | null>(null);
  const mountedAt = useRef(Date.now());

  // The placeholders are fixed at the first render, so a refetch never reshuffles them.
  const [placeholders] = useState(() => placeholderRows(agents));
  const rows = useMemo((): SetupRow[] => {
    if (report) return setupRows(report);
    // No check to run here: one quiet row that says why, and the way out.
    if (unavailable) {
      return [
        {
          id: "unavailable",
          group: "harbor",
          title: "Setup check",
          state: "info",
          sub: unavailable,
        },
      ];
    }
    return placeholders;
  }, [report, placeholders, unavailable]);
  const rowsRef = useRef(onRows);
  rowsRef.current = onRows;
  useEffect(() => {
    if (report) rowsRef.current(setupRows(report));
  }, [report]);

  const ask = useCallback(async (): Promise<void> => {
    if (asker.kind !== "ready") return;
    try {
      const answer = await asker.doctor();
      arrivedAt.current ??= Date.now();
      setReport(answer);
    } catch (error) {
      setUnavailable(
        error instanceof Error
          ? error.message
          : "Harbor could not check the setup.",
      );
    }
  }, [asker]);

  const asked = useRef(false);
  useEffect(() => {
    if (asker.kind === "unavailable") setUnavailable(asker.why);
    if (asker.kind !== "ready" || asked.current) return;
    asked.current = true;
    void ask();
  }, [asker, ask]);

  // Rows start 60 ms apart.
  useEffect(() => {
    if (started >= rows.length) return;
    const delay = started === 0 ? FIRST_START : START_EVERY;
    const timer = window.setTimeout(() => setStarted((n) => n + 1), delay);
    return () => window.clearTimeout(timer);
  }, [started, rows.length]);

  // Once the answer is in, they land in order, each after its minimum spin.
  useEffect(() => {
    if (!report || landed >= rows.length) return;
    if (reduced) {
      setLanded(rows.length);
      return;
    }
    const rowStart =
      mountedAt.current + FIRST_START + landed * START_EVERY + MIN_SPIN;
    const after = Math.max(
      rowStart - Date.now(),
      landed === 0 ? 0 : LAND_EVERY,
    );
    const timer = window.setTimeout(() => setLanded((n) => n + 1), after);
    return () => window.clearTimeout(timer);
  }, [report, landed, rows.length, reduced]);

  const done = report !== null && landed >= rows.length;
  const open = done ? rows.filter((r) => r.state === "warn").length : 0;

  const update = async (): Promise<void> => {
    const run = window.harbor?.runUpdate?.bind(window.harbor);
    if (!run) {
      toastError("Harbor could not update", RESTART_HARBOR);
      return;
    }
    setUpdating(true);
    try {
      const reply = await run();
      if (!reply.ok) {
        toastError("Harbor could not update", reply.error);
        return;
      }
      // Check again, so each row says how it stands now.
      await ask();
    } catch (error) {
      toastError(
        "Harbor could not update",
        error instanceof Error ? error.message : undefined,
      );
    } finally {
      setUpdating(false);
    }
  };

  const markOf = (row: SetupRow, i: number): MarkState => {
    if (!report && unavailable) return "info";
    if (updating && row.canUpdate) return "run";
    if (i < landed && report) return row.state;
    return i < started ? "run" : "wait";
  };

  let lastGroup: SetupRow["group"] | null = null;
  const shared = sharedFixes(rows);
  return (
    <div className="w-[560px] max-w-full">
      <Rise>
        <h1 className="text-2xl font-semibold leading-tight tracking-[-0.012em] text-text-primary">
          {!done
            ? "Checking your setup"
            : open > 0
              ? "Almost ready"
              : "Your setup is ready"}
        </h1>
      </Rise>
      <Rise>
        <p className="mt-2.5 text-sm text-text-tertiary">
          Harbor checks each part it needs, one by one.
        </p>
      </Rise>
      <Rise>
        <ul className={cn(CARD, "mt-[22px]")} aria-live="polite">
          {rows.map((row, i) => {
            const heading =
              row.group !== lastGroup ? (
                <Group key={`g-${row.group}`}>
                  {row.group === "harbor" ? "Harbor" : "Your agents"}
                </Group>
              ) : null;
            lastGroup = row.group;
            const mark = markOf(row, i);
            const final = report !== null && mark === row.state && i < landed;
            return [
              heading,
              <Row
                key={row.id}
                data-row={row.id}
                mark={<StatusMark state={mark} />}
                muted={mark === "wait"}
                warn={final && row.state === "warn"}
                title={
                  <>
                    {row.agent && <AgentLogo id={row.agent} size={14} />}
                    {row.title}
                  </>
                }
                sub={
                  mark === "wait"
                    ? "Waiting"
                    : mark === "run"
                      ? updating && row.canUpdate
                        ? "Running harbor update…"
                        : "Checking…"
                      : row.sub
                }
              >
                <Grow
                  show={
                    final &&
                    row.state === "warn" &&
                    !updating &&
                    shared.get(row.id) !== 0
                  }
                >
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {row.canUpdate ? (
                      <>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void update()}
                          className={`h-7 rounded-lg px-2.5 text-xs ${PRESS}`}
                        >
                          Update the link
                        </Button>
                        <span className="text-xs text-text-tertiary">
                          or run
                        </span>
                      </>
                    ) : row.command && shared.get(row.id) !== 0 ? (
                      <span className="text-xs text-text-tertiary">
                        {(shared.get(row.id) ?? 0) > 1
                          ? `Run this once in Terminal, for all ${shared.get(row.id)}:`
                          : "Run this in Terminal:"}
                      </span>
                    ) : null}
                    {row.command && shared.get(row.id) !== 0 && (
                      <Command line={row.command} />
                    )}
                  </div>
                </Grow>
              </Row>,
            ];
          })}
        </ul>
      </Rise>
      <Rise>
        {/* Its space is kept, so nothing moves when it appears. */}
        <p
          className={cn(
            "mt-3.5 flex h-4 items-center gap-1.5 text-xs text-text-tertiary transition-opacity duration-base",
            done ? "opacity-100" : "opacity-0",
          )}
        >
          {/* The words alone: the rows above carry each status. */}
          {done ? setupSummary(open) : null}
        </p>
      </Rise>
      <Rise className="mt-[22px] flex items-center gap-2">
        <Button data-primary onClick={onNext} className={`h-8 px-3 ${PRESS}`}>
          Continue
        </Button>
        {onBack && (
          <Button
            variant="ghost"
            onClick={onBack}
            className={`h-8 px-3 ${PRESS}`}
          >
            Back
          </Button>
        )}
      </Rise>
    </div>
  );
}
