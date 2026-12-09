/**
 * `/first-open`: First look, what Harbor shows the first time it runs
 * (onboarding plan, moments 2 and 3). Five steps over the whole window:
 *
 * 1. Welcome: what Harbor is.
 * 2. Check setup: the harbor command, Node, Harbor on this Mac, each agent.
 * 3. Reading: Harbor reads this Mac; counts climb once the scan is done.
 * 4. Choose what Harbor looks after: connect or hide each project.
 * 5. The report: what goes wrong, each line with its fix, and Open Harbor.
 *
 * Someone who used Harbor before (a project is already connected) sees steps
 * 2 and 5 once; `?again=1` (Settings, "Run setup again") replays all five.
 * No step needs an AI key.
 *
 * It marks itself seen only once the report has shown a real scan, so a
 * first open that races the scan comes back next time.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import {
  AnimatePresence,
  LayoutGroup,
  motion,
  useIsPresent,
  useReducedMotion,
} from "framer-motion";
import { useNavigate, useSearchParams } from "react-router";

import {
  useFindings,
  useKnowledgeItems,
  useSkills,
  useSummary,
} from "@/components/km/api";
import { harborBridge } from "@/components/km/bridge";
import { FILL, stepVariants } from "@/components/km/first-open/motion";
import { ProjectsStep } from "@/components/km/first-open/projects-step";
import {
  ReadingStep,
  type ReadingResult,
} from "@/components/km/first-open/reading-step";
import { ReportStep } from "@/components/km/first-open/report-step";
import { SetupStep } from "@/components/km/first-open/setup-step";
import {
  HarborMark,
  WelcomeStep,
} from "@/components/km/first-open/welcome-step";
import {
  correctionsOnlyClaudeHas,
  factLines,
  learningLine,
  reportLines,
  rulesInventory,
} from "@/components/km/first-report";
import {
  hearsScan,
  useLaunchScan,
  type ScanState,
} from "@/components/km/launch-scan";
import { AGENTS, namesInWords } from "@/components/km/model";
import { KM_NAMES, KM_PATHS, needsPath } from "@/components/km/paths";
import { statusOf, useDecisions } from "@/components/km/session-store";
import { connectedAgents, type SetupRow } from "@/components/km/setup-checks";
import { countSkills } from "@/components/km/skills";
import { useFoundAgents } from "@/components/km/summary";
import { LoadError } from "@/components/shared/load-error";
import {
  type AgentId,
  type KnowledgeItem,
  type KnowledgeItemView,
  type KnowledgeSummary,
  type SkillView,
} from "@/lib/api/knowledge-contract";
import { isOverlayOpen, isPlainKeyContext } from "@/lib/keyboard";
import { thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

export function meta() {
  return [{ title: `${KM_NAMES.firstOpen} | Harbor` }];
}

/** Whether the report's data is in. */
export type FirstOpenPhase = "loading" | "reading" | "failed" | "report";

/**
 * Whether the report's data is in, before the report has been shown once.
 *
 * - The app (`listening`): only after the launch scan is done and its data
 *   has been fetched again; a failed scan still shows the last scan when
 *   there is one.
 * - A plain browser: once the server holds a scan of this Mac. An older
 *   server with no summary route (null) has nothing to wait on.
 */
export function firstOpenPhase({
  listening,
  scan,
  summary,
  summaryPending,
  refetching,
}: {
  listening: boolean;
  scan: ScanState | null;
  summary: KnowledgeSummary | null | undefined;
  summaryPending: boolean;
  refetching: boolean;
}): FirstOpenPhase {
  const hasScan = summary === null || Boolean(summary?.takenAt);
  if (listening) {
    if (scan?.state === "done") return refetching ? "reading" : "report";
    if (scan?.state === "failed") return hasScan ? "report" : "failed";
    return "reading";
  }
  if (summaryPending) return "loading";
  return hasScan ? "report" : "reading";
}

export type StepId = "welcome" | "setup" | "reading" | "projects" | "report";

const ALL_STEPS: readonly StepId[] = [
  "welcome",
  "setup",
  "reading",
  "projects",
  "report",
];
/** Someone who used Harbor before: check the setup, then the report. */
const UPGRADE_STEPS: readonly StepId[] = ["setup", "report"];

/**
 * Which steps to show. A project already connected means Harbor was in use
 * before this app; `again` (Settings, "Run setup again") always shows all.
 */
export function stepsFor(
  summary: KnowledgeSummary | null | undefined,
  again: boolean,
): readonly StepId[] {
  if (again) return ALL_STEPS;
  return summary?.repos.some((repo) => repo.connected === true)
    ? UPGRADE_STEPS
    : ALL_STEPS;
}

/**
 * What First look says it read: every rule and note, and each skill the person
 * installed once (`countSkills`), however many agents list it. Until the skills
 * arrive, the total as it is.
 */
