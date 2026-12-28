import { useCallback } from "react";

import { Sparkles } from "lucide-react";
import { Link, useSearchParams } from "react-router";

import { useSummary } from "@/components/km/api";
import { QUIET_BUTTON } from "@/components/km/filter-bar";
import { SKELETON_DELAY } from "@/components/km/list-skeleton";
import { MemoryMeterStrip } from "@/components/km/memory-meter";
import { MemoryWeekLine } from "@/components/km/memory-week";
import { PAGE_EDGE } from "@/components/km/page-frame";
import { HarbourMark, KM_WARM, PageBar } from "@/components/km/parts";
import { KM_PATHS } from "@/components/km/paths";
import { SegmentedGroup } from "@/components/shared/segmented-group";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useContextInboxState } from "@/lib/api/context-inbox-count";
import { type Impact, useImpact } from "@/lib/api/impact";
import { FIRST_RUN_PATH } from "@/lib/constants/routes";
import { pageWidthClass } from "@/lib/page-layout";
import { cn } from "@/lib/utils";

import {
  IMPACT_WINDOWS,
  leadTiles,
  longerWindow,
  memoryStage,
  type MetricTile,
  parseImpactWindow,
  plural,
} from "./_impact/impact-copy";
import {
  BiggestWin,
  type EarlyAction,
  EarlyState,
  KnowledgeInAction,
  KnowledgeJourneys,
  MetricTiles,
  MostValuableKnowledge,
  NeedsALook,
  SectionTitle,
  SessionsOverTime,
} from "./_impact/impact-sections";

/**
 * `/home`, the Impact Overview.
 *
 * It answers one question: what did Harbor bring back that you would
 * otherwise have had to rediscover, re-explain or pass on by hand. Every
 * number is a counted event with its definition one click away; nothing is
 * estimated, and a feature the workspace does not use never shows as a zero.
 */

export function meta() {
  return [{ title: "Home | Harbor" }];
}

const WINDOW_PARAM = "window";

function useImpactWindow(): [number, (days: number) => void] {
  const [params, setParams] = useSearchParams();
  const windowDays = parseImpactWindow(params.get(WINDOW_PARAM));
  const setWindow = useCallback(
    (days: number) =>
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          next.set(WINDOW_PARAM, String(days));
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );
  return [windowDays, setWindow];
}

function ImpactSkeleton(): React.ReactElement {
  return (
    // Drawn only once the read has taken 150ms, so a fast one never flashes.
    <div className={cn("flex flex-col gap-6", SKELETON_DELAY)} aria-busy="true">
      <span className="sr-only">Loading</span>
      {/* The four tiles the overview opens with, then its two charts. */}
      <Skeleton className="h-[150px] w-full rounded-lg" />
      <div className="grid gap-4 lg:grid-cols-2">
        <Skeleton className="h-[300px] w-full rounded-lg" />
        <Skeleton className="h-[300px] w-full rounded-lg" />
      </div>
    </div>
  );
}

type SetWindow = (days: number) => void;

/** "Show 90 days" when a longer window exists, else the given fallback. */
function widenOr(
  windowDays: number,
  setWindow: SetWindow,
  fallback?: EarlyAction,
): EarlyAction | undefined {
  const longer = longerWindow(windowDays);
  return longer
    ? { label: `Show ${longer} days`, onClick: () => setWindow(longer) }
    : fallback;
}

/**
 * The memory side before it has a story to tell. Null once rules are coming
 * back, when the full overview takes over.
 */
