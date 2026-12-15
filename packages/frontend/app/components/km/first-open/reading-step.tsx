/**
 * First look, step 3: Harbor reads this Mac. A row per agent and one for past
 * chats spin while the scan runs; when it is done, every count climbs from 0
 * together and they land in order. Reading needs no AI key.
 */
import { useEffect, useState } from "react";

import { Lock } from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import type { ScanState } from "@/components/km/launch-scan";
import { AGENTS } from "@/components/km/model";
import { Button } from "@/components/ui/button";
import type { AgentId } from "@/lib/api/knowledge-contract";
import { thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

import { CARD, CountUp, PRESS, Rise, Row, StatusMark } from "./parts";

/** The agents read before the scan says which it found. */
const USUAL_AGENTS: readonly AgentId[] = [
  "claude",
  "codex",
  "cursor",
  "copilot",
  "gemini",
  "opencode",
  "antigravity",
];

/** Seconds: every count eases out over about 900 ms, and they land 90 ms apart. */
const COUNT_FOR = 0.9;
const LAND_APART = 0.09;

export interface ReadingResult {
  /** Rules, notes and skills each agent loads. */
  agents: Partial<Record<AgentId, number>>;
  /** Past chats read, and over how many days. */
  chats: { count: number; days: number } | null;
  /** Every rule, note and skill, each skill once. */
  total: number;
}

export function ReadingStep({
  scan,
  result,
  found,
  onNext,
  onBack,
  onRetry,
}: {
  scan: ScanState | null;
  /** The numbers, once the scan is done and fetched; null while reading. */
  result: ReadingResult | null;
  /** The agents the last scan found, for the rows while this one reads. */
  found: readonly AgentId[];
  onNext?: () => void;
  onBack?: () => void;
  /** Try the scan again (the app only). */
  onRetry?: () => void;
}): React.ReactElement {
  const failed = scan?.state === "failed" && result === null;
  // The rows are fixed when the step opens, plus any agent the scan adds.
  const [base] = useState(() => (found.length > 0 ? found : USUAL_AGENTS));
  const rows = result
    ? [
        ...base,
        ...(Object.keys(result.agents) as AgentId[]).filter(
          (id) => !base.includes(id) && (result.agents[id] ?? 0) > 0,
        ),
      ]
    : base;
  const [landed, setLanded] = useState(0);
  const total = rows.length + 1;
  const done = result !== null && landed >= total;

  useEffect(() => {
    if (!result) setLanded(0);
  }, [result]);

  // A row that found nothing lands on a grey dash, never a success tick.
  const mark = (i: number, value: number) =>
    failed
      ? "wait"
      : result === null || i >= landed
        ? "run"
        : value > 0
          ? "ok"
          : "none";
  const chats = result?.chats?.count ?? 0;
  const onLand = (): void => setLanded((n) => n + 1);

  return (
    <div role="status" className="w-[560px] max-w-full">
      <Rise>
        <h1 className="text-2xl font-semibold leading-tight tracking-[-0.012em] text-text-primary">
          {failed
            ? `Harbor could not finish reading ${thisComputer()}`
            : done
              ? `Harbor read ${result.total.toLocaleString("en-US")} ${result.total === 1 ? "rule, memory or skill" : "rules, memories and skills"}`
              : `Reading what your agents know on ${thisComputer()}`}
        </h1>
      </Rise>
      <Rise>
        <p className="mt-2.5 text-sm text-text-tertiary">
          {failed
            ? scan.error
            : "For each agent, the rules, memories and skills it loads in every project. Then your past chats, to see which rules were followed."}
        </p>
      </Rise>
      <Rise>
        <ul className={cn(CARD, "mt-[22px]")}>
          {rows.map((id, i) => (
            <Row
              key={id}
              data-agent={id}
              mark={<StatusMark state={mark(i, result?.agents[id] ?? 0)} />}
              muted={failed}
              title={
                <>
                  <AgentLogo id={id} size={14} />
                  {AGENTS[id].name}
                </>
              }
              end={
                <span className="min-w-12 text-right text-xs font-medium text-text-primary">
                  {result ? (
                    <CountUp
                      to={result.agents[id] ?? 0}
                      duration={COUNT_FOR + i * LAND_APART}
                      onDone={onLand}
                      render={(n) => (n === 0 ? <NothingFound /> : fmt(n))}
                    />
                  ) : (
                    <Pending failed={failed} />
                  )}
                </span>
              }
            />
          ))}
          <Row
            data-agent="chats"
            mark={<StatusMark state={mark(rows.length, chats)} />}
            muted={failed}
            title="Past chats"
            sub={`the last ${result?.chats?.days ?? 30} days`}
            end={
              <span className="min-w-12 text-right text-xs font-medium text-text-primary">
                {result ? (
                  <CountUp
                    to={chats}
                    duration={COUNT_FOR + rows.length * LAND_APART}
                    onDone={onLand}
                    render={(n) =>
                      chats === 0 ? (
                        <NothingFound />
                      ) : (
                        `${fmt(n)} ${chats === 1 ? "chat" : "chats"}`
                      )
                    }
                  />
                ) : (
                  <Pending failed={failed} />
                )}
              </span>
            }
          />
        </ul>
      </Rise>
      {result === null && !failed && (
        <Rise>
          <p
            data-reading-wait
            className="mt-3.5 flex items-center justify-between gap-3 text-xs text-text-tertiary"
          >
            <span>
              This can take a minute or two when you have many projects.
            </span>
            <Elapsed />
          </p>
        </Rise>
      )}
      <Rise>
        <p className="mt-3.5 flex items-center gap-1.5 text-xs text-text-tertiary">
          <Lock aria-hidden className="size-[13px]" />
          Only reads. Nothing leaves {thisComputer()}.
        </p>
      </Rise>
      <Rise className="mt-[22px] flex items-center gap-2">
        {failed && onRetry ? (
          <Button
            data-primary
            onClick={onRetry}
            className={`h-8 px-3 ${PRESS}`}
          >
            Try again
          </Button>
        ) : onNext ? (
          <Button
            data-primary
            disabled={result === null}
            onClick={onNext}
            className={`h-8 px-3 ${PRESS}`}
          >
            Continue
          </Button>
        ) : null}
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

const fmt = (n: number): string => n.toLocaleString("en-US");

/**
 * A row's count before the scan reports one. The scan only gives its numbers
 * at the end, so a row says it is reading rather than show a frozen 0.
 */
function Pending({ failed }: { failed: boolean }): React.ReactElement {
  return (
    <span className="font-normal text-text-tertiary">
      {failed ? "Not read" : "Reading…"}
    </span>
  );
}

/** How long the scan has run, as m:ss, so a long read never looks stuck. */
export function Elapsed(): React.ReactElement {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(
      () => setSeconds(Math.floor((Date.now() - started) / 1000)),
      1000,
    );
    return () => clearInterval(timer);
  }, []);
  const m = Math.floor(seconds / 60);
  const s = String(seconds % 60).padStart(2, "0");
  return (
    <span
      data-elapsed
      aria-label={`Reading for ${seconds} seconds`}
      className="flex-none tabular-nums"
    >
      {m}:{s}
    </span>
  );
}

/** What a row that read nothing says, in grey. */
function NothingFound(): React.ReactElement {
  return <span className="font-normal text-text-tertiary">nothing found</span>;
}
