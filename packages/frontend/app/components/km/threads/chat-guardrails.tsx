/**
 * Harbor's guardrails (commands it stops or holds), used from a chat on
 * Threads, through the same reads and writes as the Blocked commands page:
 *
 * - `GuardrailsHere`: the Memory panel's list of the guardrails that apply in
 *   this chat's project, each with the page's own mode menu, a "Would this be
 *   stopped?" box, and the way to the page.
 * - `GuardCommandButtons` / `GuardCommandMenu`: "Always ask me" or "Always
 *   stop this" on a command, opening the page's own dialog with it filled in.
 * - `StoppedActions`: on a "Harbor stopped" line, the rule that did it, Allow
 *   once (`harbor allow-once`) and Turn off.
 *
 * Everything reads `ChatGuardrailsContext`; without it (a test, or a page that
 * does not provide it) none of this draws.
 */
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { ShieldPlus } from "lucide-react";
import { Link } from "react-router";

import { KM_FOCUS } from "@/components/km/parts";
import { KM_PATHS } from "@/components/km/paths";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  type Guardrail,
  type GuardrailMode,
  useGuardrails,
  useSetGuardrailMode,
} from "@/lib/api/guardrails";
import { type RepoBindingRow, useRepoBindings } from "@/lib/api/repo-bindings";
import { cn } from "@/lib/utils";
import { CommandCheck } from "@/routes/app/context/_guardrails/command-check";
import { ModeMenu } from "@/routes/app/context/_guardrails/status";
import {
  GuardrailDialog,
  type GuardrailFromCommand,
  matcherTitle,
} from "@/routes/app/context/guardrails";

import { sameProject } from "./handoffs";
import { ROW, ROW_HOVER, Section } from "./memory-card";
import type { AgentThread, ThreadBlock } from "./model";

/** What `harbor allow-once` answered, through the desktop app. */
export type AllowOnceReply =
  | { ok: true; subject: string; minutes: number }
  | { ok: false; error: string };

/** The bridge call Allow once uses; absent in a browser and in an app from before it. */
export interface GuardBridge {
  allowOnce?(code: string, because: string): Promise<AllowOnceReply>;
}

/** The two ways a command can be guarded from a chat. */
export type GuardMode = Extract<GuardrailMode, "HOLD" | "BLOCK">;

export interface ChatGuardrails {
  /** Every guardrail in the workspace; null while unread. */
  rules: readonly Guardrail[] | null;
  /** The read failed. */
  failed: boolean;
  /** The Space the open chat's project is bound to; null for none or unknown. */
  spaceId: string | null;
  /** The listed project the chat ran in, for "Would this be stopped?"; null when unknown. */
  projectId: string | null;
  /** Opens the Blocked commands dialog on a new rule for this command. */
  guard: (command: string, mode: GuardMode, why?: string) => void;
}

export const ChatGuardrailsContext = createContext<ChatGuardrails | null>(null);

export function useChatGuardrailsContext(): ChatGuardrails | null {
  return useContext(ChatGuardrailsContext);
}

/** The longest command a guardrail is made from as typed. */
export const MAX_GUARDED_COMMAND = 300;

/**
 * The command a guardrail can name, from a line an agent ran: the first
 * command of a chain (`a && b`, `a | b`, `a; b`), without leading `NAME=value`
 * settings. Null for nothing, a many-line script, or a long one.
 */
export function commandToGuard(line: string): string | null {
  if (line.includes("\n")) return null;
  const first = line.split(/\s*(?:&&|\|\||;|\|)\s*/)[0] ?? "";
  const words = first.trim().split(/\s+/).filter(Boolean);
  while (words.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] ?? "")) {
    words.shift();
  }
  const command = words.join(" ");
  if (command === "" || command.length > MAX_GUARDED_COMMAND) return null;
  return command;
}

