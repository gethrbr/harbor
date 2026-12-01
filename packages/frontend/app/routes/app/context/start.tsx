/**
 * `/start` - Get started: a checklist of what makes Harbor work in a repo.
 *
 * Only the first part is counted: four steps in the order they happen (Spaces,
 * the command, one agent session, the first learning). "Go further" never nags.
 *
 * No step is ticked by a button. Each row is marked done by the state that
 * proves it, served by `GET .../context/getting-started`.
 *
 * `waiting` means a step's precondition is unmet, so it renders as "nothing
 * has arrived yet" with the one action that unblocks it, never as a to-do.
 */
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useQueryClient } from "@tanstack/react-query";
import { motion, useReducedMotion } from "framer-motion";
import { ChevronRight, Terminal, Upload } from "lucide-react";
import { Link, useSearchParams } from "react-router";

import { ClaudeIcon } from "@/assets/agents/ClaudeIcon";
import { CodexIcon } from "@/assets/agents/CodexIcon";
import { CopilotIcon } from "@/assets/agents/CopilotIcon";
import { CursorIcon } from "@/assets/agents/CursorIcon";
import { useAccountDialog } from "@/components/account/account-link";
import {
  CopyableCommand,
  useCopy,
} from "@/components/getting-started/copyable-command";
import { StartDoor } from "@/components/getting-started/start-door";
import { StepIcon } from "@/components/getting-started/step-icon";
import { gettingStartedStepTitle } from "@/components/getting-started/step-titles";
import { CreateSpaceDialog } from "@/components/spaces/create-space-dialog";
import { Button, type ButtonVariant } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { useContextInboxCount } from "@/lib/api/context-inbox-count";
import {
  isGettingStartedStepId,
  gettingStartedQueryKey,
  useAcknowledgeSpaces,
  useGettingStarted,
  visibleGettingStartedSteps,
  type GettingStartedStep,
  type GettingStartedStepId,
} from "@/lib/api/getting-started";
import { useUploadKnowledgeSource } from "@/lib/api/knowledge-sources";
import { useKnowledgeTree } from "@/lib/api/knowledge-tree";
import { useOutsideRepos } from "@/lib/api/outside-repos";
import {
  APP_HOME_PATH,
  CONTEXT_KNOWLEDGE_PATH,
  CONTEXT_REVIEW_PATH,
} from "@/lib/constants/routes";
import { SPRING_FAST, springOrFade } from "@/lib/motion";
import {
  AGENT_SETUP_PROMPT,
  CLI_INIT_COMMAND,
  CLI_PACKAGE,
  FIRST_TASK_PROMPT,
} from "@/lib/onboarding/cli-command";
import { sectionTitleClass } from "@/lib/type-roles";
import { cn } from "@/lib/utils";
import { OUTSIDE_REPOS_SETTINGS_PATH } from "@/lib/utils/outside-repos";
import { useWorkspaceStore } from "@/stores/workspaces";

import { ContextPage } from "./_components/context-primitives";

export function meta() {
  return [{ title: "Get started | Harbor" }];
}

/** What `POST /context/sources/upload` actually accepts (`knowledge-source.routes.ts`). */
const UPLOAD_ACCEPT = ".md,.txt,.csv,.pdf,.docx,.xlsx,.pptx,.html,.htm";

/** Part one's size, for the frame drawn before the first read lands. */
const PART_ONE_SIZE = 4;

/** How a second repo is turned on. `harbor` is the CLI's own name for itself. */
const BIND_COMMAND = "harbor bind";

/** The setup command. */
const initCommand = (): string => CLI_INIT_COMMAND;
/** The npm package the printed `npx` commands run. */
const cliPackage = (): string => CLI_PACKAGE;
/** Where a finished page sends you: Home. */
function NextStopLink(): React.ReactElement {
  return <Link to={APP_HOME_PATH}>Go to Home</Link>;
}

const stepAnchorId = (id: GettingStartedStepId): string => `step-${id}`;

