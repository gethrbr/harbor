/**
 * "Would this be stopped?": `harbor check "<cmd>"` on the Blocked commands
 * page. The person types a command and reads which rule stops it and what the
 * agent would be told. The answer is the desktop app's `checkCommand()`, which
 * runs the CLI's own `harbor check --json`: nothing runs the command, and
 * nothing is sent. In a plain browser the box stays, with its button off.
 */
import { useId, useRef, useState } from "react";

import { ShieldQuestion } from "lucide-react";
import { useLocation } from "react-router";

import {
  CHECK_IN_APP_HINT,
  checkLines,
  type CheckLine,
} from "@/components/km/command-check";
import { LockedHint } from "@/components/km/locked-hint";
import { PAGE_CARD, PAGE_EDGE } from "@/components/km/page-frame";
import { projectIn } from "@/components/km/picked-project";
import { useMainCapabilities } from "@/components/km/project-menu";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { plainIpcText, RESTART_HARBOR } from "@/lib/desktop-ipc";
import { cn } from "@/lib/utils";

/** Long past any real command, and what the desktop app accepts. */
const LONGEST_COMMAND = 4000;

type Answer =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "answered"; lines: CheckLine[] }
  | { kind: "failed"; error: string };

/** Why the button is off, or null when the box can ask. */
function useLockedWhy(): string | null {
  const capabilities = useMainCapabilities();
  const bridge = typeof window === "undefined" ? undefined : window.harbor;
  if (!bridge) return CHECK_IN_APP_HINT;
  if (!bridge.checkCommand || capabilities === "failed") return RESTART_HARBOR;
  if (Array.isArray(capabilities) && !capabilities.includes("checkCommand")) {
    return RESTART_HARBOR;
  }
  return null;
}

export function CommandCheck({
  nameOf,
  bare = false,
  projectId,
}: {
  /** How the page names a rule the CLI names by its id; the id when it has no name. */
  nameOf?: (rule: string) => string;
  /** Drawn inside a popover: no card or page edge of its own. */
  bare?: boolean;
  /**
   * The project to check in, when the page knows it some other way than its
   * address (a chat's project on Threads); null checks every project.
   */
  projectId?: string | null;
}): React.ReactElement {
  const headingId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [command, setCommand] = useState("");
  const [answer, setAnswer] = useState<Answer>({ kind: "idle" });
  // Only the newest question's answer is shown.
  const asked = useRef(0);
  const picked = projectIn(useLocation().search);
  const project = projectId !== undefined ? projectId : picked;
  const lockedWhy = useLockedWhy();

  const check = (): void => {
    const typed = command.trim();
    const bridge = window.harbor;
    const ask = bridge?.checkCommand?.bind(bridge);
    if (typed === "" || !ask) {
      inputRef.current?.focus();
      return;
    }
    const mine = (asked.current += 1);
    setAnswer({ kind: "checking" });
    ask(typed, project).then(
      (reply) => {
        if (asked.current !== mine) return;
        setAnswer(
          reply.ok
            ? { kind: "answered", lines: checkLines(reply.projects, nameOf) }
            : { kind: "failed", error: reply.error },
        );
      },
      (err: unknown) => {
        if (asked.current !== mine) return;
        const said = err instanceof Error ? plainIpcText(err.message) : "";
        setAnswer({
          kind: "failed",
          error:
            said === ""
              ? "Harbor could not check this command. Try again, or restart Harbor."
              : said,
        });
      },
    );
  };

  const section = (
    <section
      aria-labelledby={headingId}
      className={cn("flex flex-col gap-2 px-4 py-3", !bare && PAGE_CARD)}
    >
      <h2 id={headingId} className="text-xs font-medium text-text-primary">
        Would this be stopped?
      </h2>
      <form
        className="relative"
        onSubmit={(event) => {
          event.preventDefault();
          if (lockedWhy === null) check();
        }}
      >
        <Input
          ref={inputRef}
          value={command}
          maxLength={LONGEST_COMMAND}
          aria-labelledby={headingId}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(event) => {
            setCommand(event.target.value);
            // The answer was about the command as it was.
            asked.current += 1;
            setAnswer({ kind: "idle" });
          }}
          placeholder="Type a command, like git push --force"
          className="h-8 bg-neutral-50 pl-3 pr-20 font-mono text-xs placeholder:font-sans placeholder:text-text-tertiary md:text-xs"
        />
        <span className="absolute right-0.5 top-1/2 inline-flex -translate-y-1/2">
          <LockedHint locked={lockedWhy !== null} hint={lockedWhy ?? ""}>
            <Button
              type="submit"
              variant="outline"
              size="sm"
              disabled={lockedWhy !== null || answer.kind === "checking"}
              className="h-7 px-2.5 text-xs"
            >
              Check
            </Button>
          </LockedHint>
        </span>
      </form>
      <div role="status" aria-live="polite" className="flex flex-col gap-1">
        {answer.kind === "checking" && (
          <p className="text-xs text-text-tertiary">Checking</p>
        )}
        {answer.kind === "failed" && (
          <p className="text-xs text-status-danger">{answer.error}</p>
        )}
        {answer.kind === "answered" &&
          answer.lines.map((line) => (
            <p
              key={`${line.where}:${line.verdict}`}
              className="text-xs text-text-primary"
            >
              {line.where !== "" && (
                <span className="text-text-secondary">In {line.where}: </span>
              )}
              {line.verdict}
              {line.told !== null && (
                <span className="text-text-secondary">
                  {" "}
                  The agent is told: {line.told}
                </span>
              )}
            </p>
          ))}
      </div>
    </section>
  );
  if (bare) return section;
  return <div className={cn(PAGE_EDGE, "flex-none pt-4")}>{section}</div>;
}

/**
 * "Would this be stopped?" as one quiet button in the search row that opens
 * the check in a popover, so the list starts at the top of the page.
 */
export function CommandCheckButton({
  nameOf,
}: {
  nameOf?: (rule: string) => string;
}): React.ReactElement {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="h-7 flex-none gap-1.5 px-2.5 text-xs"
        >
          <ShieldQuestion aria-hidden="true" className="size-3.5" />
          Would this be stopped?
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[440px] p-0">
        <CommandCheck nameOf={nameOf} bare />
      </PopoverContent>
    </Popover>
  );
}