/** The Space a chat's project is bound to, by its git remote; null for none. */
export function spaceOfThread(
  thread: Pick<AgentThread, "originUrl"> | null,
  bindings: readonly RepoBindingRow[] | undefined,
): string | null {
  if (!thread?.originUrl || !bindings) return null;
  return (
    bindings.find((row) => sameProject(thread.originUrl, row.originUrl))
      ?.spaceId ?? null
  );
}

const STRENGTH: Record<GuardrailMode, number> = {
  BLOCK: 0,
  HOLD: 1,
  OBSERVE: 2,
};

/**
 * The guardrails that apply in a project: every one for all projects, and
 * the ones filed in its Space. Strongest first, then by name.
 */
export function guardrailsHere(
  rules: readonly Guardrail[],
  spaceId: string | null,
): Guardrail[] {
  return rules
    .filter((rule) => rule.spaceId === null || rule.spaceId === spaceId)
    .sort(
      (a, b) =>
        STRENGTH[a.mode] - STRENGTH[b.mode] || a.title.localeCompare(b.title),
    );
}

/** The guardrail behind a stop, by the id the hook wrote; null for a built-in one. */
export function ruleOfBlock(
  rules: readonly Guardrail[] | null,
  ruleId: string,
): Guardrail | null {
  if (!rules || ruleId === "") return null;
  return (
    rules.find((rule) => rule.matcher.id === ruleId || rule.id === ruleId) ??
    null
  );
}

/** Where a rule's own pane opens on Blocked commands. */
export function rulePagePath(guardrail: Guardrail | null): string {
  return guardrail
    ? `${KM_PATHS.blocked}?rule=${encodeURIComponent(guardrail.id)}`
    : KM_PATHS.blocked;
}

/**
 * The page's side: the guardrails read once, the chat's Space, and the dialog
 * the guard buttons open. Render `dialog` anywhere on the page.
 */
export function useChatGuardrails(
  thread: AgentThread | null,
  projectId: string | null,
): { value: ChatGuardrails; dialog: React.ReactNode } {
  const rules = useGuardrails();
  const bindings = useRepoBindings();
  const [opened, setOpened] = useState<
    (GuardrailFromCommand & { key: number }) | null
  >(null);
  const spaceId = spaceOfThread(thread, bindings.data);
  const value = useMemo<ChatGuardrails>(
    () => ({
      rules: rules.data ?? null,
      failed: rules.isError && !rules.data,
      spaceId,
      projectId,
      guard: (command, mode, why) =>
        setOpened({ command, mode, title: why ?? "", key: Date.now() }),
    }),
    [rules.data, rules.isError, spaceId, projectId],
  );
  const dialog = opened ? (
    <GuardrailDialog
      key={opened.key}
      fromCommand={opened}
      open
      onOpenChange={(next) => {
        if (!next) setOpened(null);
      }}
    />
  ) : null;
  return { value, dialog };
}

const QUIET = "-my-0.5 h-7 flex-none px-2 text-xs text-text-secondary";

/** "Always ask me" and "Always stop this" as two quiet buttons, for a card. */
export function GuardCommandButtons({
  command,
  why,
}: {
  command: string;
  /** Words to start "What it tells the agent" with: the person's reason. */
  why?: string;
}): React.ReactElement | null {
  const guard = useChatGuardrailsContext();
  if (!guard) return null;
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        title={`Every agent asks you before it runs ${command}`}
        onClick={() => guard.guard(command, "HOLD", why)}
        className={QUIET}
      >
        Always ask me
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        title={`Every agent is refused ${command}`}
        onClick={() => guard.guard(command, "BLOCK", why)}
        className={QUIET}
      >
        Always stop this
      </Button>
    </>
  );
}