export function readCount(
  total: number,
  items: readonly Pick<KnowledgeItem, "source">[],
  skills: readonly SkillView[] | null,
): number {
  if (skills === null) return total;
  const skillRows = items.filter((i) => i.source.kind === "skill").length;
  return Math.max(0, total - skillRows) + countSkills(skills);
}

/** "Harbor read 1,940 rules, notes and skills from Claude Code and Codex, and 312 past chats." */
export function readLine(
  count: number,
  agents: readonly AgentId[],
  sessions: KnowledgeSummary["sessions"] | null,
): string {
  const what = `${count.toLocaleString("en-US")} ${count === 1 ? "rule, memory or skill" : "rules, memories and skills"}`;
  const from =
    agents.length > 0
      ? ` from ${namesInWords(agents.map((id) => AGENTS[id].name))}`
      : "";
  const chats =
    sessions && sessions.count > 0
      ? `, and ${sessions.count.toLocaleString("en-US")} past ${sessions.count === 1 ? "chat" : "chats"}`
      : "";
  return `Harbor read ${what}${from}${chats}. Nothing left ${thisComputer()}.`;
}

/** How many rules, notes and skills each agent loads, from each item's `loadedBy`. */
function countsByAgent(
  items: readonly Pick<KnowledgeItemView, "loadedBy">[],
): Partial<Record<AgentId, number>> {
  const counts: Partial<Record<AgentId, number>> = {};
  for (const item of items) {
    for (const agent of item.loadedBy) counts[agent] = (counts[agent] ?? 0) + 1;
  }
  return counts;
}

/** The report's lines at most; facts fill what the findings leave. */
const REPORT_ROOM = 5;