function earlyMemoryState(
  impact: Impact,
  setWindow: SetWindow,
): React.ReactElement | null {
  const { windowDays, metrics, features } = impact;
  switch (memoryStage(impact)) {
    case "no_activity":
      return (
        <EarlyState
          title="Connect your first agent"
          body="Harbor learns from your coding sessions and brings the right rules back into the next one. Nothing has reached an agent yet."
          action={{ label: "Get started", to: FIRST_RUN_PATH }}
        />
      );
    case "rules_no_delivery":
      return (
        <EarlyState
          title="Your knowledge is saved"
          body={`Harbor holds ${plural(features.rules, "rule", "rules")} and brings one back when an agent session needs it. None was sent in the last ${windowDays * 2} days.`}
          action={widenOr(windowDays, setWindow, {
            label: "Check your agent setup",
            to: FIRST_RUN_PATH,
          })}
          secondary={
            longerWindow(windowDays)
              ? { label: "Check your agent setup", to: FIRST_RUN_PATH }
              : undefined
          }
        />
      );
    case "quiet_window":
      return (
        <EarlyState
          title={`Nothing sent in the last ${windowDays} days`}
          body={`Harbor sent ${plural(metrics.delivered.previous, "rule", "rules")} in the ${windowDays} days before this. Rules come back when an agent session needs them, so a quiet stretch usually means fewer sessions.`}
          action={widenOr(windowDays, setWindow, {
            label: "Check your agent setup",
            to: FIRST_RUN_PATH,
          })}
        />
      );
    case "delivered_no_reuse":
      return (
        <EarlyState
          title="Harbor is sending your rules"
          body="Your first reuse happens when a rule reaches a second session. That is the moment Harbor saves you from explaining something twice."
        />
      );
    case "reusing":
      return null;
  }
}

/** The memory overview: tiles, the win beside the trend, journeys, the ranking. */
function MemoryOverview({
  impact,
  tiles,
}: {
  impact: Impact;
  tiles: readonly MetricTile[];
}): React.ReactElement {
  // Before the first reuse, journeys and the ranking can only be empty; the
  // early card above already says why, so they wait.
  const reusing = memoryStage(impact) === "reusing";
  return (
    <>
      <MetricTiles tiles={tiles} windowDays={impact.windowDays} />
      {/* The win beside the running total: the story first, then how much
          work it was part of. Without a win, the two charts pair up. */}
      {impact.highlight ? (
        <>
          <div className="grid gap-4 lg:grid-cols-5">
            <div className="lg:col-span-2">
              <BiggestWin impact={impact} />
            </div>
            <div className="lg:col-span-3">
              <SessionsOverTime impact={impact} />
            </div>
          </div>
          <KnowledgeInAction impact={impact} />
        </>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          <SessionsOverTime impact={impact} />
          <KnowledgeInAction impact={impact} />
        </div>
      )}
      {reusing ? (
        <>
          <KnowledgeJourneys journeys={impact.journeys} />
          <MostValuableKnowledge rows={impact.topKnowledge} />
        </>
      ) : null}
    </>
  );
}

function Footnote({ impact }: { impact: Impact }): React.ReactElement | null {
  if (!impact.trackingSince) return null;
  return (
    <p className="text-xs text-text-tertiary">
      Counted from what Harbor sent, since{" "}
      {new Date(impact.trackingSince).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      })}
      {impact.truncated ? " (the oldest part was cut to keep this fast)" : ""}
      {
        '. A rule sent is not proof it was read; "agent said it used" is the agent\'s own claim.'
      }
    </p>
  );
}

/**
 * Which blocks the overview shows, by what the workspace has:
 * - nothing yet: one card to connect an agent (and the GitHub App);
 * - GitHub only: the review tiles lead, with a nudge to connect an agent;
 * - memory only: the memory overview, or its early card;
 * - both: the memory overview, then code review as its own row.
 * A quiet window says so and offers a longer one; it never shows a row of zeros.
 */
function ImpactBody({
  impact,
  pendingReview,
  setWindow,
}: {
  impact: Impact;
  pendingReview: number | null;
  setWindow: SetWindow;
}): React.ReactElement {
  const { features } = impact;
  const stage = memoryStage(impact);
  const early = features.memory ? earlyMemoryState(impact, setWindow) : null;
  const memoryLive =
    features.memory && (stage === "reusing" || stage === "delivered_no_reuse");

  if (!features.memory) {
    return earlyMemoryState(impact, setWindow) ?? <></>;
  }

  return (
    <div className="flex flex-col gap-6">
      {early}
      {memoryLive ? (
        <MemoryOverview impact={impact} tiles={leadTiles(impact)} />
      ) : null}
      <NeedsALook impact={impact} pendingReview={pendingReview} />
      {memoryLive ? <Footnote impact={impact} /> : null}
    </div>
  );
}