// The title is shared with the rail. The summary is shown on a closed row.
const STEP_SUMMARIES: Partial<Record<GettingStartedStepId, ReactNode>> = {
  set_up_spaces: "Pick the Spaces your repos go into, or keep General.",
  // The closed row shows the command itself. Text only: the row is a button,
  // so the copy button stays in the open step.
  install_cli: (
    <>
      Run <code className="font-mono">{initCommand()}</code> in the repo you
      work in.
    </>
  ),
  first_session:
    "Do a real task in Claude Code, Codex, Cursor or GitHub Copilot, in that repo.",
  first_learning: "When your agent finishes a task, it saves what it learned.",
  bind_repo: "Harbor is on only in repos you bind.",
  write_rule: "The one thing you already know your agents keep getting wrong.",
  approve_learning:
    "Most learnings go live on their own. The few that need a person wait in Review.",
};

export default function StartPage() {
  // `force` because this is a DESTINATION: it must render for someone who
  // finished the checklist last week and navigated back to the URL.
  const { data, isLoading, dismiss, visible } = useGettingStarted({
    force: true,
    live: true,
  });
  /*
    `?step=` is how the sidebar card's step rows land here, with that step open
    and on screen. Read on every change, so a second row clicked while already
    on /start still moves.
  */
  const [searchParams] = useSearchParams();
  const stepParam = searchParams.get("step");
  const linkedStep = isGettingStartedStepId(stepParam) ? stepParam : null;
  /**
   * `undefined` until the reader opens or closes a row. Until
   * then the linked step, or else the first step that is not done, is open, so
   * the one thing to do is on screen without a click; it moves on by itself
   * when that step checks off.
   *
   * The choice remembers which link it was made under, so following a new
   * `?step=` drops it rather than the old choice winning over the new link.
   */
  const [choice, setChoice] = useState<{
    link: GettingStartedStepId | null;
    step: GettingStartedStepId | null;
  }>();
  const chosenStep = choice?.link === linkedStep ? choice.step : undefined;
  const setChosenStep = (step: GettingStartedStepId | null) =>
    setChoice({ link: linkedStep, step });
  const hasData = !!data;
  useEffect(() => {
    if (!linkedStep || !hasData) return;
    // A Go further step sits below the fold; the link promised it on screen.
    document
      .getElementById(stepAnchorId(linkedStep))
      ?.scrollIntoView({ block: "nearest" });
  }, [linkedStep, hasData]);

  // Shared with the sidebar row so the two can never disagree; see the
  // helper's own note. The count it returns is part one's.
  const view = data
    ? visibleGettingStartedSteps(data)
    : { steps: [], doneCount: 0, total: PART_ONE_SIZE };
  const working = view.steps.filter((step) => step.part === "working");
  const further = view.steps.filter((step) => step.part === "further");
  const finished = !!data && view.doneCount === view.total;
  // Only part one opens by itself. Go further waits to be asked.
  const nextStep = finished
    ? null
    : (working.find((step) => step.state !== "done")?.id ?? null);
  const openStep =
    chosenStep === undefined ? (linkedStep ?? nextStep) : chosenStep;
  const sessionDone = working.some(
    (step) => step.id === "first_session" && step.state === "done",
  );

  const row = (step: GettingStartedStep, index: number) => (
    <ChecklistRow
      key={step.id}
      step={step}
      index={index}
      doneLine={doneLineFor(
        step,
        data?.hostname ?? null,
        data?.connectedApp ?? null,
        sessionDone,
      )}
      open={openStep === step.id}
      onToggle={() => setChosenStep(openStep === step.id ? null : step.id)}
    />
  );

  return (
    <ContextPage
      title={finished ? "Harbor is working" : "Get started"}
      description={
        finished ? (
          <>
            Your agent gets your rules before each prompt and saves what it
            learns. Go further below, whenever you want.
          </>
        ) : (
          <>
            Four steps get Harbor working in the repo you work in. Each one
            checks itself off once it is actually true.
          </>
        )
      }
      // One action, in the header with the page's actions. Finished, it is
      // where to go next; before that, it takes the row out of the sidebar.
      actions={
        finished ? (
          <Button variant="primary" asChild>
            <NextStopLink />
          </Button>
        ) : visible ? (
          <Button variant="ghost" onClick={dismiss}>
            Hide from sidebar
          </Button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-8">
        <section className="flex flex-col gap-3">
          <h2 className={sectionTitleClass}>Get Harbor working</h2>
          {/* Finished, the title says it; a full bar and "3 of 3" repeat it. */}
          {!finished && (
            <ProgressHeader
              done={view.doneCount}
              total={view.total}
              isLoading={isLoading}
            />
          )}
          <StartDoor>
            <div className="divide-y divide-border">
              {isLoading && working.length === 0
                ? // Not "0 of 3": that is a claim we have not measured yet.
                  Array.from({ length: PART_ONE_SIZE }).map((_, index) => (
                    <div
                      key={index}
                      className="flex items-center gap-3 px-4 py-3"
                    >
                      <span className="size-4 flex-shrink-0 rounded-full bg-neutral-100" />
                      <span className="h-3 w-48 rounded-full bg-neutral-100" />
                    </div>
                  ))
                : working.map(row)}
            </div>
          </StartDoor>
        </section>

        {/* No count and no progress bar: part two is a menu, not a debt. */}
        {further.length > 0 && (
          <section className="flex flex-col gap-3">
            <h2 className={sectionTitleClass}>Go further</h2>
            <StartDoor>
              <div className="divide-y divide-border">
                {further.map((step, index) =>
                  row(step, working.length + index),
                )}
              </div>
            </StartDoor>
          </section>
        )}
      </div>
    </ContextPage>
  );
}

/**
 * The line a done row keeps under its title, or `null` for none.
 *
 * Only ② has one: "Signed in on <hostname>" is the receipt that `harbor
 * init` worked, and it names WHICH machine, minutes before any session. Its
 * second sentence is the next thing to do, so it goes once that is done too.
 */
function doneLineFor(
  step: GettingStartedStep,
  hostname: string | null,
  connectedApp: string | null,
  sessionDone: boolean,
): string | null {
  if (step.id !== "install_cli" || step.state !== "done") return null;
  // The machine first: someone with both is a coding-agent user, and the
  // laptop is the more specific answer to "which one counted".
  if (hostname) {
    return sessionDone
      ? `Signed in on ${hostname}.`
      : `Signed in on ${hostname}. Now open your agent in that repo.`;
  }
  if (connectedApp) {
    return sessionDone
      ? `${connectedApp} is connected.`
      : `${connectedApp} is connected. Now ask it something.`;
  }
  return null;
}

/**
 * `n of 3 done` and a bar, for part one only.
 *
 * `waiting` rows are in the denominator and never in the numerator. A
 * step nobody can complete yet is still a step; counting it as done to make the
 * bar look kinder would be the one thing this whole surface is built not to do.
 */
function ProgressHeader({
  done,
  total,
  isLoading,
}: {
  done: number;
  total: number;
  isLoading: boolean;
}) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs tabular-nums text-text-secondary">
        {/* A dash says we did not count this. A `0 of 3` on a workspace
            whose request has not landed says we counted and found nothing. */}
        {isLoading ? "—" : `${done} of ${total} done`}
      </span>
      {/* Green, not cobalt: cobalt means actionable (primary buttons, links),
          and the filled part of this bar is finished work. Same token as the
          ticks, so bar and icons read as one fact. */}
      <Progress
        value={isLoading || total === 0 ? 0 : (done / total) * 100}
        className="h-1"
        indicatorClassName="bg-status-success"
      />
    </div>
  );
}