/** The same two choices as a small menu, for a command line in the chat. */
export function GuardCommandMenu({
  command,
  className,
}: {
  command: string;
  className?: string;
}): React.ReactElement | null {
  const guard = useChatGuardrailsContext();
  if (!guard) return null;
  return (
    <DropdownMenu>
      {/* A real tooltip, not the slow browser hint: a bare shield says
          nothing until you are told what it guards. */}
      <TooltipProvider delayDuration={300}>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Guard ${command}`}
                className={cn(
                  "size-5 flex-none rounded-md text-text-tertiary hover:text-text-primary [&_svg]:size-3.5",
                  KM_FOCUS,
                  className,
                )}
              >
                <ShieldPlus aria-hidden />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="top" className="text-xs">
            Guard this command
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuItem
          className="text-xs"
          onSelect={() => guard.guard(command, "HOLD")}
        >
          Always ask me first
        </DropdownMenuItem>
        <DropdownMenuItem
          className="text-xs"
          onSelect={() => guard.guard(command, "BLOCK")}
        >
          Always stop this
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function bridgeAllowOnce(): GuardBridge["allowOnce"] | null {
  if (typeof window === "undefined") return null;
  const bridge = window.harbor as GuardBridge | undefined;
  return bridge?.allowOnce ? bridge.allowOnce.bind(bridge) : null;
}

type AllowState =
  | { kind: "idle" }
  | { kind: "asking" }
  | { kind: "sending" }
  | { kind: "allowed"; minutes: number }
  | { kind: "failed"; error: string };

/**
 * Under a "Harbor stopped" line: the rule's own pane on Blocked commands,
 * Allow once (the call's code, with a reason, through `harbor allow-once`) and
 * Turn off (the rule goes to Observe: it counts and stops nothing; its toast
 * carries Undo).
 */
export function StoppedActions({
  block,
}: {
  block: ThreadBlock;
}): React.ReactElement | null {
  const guard = useChatGuardrailsContext();
  if (!guard) return null;
  return <StoppedActionsFor block={block} guard={guard} />;
}

function StoppedActionsFor({
  block,
  guard,
}: {
  block: ThreadBlock;
  guard: ChatGuardrails;
}): React.ReactElement {
  const setMode = useSetGuardrailMode();
  const [allow, setAllow] = useState<AllowState>({ kind: "idle" });
  const [why, setWhy] = useState("");
  const reasonRef = useRef<HTMLInputElement>(null);
  // The reason box takes the typing as soon as Allow once is pressed.
  useEffect(() => {
    if (allow.kind === "asking") reasonRef.current?.focus();
  }, [allow.kind]);
  const rule = ruleOfBlock(guard.rules, block.ruleId);
  const allowOnce = bridgeAllowOnce();
  const canAllow =
    allowOnce !== null && block.code !== null && block.outcome === "denied";

  const send = async (): Promise<void> => {
    const reason = why.trim();
    if (!allowOnce || block.code === null || reason === "") return;
    setAllow({ kind: "sending" });
    try {
      const reply = await allowOnce(block.code, reason);
      setAllow(
        reply.ok
          ? { kind: "allowed", minutes: reply.minutes }
          : { kind: "failed", error: reply.error },
      );
    } catch (failure) {
      setAllow({
        kind: "failed",
        error:
          failure instanceof Error && failure.message !== ""
            ? failure.message
            : "Harbor could not let it through. Try again, or restart Harbor.",
      });
    }
  };

  return (
    <div className="mt-1 flex flex-col gap-1">
      <div className="-ml-2 flex flex-wrap items-center gap-1">
        <Button
          asChild
          variant="ghost"
          size="sm"
          className={QUIET}
          title={
            rule
              ? "Open this rule on Blocked commands"
              : "A rule Harbor ships with. Open Blocked commands"
          }
        >
          <Link to={rulePagePath(rule)}>See rule</Link>
        </Button>
        {canAllow && allow.kind === "idle" && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setAllow({ kind: "asking" })}
            className={QUIET}
            title="Lets this exact call through one time, within 10 minutes. Your reason goes on the rule's record."
          >
            Allow once
          </Button>
        )}
        {rule && rule.mode !== "OBSERVE" && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={setMode.isPending}
            onClick={() =>
              setMode.mutate({ guardrailId: rule.id, mode: "OBSERVE" })
            }
            className={QUIET}
            title="Harbor stops nothing for this rule from now on, for every agent. It still counts each run."
          >
            Turn off
          </Button>
        )}
        {rule && rule.mode === "OBSERVE" && (
          <span className="px-2 text-xs text-text-tertiary">
            Turned off: Harbor only counts it now
          </span>
        )}
      </div>
      {(allow.kind === "asking" || allow.kind === "sending") && (
        <form
          className="flex items-center gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <Input
            ref={reasonRef}
            value={why}
            maxLength={200}
            onChange={(event) => setWhy(event.target.value)}
            aria-label="Why let it through? It goes on the rule's record"
            placeholder="Why let it through?"
            className="h-7 flex-1 text-xs md:text-xs"
          />
          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={why.trim() === "" || allow.kind === "sending"}
            className="h-7 px-2.5 text-xs"
          >
            {allow.kind === "sending" ? "Allowing" : "Allow"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setAllow({ kind: "idle" })}
            className={QUIET}
          >
            Cancel
          </Button>
        </form>
      )}
      {allow.kind === "allowed" && (
        <p role="status" className="text-xs leading-5 text-text-secondary">
          Allowed once for the next {allow.minutes} minutes. Ask the agent to
          run it again.
        </p>
      )}
      {allow.kind === "failed" && (
        <p role="alert" className="text-xs leading-5 text-status-danger">
          {allow.error}
        </p>
      )}
    </div>
  );
}

/** One guardrail that applies here, with the page's own mode menu. */
function HereRow({ rule }: { rule: Guardrail }): React.ReactElement {
  const what = matcherTitle(rule.matcher);
  return (
    <li className={cn(ROW, ROW_HOVER, "items-start py-1.5")}>
      <Link
        to={rulePagePath(rule)}
        title={`${rule.title}: ${what}`}
        className={cn("min-w-0 flex-1 rounded-sm", KM_FOCUS)}
      >
        <span
          dir="auto"
          className="line-clamp-2 text-xs leading-5 text-text-primary"
        >
          {rule.title}
        </span>
        <span className="block truncate font-mono text-2xs leading-5 text-text-tertiary">
          {what}
        </span>
        {rule.space && (
          <span className="block text-2xs leading-5 text-text-tertiary">
            Only in {rule.space.name}
          </span>
        )}
      </Link>
      <div className="flex-none">
        <ModeMenu guardrail={rule} label={rule.title} />
      </div>
    </li>
  );
}

/**
 * "Guardrails here" in the Memory panel: what Harbor stops or holds in this
 * chat's project, each changed in place, a command checked against them, and
 * the way to Blocked commands.
 */
export function GuardrailsHere(): React.ReactElement | null {
  const guard = useChatGuardrailsContext();
  if (!guard) return null;
  const here = guard.rules ? guardrailsHere(guard.rules, guard.spaceId) : null;
  return (
    <Section title="Guardrails here" count={here?.length}>
      {guard.failed && (
        <li className="py-1.5 text-xs leading-5 text-text-tertiary">
          Harbor could not read its guardrails just now.
        </li>
      )}
      {here?.length === 0 && (
        <li className="py-1.5 text-xs leading-5 text-text-tertiary">
          None apply here yet. Every agent runs any command.
        </li>
      )}
      {here?.map((rule) => (
        <HereRow key={rule.id} rule={rule} />
      ))}
      <li className="-mx-4">
        <CommandCheck bare projectId={guard.projectId} />
      </li>
      <li>
        <Link
          to={KM_PATHS.blocked}
          className={cn(
            ROW,
            ROW_HOVER,
            "w-[calc(100%+1rem)] text-xs text-text-secondary hover:text-text-primary",
            KM_FOCUS,
          )}
        >
          All blocked commands
        </Link>
      </li>
    </Section>
  );
}