/**
 * Home when Harbor's own numbers cannot be read (a new install, or the app
 * still starting): what it found on this Mac, and where to go next.
 */
function ImpactFallback(): React.ReactElement {
  const summary = useSummary();
  const data = summary.data;
  const line = data
    ? `Harbor knows ${data.items} rules from your agents${
        data.findingsOpen > 0
          ? `, and ${data.findingsOpen} ${data.findingsOpen === 1 ? "thing needs" : "things need"} you.`
          : ". Nothing needs you."
      }`
    : "Harbor fills this in as your agents use what it knows.";
  return (
    <div className="flex flex-col items-center gap-4 rounded-lg border border-border px-6 py-10 text-center">
      <span
        className={cn(
          "flex size-11 items-center justify-center rounded-full border",
          KM_WARM,
        )}
      >
        <HarbourMark className="size-5" />
      </span>
      <p className="max-w-md text-sm text-text-secondary">{line}</p>
      <div className="flex items-center gap-2">
        {data && data.findingsOpen > 0 && (
          <Button asChild variant="default" size="sm">
            <Link to={KM_PATHS.needs}>See what needs you</Link>
          </Button>
        )}
        <Button
          asChild
          variant={data && data.findingsOpen > 0 ? "ghost" : "default"}
          size="sm"
        >
          <Link to={KM_PATHS.instructions}>See what your agents know</Link>
        </Button>
      </div>
    </div>
  );
}

function ImpactOverview({
  pendingReview,
}: {
  pendingReview: number | null;
}): React.ReactElement {
  const [windowDays, setWindow] = useImpactWindow();
  const { data, isLoading, isPending, isError } = useImpact(windowDays);

  const picker = (
    <SegmentedGroup
      options={IMPACT_WINDOWS.map((option) => ({ ...option }))}
      active={String(windowDays)}
      onSelect={(key) => setWindow(Number(key))}
    />
  );

  let body: React.ReactNode;
  if (isLoading || (isPending && !isError)) {
    body = <ImpactSkeleton />;
  } else if (isError || !data) {
    // Calm, never an error box: Home is a summary, and what Harbor knows is
    // one click away. The numbers come back by themselves on the next visit.
    body = <ImpactFallback />;
  } else {
    body = (
      <ImpactBody
        impact={data}
        pendingReview={pendingReview}
        setWindow={setWindow}
      />
    );
  }

  return (
    <section className="flex flex-col gap-4">
      <SectionTitle title="What Harbor did for you" action={picker} />
      {body}
    </section>
  );
}

export default function HomeRoute(): React.ReactElement {
  const inbox = useContextInboxState();
  const pendingReview = !inbox.loading && !inbox.failed ? inbox.count : null;

  return (
    <>
      {/* The bar names the page and holds its one action, as on Threads. */}
      <PageBar
        title="Home"
        actions={
          <Button asChild variant="ghost" className={QUIET_BUTTON}>
            <Link to={KM_PATHS.firstOpen}>
              <Sparkles aria-hidden className="size-3.5" />
              See the first look again
            </Link>
          </Button>
        }
      />
      <div
        className={cn(
          "flex w-full flex-col gap-8 pb-10 pt-4",
          PAGE_EDGE,
          pageWidthClass.data,
        )}
      >
        <header>
          <h1 className="sr-only">Home</h1>
          <p className="max-w-[80ch] text-xs leading-5 text-text-secondary">
            What Harbor remembered for you, and where it came back.
          </p>
        </header>
        {/* Does memory pay: rules repeated, mistakes blocked, corrections
            learned. Nothing shows until one of them is above zero. */}
        <MemoryMeterStrip place="home" />
        {/* The same counts day by day, with the tokens the chats used. */}
        <MemoryWeekLine />
        <ImpactOverview pendingReview={pendingReview} />
      </div>
    </>
  );
}