function ChecklistRow({
  step,
  index,
  doneLine,
  open,
  onToggle,
}: {
  step: GettingStartedStep;
  index: number;
  /** What a done row still says under its title; `null` says nothing. */
  doneLine: string | null;
  open: boolean;
  onToggle: () => void;
}) {
  const reduced = useReducedMotion();
  const summary = STEP_SUMMARIES[step.id];
  const done = step.state === "done";
  // The one-liner pitches the step, so a done step drops it, and an open one
  // drops it because the paragraph below says it in full. A done step's own
  // line is a receipt, not a pitch, so it stays.
  const showSummary = done ? !!doneLine : !open;

  return (
    <div id={stepAnchorId(step.id)}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className={cn(
          "flex w-full items-start gap-3 px-4 py-3 text-left",
          "transition-colors duration-press ease-apple",
          "hover:bg-neutral-100 active:bg-neutral-150",
        )}
      >
        <StepIcon state={step.state} />
        <span className="min-w-0 flex-1">
          {/* A check, not a strike-through: a struck line reads as cancelled.
              A done step keeps its title, in plain weight. */}
          <span
            className={cn(
              "block text-sm text-text-primary",
              done ? "font-normal" : "font-medium",
            )}
          >
            {gettingStartedStepTitle(step.id)}
          </span>
          {showSummary && (
            <span className="mt-0.5 block text-xs text-muted-foreground">
              {done
                ? doneLine
                : step.state === "waiting"
                  ? "Nothing has arrived to review yet. On day one, that is expected."
                  : summary}
            </span>
          )}
        </span>
        {done && (
          <span className="mt-0.5 shrink-0 text-xs tabular-nums text-text-tertiary">
            {doneLabel(step.doneAt)}
          </span>
        )}
        <ChevronRight
          className={cn(
            "mt-0.5 size-4 flex-shrink-0 text-text-tertiary",
            "transition-transform duration-fast ease-apple",
            open && "rotate-90",
          )}
        />
      </button>

      {open && (
        <motion.div
          initial={{ opacity: 0, y: reduced ? 0 : -2 }}
          animate={{ opacity: 1, y: 0 }}
          transition={springOrFade(SPRING_FAST, reduced)}
          className="px-4 pb-4 pl-11"
        >
          <StepDetail step={step} index={index} />
        </motion.div>
      )}
    </div>
  );
}