export default function FirstOpenRoute(): React.ReactElement {
  const [listening] = useState(hearsScan);
  const scan = useLaunchScan();
  const summary = useSummary({ untilSnapshot: !listening });
  const items = useKnowledgeItems();
  const skills = useSkills();
  const findings = useFindings();
  const { agents, sessions } = useFoundAgents();
  const done = useDecisions((s) => s.done);
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const reduced = useReducedMotion() ?? false;

  const computed = firstOpenPhase({
    listening,
    scan,
    summary: summary.data,
    summaryPending: summary.isPending,
    refetching: summary.isFetching || items.isFetching || findings.isFetching,
  });
  // Once the data is in, it stays in: a later refetch or rescan never takes
  // the report away again.
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    if (computed === "report") setRevealed(true);
  }, [computed]);
  const phase = revealed ? "report" : computed;
  const ready = phase === "report" && Boolean(items.data && findings.data);

  // The steps are chosen once, from the first summary there is.
  const [steps, setSteps] = useState<readonly StepId[] | null>(null);
  useEffect(() => {
    if (steps !== null || summary.isPending) return;
    setSteps(stepsFor(summary.data, params.get("again") === "1"));
  }, [steps, summary.isPending, summary.data, params]);

  const [index, setIndex] = useState(0);
  const [dir, setDir] = useState(1);
  const [setupRows, setSetupRows] = useState<SetupRow[]>([]);
  const go = (to: number): void => {
    if (!steps) return;
    setDir(to >= index ? 1 : -1);
    setIndex(Math.max(0, Math.min(steps.length - 1, to)));
  };
  const step = steps?.[index] ?? null;

  const reading = useMemo((): ReadingResult | null => {
    if (!ready || !items.data) return null;
    const fromScan = listening && scan?.state === "done" ? scan.agents : null;
    return {
      agents: fromScan ?? countsByAgent(items.data),
      chats: sessions && sessions.count > 0 ? sessions : null,
      total: readCount(
        summary.data?.items ?? items.data.length,
        items.data,
        skills.data ?? null,
      ),
    };
  }, [ready, items.data, listening, scan, sessions, summary.data, skills.data]);

  const stage = useRef<HTMLDivElement>(null);
  // Enter is the step's primary button, when it can be pressed.
  useEffect(() => {
    const down = (event: KeyboardEvent): void => {
      if (
        event.key !== "Enter" ||
        !isPlainKeyContext(event) ||
        isOverlayOpen()
      ) {
        return;
      }
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("button, a, input, [role=switch]")
      ) {
        return;
      }
      const primary = stage.current?.querySelector<HTMLButtonElement>(
        "[data-current] [data-primary]",
      );
      if (!primary || primary.disabled) return;
      event.preventDefault();
      primary.click();
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, []);

  const loadFailed = items.isError || findings.isError || summary.isError;
  const retryScan = harborBridge()
    ? () => {
        void harborBridge()
          ?.scanNow()
          .catch(() => undefined);
      }
    : undefined;

  const readingStep = (next?: () => void, back?: () => void) => (
    <ReadingStep
      scan={scan}
      result={reading}
      found={agents}
      onNext={next}
      onBack={back}
      onRetry={retryScan}
    />
  );

  const report = (): React.ReactElement => {
    if (!ready || !items.data || !findings.data) return readingStep();
    const open = findings.data.filter((f) => statusOf(f, done) === "open");
    const snapshot = summary.data ?? null;
    const lines = reportLines(open, items.data, snapshot);
    const learning = learningLine(
      correctionsOnlyClaudeHas(items.data),
      agents,
      connectedAgents(setupRows),
    );
    return (
      <ReportStep
        lines={lines}
        learning={learning}
        facts={factLines(
          rulesInventory(items.data, snapshot?.repos ?? []),
          lines,
          snapshot,
          REPORT_ROOM - lines.length - (learning ? 1 : 0),
        )}
        read={readLine(reading?.total ?? items.data.length, agents, sessions)}
        realScan={Boolean(snapshot?.takenAt) || items.data.length > 0}
        onFix={(line) => void navigate(needsPath(line.findingId))}
        onLearn={(to) => void navigate(to)}
        onOpen={() => void navigate(KM_PATHS.needs)}
      />
    );
  };

  const back = index > 0 ? () => go(index - 1) : undefined;
  const body = (id: StepId): React.ReactElement => {
    switch (id) {
      case "welcome":
        return <WelcomeStep onNext={() => go(index + 1)} />;
      case "setup":
        return (
          <SetupStep
            onNext={() => go(index + 1)}
            onBack={back}
            onRows={setSetupRows}
          />
        );
      case "reading":
        return readingStep(() => go(index + 1), back);
      case "projects":
        return <ProjectsStep onNext={() => go(index + 1)} onBack={back} />;
      case "report":
        return report();
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-background">
      <LayoutGroup>
        <TitleBar
          showMark={step !== null && step !== "welcome"}
          steps={steps?.length ?? 0}
          at={index}
        />
        <div ref={stage} className="min-h-0 flex-1 overflow-y-auto">
          {loadFailed ? (
            <div className="mx-auto w-[560px] max-w-full px-10 pt-[6vh]">
              <LoadError
                what="what Harbor found"
                onRetry={() => {
                  void summary.refetch();
                  void items.refetch();
                  void findings.refetch();
                }}
              />
            </div>
          ) : (
            <div className="grid justify-items-center px-10 pb-14 pt-[6vh]">
              <AnimatePresence initial={false} custom={dir}>
                {step && (
                  <StepFrame key={step} dir={dir} reduced={reduced}>
                    {body(step)}
                  </StepFrame>
                )}
              </AnimatePresence>
            </div>
          )}
        </div>
      </LayoutGroup>
    </div>
  );
}

/**
 * One step on the stage. While it leaves it overlaps the next one for a
 * moment: it is then not the current step, so Enter and clicks reach only the
 * step arriving, and a screen reader skips it.
 */
function StepFrame({
  dir,
  reduced,
  children,
}: {
  dir: number;
  reduced: boolean;
  children: React.ReactNode;
}): React.ReactElement {
  const present = useIsPresent();
  return (
    <motion.section
      data-current={present || undefined}
      aria-hidden={present ? undefined : true}
      custom={dir}
      variants={stepVariants(reduced)}
      initial="hidden"
      animate="show"
      exit={reduced ? undefined : "exit"}
      className={cn(
        "col-start-1 row-start-1 flex w-full justify-center will-change-transform",
        !present && "pointer-events-none",
      )}
    >
      {children}
    </motion.section>
  );
}

/**
 * The window's own title bar while First look runs: the Harbor mark (after
 * Welcome, where it flies in from) and the step segments. On the Mac app the
 * bar is where the window is dragged, and it leaves room for the traffic
 * lights.
 */
function TitleBar({
  showMark,
  steps,
  at,
}: {
  showMark: boolean;
  steps: number;
  at: number;
}): React.ReactElement {
  return (
    <header className="first-open-bar flex-none">
      <div className="flex h-[52px] items-center justify-center gap-[7px] text-xs font-medium text-text-tertiary">
        <span className="grid size-4 place-items-center">
          {showMark && <HarborMark className="size-4" />}
        </span>
        Harbor
      </div>
      {steps > 1 && (
        <div
          className="flex justify-center gap-1.5 pb-1 pt-3"
          role="progressbar"
          aria-label="Setup"
          aria-valuemin={1}
          aria-valuemax={steps}
          aria-valuenow={at + 1}
        >
          {Array.from({ length: steps }, (_, i) => (
            <span
              key={i}
              className="relative h-0.5 w-7 overflow-hidden rounded-sm bg-[hsl(var(--edge))]"
            >
              <motion.span
                className="absolute inset-0 origin-left bg-text-primary"
                initial={false}
                animate={{
                  scaleX: i <= at ? 1 : 0,
                  opacity: i < at ? 0.45 : 1,
                }}
                transition={FILL}
              />
            </span>
          ))}
        </div>
      )}
    </header>
  );
}