/**
 * `Done Oct 3`, `Done Oct 10, 2025` from another year, or `Done` alone: a null
 * `doneAt` means no date, never epoch.
 *
 * The year is shown outside the current one, so an old date never reads as
 * a coming one.
 */
function doneLabel(doneAt: string | null): string {
  const date = doneAt ? new Date(doneAt) : null;
  if (!date || Number.isNaN(date.getTime())) return "Done";
  const thisYear = date.getFullYear() === new Date().getFullYear();
  return `Done ${date.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    ...(thisYear ? {} : { year: "numeric" }),
  })}`;
}

function StepDetail({
  step,
  index,
}: {
  step: GettingStartedStep;
  index: number;
}) {
  // One step is open at a time, so its door is the page's one primary. A done
  // step's door is secondary: once finished, the primary is the header's.
  // Every step's main action takes this. The alternatives beside a main
  // action ("General is enough for now", "Paste a config instead") stay quiet.
  const cta: ButtonVariant = step.state === "done" ? "secondary" : "primary";
  switch (step.id) {
    case "set_up_spaces":
      return <SpacesDetail state={step.state} cta={cta} />;
    case "install_cli": {
      return <AgentInstall cta={cta} />;
    }
    case "first_session":
      return <SessionDetail cta={cta} done={step.state === "done"} />;
    case "first_learning":
      return <LearningDetail cta={cta} done={step.state === "done"} />;
    case "bind_repo":
      return <RepoDetail />;
    case "write_rule":
      return <RuleDetail cta={cta} />;
    case "approve_learning":
      return <ApproveDetail state={step.state} cta={cta} />;
    default: {
      // An id this page has no copy for never gets here:
      // `visibleGettingStartedSteps` drops it before a row is drawn.
      return <p className="text-xs text-muted-foreground">Step {index + 1}.</p>;
    }
  }
}

/**
 * ① Spaces: the ones this workspace has, a way to make one in place, and a
 * way to say one is enough.
 *
 * A line under the list says where work outside a repo goes; the control
 * stays in Settings.
 */
function SpacesDetail({
  state,
  cta,
}: {
  state: GettingStartedStep["state"];
  cta: ButtonVariant;
}) {
  const workspace = useWorkspaceStore((s) => s.activeWorkspace);
  const { data: tree, isLoading } = useKnowledgeTree();
  const spaces = useMemo(() => tree?.spaces ?? [], [tree?.spaces]);
  const acknowledge = useAcknowledgeSpaces();
  const [creating, setCreating] = useState(false);
  const { data: outsideRepos } = useOutsideRepos();

  return (
    <div className="flex flex-col gap-3 text-sm text-muted-foreground">
      <p>
        A Space groups the repos that share rules, so your backend rules stay
        out of your mobile app. Your workspace starts with General.
      </p>
      {isLoading ? (
        <p className="text-xs">Loading your Spaces…</p>
      ) : (
        spaces.length > 0 && (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {spaces.map((space) => {
              return (
                <li
                  key={space.id}
                  className="flex items-center gap-3 px-3 py-2"
                >
                  <span aria-hidden className="text-base leading-none">
                    {space.icon ?? "◆"}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-text-primary">
                      {space.name}
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>
        )
      )}
      {/* Nothing until the read answers: "Off" before it would be a guess. */}
      {outsideRepos && (
        <p className="flex items-center gap-3 text-xs">
          <span className="min-w-0 flex-1">
            Folders that aren&apos;t a repo (scratch folders, training runs):{" "}
            {outsideRepos.space ? `go to ${outsideRepos.space.name}` : "Off"}.
          </span>
          <Link
            to={OUTSIDE_REPOS_SETTINGS_PATH}
            aria-label="Change where work outside a repo goes"
            className="shrink-0 text-xs text-text-secondary underline-offset-2 hover:text-text-primary hover:underline"
          >
            Change
          </Link>
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant={cta} size="sm" onClick={() => setCreating(true)}>
          New Space
        </Button>
        {state !== "done" && (
          <Button
            variant="secondary"
            size="sm"
            loading={acknowledge.isPending}
            onClick={() => acknowledge.mutate()}
          >
            General is enough for now
          </Button>
        )}
      </div>
      {workspace && (
        <CreateSpaceDialog
          open={creating}
          onOpenChange={setCreating}
          workspaceId={workspace.id}
          existingNames={spaces.map((space) => space.name)}
        />
      )}
    </div>
  );
}

/**
 * ② It says what it does, and stops there. `harbor init` signs in,
 * installs hooks and binds the repo; it reads nothing on its own. The session
 * and the learning are steps of their own because a card that implied this
 * one brings them would be the same defect as the connectors' green check.
 */
/**
 * The way round the CLI: Coding agents' copy-paste configs.
 * They open in the Account dialog over this page, so the step you were on
 * stays open behind them.
 */
function PasteConfigButton({
  className,
}: {
  className?: string;
}): React.ReactElement {
  const account = useAccountDialog();
  return (
    <Button
      className={className}
      onClick={() => account.open("agents")}
      size="sm"
      variant="link"
    >
      <Terminal className="!h-4 !w-4" />
      Paste a config instead
    </Button>
  );
}

/** The CLI route: one command in the repo, or an agent that runs it. */
function AgentInstall({ cta }: { cta: ButtonVariant }) {
  return (
    <div>
      <p className="text-sm text-muted-foreground">
        In the repo you work in, run{" "}
        <code className="font-mono text-xs">{initCommand()}</code>. It signs you
        in to Harbor on this machine, connects Claude Code, Codex, Cursor and
        GitHub Copilot, and turns Harbor on in this repo.
      </p>
      <CopyableCommand command={initCommand()} />
      {/* Copies `AGENT_SETUP_PROMPT`, the same step written for an agent; the
          label says what landed on the clipboard, because nothing else on the
          page changes. */}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <CopyForAgentButton
          text={AGENT_SETUP_PROMPT}
          label="Set up with your agent"
          variant={cta}
        />
        <PasteConfigButton />
      </div>
    </div>
  );
}

/**
 * Copies `text` for the person to paste into their agent, and says so: the
 * label is the only thing on the page that changes.
 */
function CopyForAgentButton({
  text,
  label,
  variant,
}: {
  text: string;
  label: string;
  variant: ButtonVariant;
}) {
  const [copied, copy] = useCopy(text);
  return (
    <Button size="sm" variant={variant} onClick={copy}>
      <AgentMarks />
      {copied ? "Copied. Paste it into your agent" : label}
    </Button>
  );
}

/**
 * The agents `harbor init` connects, as one overlapping row of marks.
 * Each sits on its own card-coloured disc so it reads on a primary fill and a
 * secondary one alike, in both themes.
 */
function AgentMarks() {
  const marks = [ClaudeIcon, CodexIcon, CursorIcon, CopilotIcon];
  return (
    <span aria-hidden className="flex -space-x-1">
      {marks.map((Mark, index) => (
        <span
          key={index}
          className="flex size-5 items-center justify-center rounded-full bg-card ring-1 ring-border"
        >
          <Mark className="size-3" />
        </span>
      ))}
    </span>
  );
}

/**
 * ③ The proof is in the terminal, not here: on the first prompt Harbor shows
 * the person its line, the one sign they see without opening this app. It
 * is Harbor's line, not the agent's reply. It ticks on the first call that
 * served the session (`injectionCount`, never a minted token).
 *
 * Cursor and Copilot CLI are told apart: their hooks have no place for that
 * line (`session-context.mjs`), so those users are pointed at this row's
 * tick, which their session-start recall does earn.
 */
function SessionDetail({ cta, done }: { cta: ButtonVariant; done: boolean }) {
  return (
    <div>
      <p className="text-sm text-muted-foreground">
        Open Claude Code, Codex, Cursor or GitHub Copilot in that repo and paste
        this first task. In Claude Code and Codex, the first prompt shows a line
        that starts with ⚓. Cursor and Copilot show no such line; this step
        ticks once it has worked.
      </p>
      {/* `FIRST_TASK_PROMPT` is the session and the learning, so one paste
          ticks this step and the next. */}
      <div className="mt-3">
        <CopyForAgentButton
          text={FIRST_TASK_PROMPT}
          label="Copy a first task"
          variant={cta}
        />
      </div>
      {/* The way out when it does not tick: `doctor` checks the sign-in, the
          hooks and the repo, and names the one that is missing. */}
      {!done && (
        <p className="mt-3 text-xs text-muted-foreground">
          Not ticking after a session? Run{" "}
          <code className="font-mono">npx {cliPackage()} doctor</code> in that
          repo. It says what is missing.
        </p>
      )}
    </div>
  );
}

/**
 * ④ The learning the agent saved, where it lives. Ticks on an agent capture
 * that is live, not on a rule typed by hand or one a connector proposed.
 *
 * "When it finishes a task", not "at the end of the session": the Stop
 * hook saves on the first turn that did real work, and a person waiting for a
 * session to end would wait for nothing.
 */
function LearningDetail({ cta, done }: { cta: ButtonVariant; done: boolean }) {
  // Until a learning lands, the first task is this step's primary and
  // Knowledge is where to look. Once one has landed, only Knowledge is left.
  if (done) {
    return (
      <div>
        <p className="text-sm text-muted-foreground">
          When your agent finishes a task, it saves what it learned. It shows up
          in Knowledge.
        </p>
        <Button variant={cta} size="sm" className="mt-3" asChild>
          <Link to={CONTEXT_KNOWLEDGE_PATH}>Knowledge</Link>
        </Button>
      </div>
    );
  }
  return (
    <div>
      <p className="text-sm text-muted-foreground">
        When your agent finishes a task, it saves what it learned, and it shows
        up in Knowledge. Nothing yet? Paste the first task into your agent: it
        saves three conventions about your code.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <CopyForAgentButton
          text={FIRST_TASK_PROMPT}
          label="Copy a first task"
          variant={cta}
        />
        <Button size="sm" variant="link" asChild>
          <Link to={CONTEXT_KNOWLEDGE_PATH}>Knowledge</Link>
        </Button>
      </div>
    </div>
  );
}

/**
 * ⑥ What binding a repo is, and how: Harbor is on only in repos you bind.
 *
 * `harbor bind` works for every repo with a remote.
 * The Spaces themselves are step ①'s; this row only says the command asks
 * which one when there are several.
 */
function RepoDetail() {
  return (
    <div className="flex flex-col gap-3 text-sm text-muted-foreground">
      <div>
        <p>
          Run <code className="font-mono text-xs">{BIND_COMMAND}</code> inside
          the repo. It asks which Space when you have more than one.
        </p>
        <CopyableCommand command={BIND_COMMAND} />
        <p className="mt-2 text-xs">
          No <code className="font-mono">harbor</code> command? Run{" "}
          <code className="font-mono">npx {cliPackage()} bind</code> instead.
        </p>
      </div>
    </div>
  );
}

/**
 * ⑩ The `waiting` arm is the whole point of this row.
 *
 * Upload is here because it is the only door whose extraction fires
 * immediately (`create()` dispatches it fire-and-forget), so it turns
 * "nothing has arrived" into something to approve without waiting on the next
 * agent session.
 */
function ApproveDetail({
  state,
  cta,
}: {
  state: GettingStartedStep["state"];
  cta: ButtonVariant;
}) {
  const waiting = useContextInboxCount();

  if (state !== "waiting") {
    return (
      <div>
        {/*
          This describes the default `hybrid` mode: most learnings are
          promoted at once and only some are held. Keep it in step with the
          Brain governance hint (`brain-governance-tab.tsx`). The reasons named
          are examples from `capture-policy.ts` `HOLD_REASONS`.
        */}
        <p className="text-sm text-muted-foreground">
          Most learnings go live as they are captured, and you can edit or
          archive them in Knowledge. One waits in Review only when a person
          should decide, such as one with a secret, an install step or a risky
          shell command, one with no Space, or a clash Harbor could not settle.
          Brain governance can make everything wait.
        </p>
        <Button variant={cta} size="sm" className="mt-3" asChild>
          <Link to={CONTEXT_REVIEW_PATH}>
            {waiting > 0 ? `Review ${waiting} waiting` : "Open Review"}
          </Link>
        </Button>
      </div>
    );
  }

  return (
    <div>
      <p className="text-sm text-muted-foreground">
        Learnings that need your call arrive from agent sessions and from each
        source you switch on. To skip the wait, upload one document, such as an
        ADR or a runbook: Harbor reads it as soon as it lands.
      </p>
      <UploadAction cta={cta} />
    </div>
  );
}

/** The document picker for the waiting Approve step. */
function UploadAction({ cta }: { cta: ButtonVariant }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const upload = useUploadKnowledgeSource();
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspace?.id) ?? "";
  const [reading, setReading] = useState(false);

  const onPick = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      // Reset first: picking the SAME file twice fires no `change` event
      // otherwise, so a failed upload could not be retried from the same row.
      event.target.value = "";
      if (!file) return;
      upload.mutate(
        { file },
        {
          onSuccess: () => {
            setReading(true);
            // Extraction is fire-and-forget server-side, so the row cannot
            // flip on this tick. Re-ask once after a delay rather than polling.
            window.setTimeout(() => {
              setReading(false);
              queryClient.invalidateQueries({
                queryKey: gettingStartedQueryKey(workspaceId),
              });
            }, 6000);
          },
        },
      );
    },
    [upload, queryClient, workspaceId],
  );

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept={UPLOAD_ACCEPT}
        onChange={onPick}
        className="hidden"
      />
      <Button
        variant={cta}
        size="sm"
        className="mt-3"
        loading={upload.isPending || reading}
        onClick={() => inputRef.current?.click()}
      >
        {upload.isPending || reading ? (
          "Reading…"
        ) : (
          <>
            <Upload className="!h-4 !w-4" />
            Upload a document
          </>
        )}
      </Button>
      <p className="mt-2 text-xs text-muted-foreground">
        .md · .txt · .csv · .pdf · .docx · .xlsx · .pptx · .html, up to 10MB
      </p>
    </>
  );
}

/** ⑧ */
function RuleDetail({ cta }: { cta: ButtonVariant }) {
  return (
    <div>
      <p className="text-sm text-muted-foreground">
        A rule is one sentence your agents should never get wrong, like a gotcha
        or a decision and its reason. Most are captured from real sessions, so
        write one yourself to see exactly what your agents receive.
      </p>
      {/* `?new=rule` lands on the library with the rule panel already open.
          The param is read by `use-knowledge-list`. */}
      <Button variant={cta} size="sm" className="mt-3" asChild>
        <Link to="/knowledge?new=rule">Write a rule</Link>
      </Button>
    </div>
  );
}

/**
 * The card the checklist is drawn on.
 *
 * It arrives, it does not appear. The earlier entrance, minus
 * the `delay` stagger - there is one card now, and staggering a single element
 * is a delay with no sequence to justify it. Collapses to a plain fade under
 * `prefers-reduced-motion`: the `y` is dropped from the VARIANT, because a
 * transition alone cannot remove a translation.
 */
