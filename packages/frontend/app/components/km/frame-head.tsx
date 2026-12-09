/**
 * The head of one project's or one agent's page (`projects.tsx`,
 * `agents.tsx`): one line that answers "who misses what here", the page's
 * one action, and a slim strip of the agents (or projects) that filters the
 * rules table under it to what that one misses.
 */
import { Link } from "react-router";

import { plainWords } from "@/components/km/model";
import { KM_FOCUS } from "@/components/km/parts";
import { KM_NAMES, KM_PATHS, needsPath } from "@/components/km/paths";
import { StateMark } from "@/components/km/setup/parts";
import type { Finding } from "@/lib/api/knowledge-contract";
import { cn } from "@/lib/utils";

export interface StripItem {
  key: string;
  icon: React.ReactNode;
  name: string;
  /** Rules it reads here. */
  reads: number;
  /** Rules it misses here; 0 when it reads them all. */
  misses: number;
  /** Nothing is written here for it to read. */
  empty: boolean;
  /** Why it misses them, in a sentence (the tooltip). */
  why?: string;
  /** Showing only what this one misses. */
  on: boolean;
  /** Where a click goes: its misses, or back to all when it is on. */
  to: string;
}

export function FrameHead({
  title,
  line,
  action,
  note,
  label,
  strip,
}: {
  /** The page's name: the bar shows it, screen readers get it as the heading. */
  title: string;
  line: string;
  action?: React.ReactNode;
  /** One quiet line under the header (things to look at, Harbor off). */
  note?: React.ReactNode;
  /** What the strip lists, for screen readers: "Agents here". */
  label: string;
  strip: readonly StripItem[];
}): React.ReactElement {
  return (
    <div className="flex-none border-t border-border">
      <h1 className="sr-only">{title}</h1>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-8 pb-3 pt-4">
        <p className="min-w-0 flex-1 text-[14px] leading-6 text-text-primary">
          {line}
        </p>
        {action}
      </div>
      {note && (
        <div className="-mt-1 px-8 pb-3 text-[13px] leading-5 text-text-tertiary">
          {note}
        </div>
      )}
      {strip.length > 0 && (
        <nav
          aria-label={label}
          // Wraps instead of scrolling: on an agent with seven projects the
          // last one ran off the window's edge ("animated-worlc"), with no
          // sign there were more.
          className="flex flex-wrap items-center gap-1 border-t border-border px-[22px] py-1.5"
        >
          {strip.map((item) => (
            <StripLink key={item.key} item={item} />
          ))}
        </nav>
      )}
    </div>
  );
}

function StripLink({ item }: { item: StripItem }): React.ReactElement {
  return (
    <Link
      to={item.to}
      replace
      aria-current={item.on || undefined}
      title={item.why}
      className={cn(
        "flex h-8 flex-none items-center gap-2 rounded-[7px] px-2.5 text-[13px] text-text-secondary transition-colors duration-fast ease-apple hover:bg-accent/60 hover:text-text-primary",
        item.on &&
          "bg-accent text-text-primary shadow-[inset_0_0_0_1px_hsl(var(--edge))]",
        KM_FOCUS,
      )}
    >
      {item.icon}
      <span className="font-medium text-text-primary">{item.name}</span>
      <span className="tabular-nums text-text-tertiary">
        {item.empty ? (
          "nothing here"
        ) : item.misses > 0 ? (
          <>
            misses{" "}
            <span className="font-medium text-status-warning">
              {item.misses}
            </span>
          </>
        ) : (
          `reads ${item.reads}`
        )}
      </span>
    </Link>
  );
}

/** "Codex and Copilot", "Codex, Cursor and Copilot". */
export function namesList(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The page's things to look at, in one quiet line: the first, linked to its
 * card in Needs you, and how many more wait there. Never a second header.
 */
export function LookAt({
  findings,
}: {
  findings: readonly Finding[];
}): React.ReactElement | null {
  const [first] = findings;
  if (!first) return null;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <StateMark state="missing" className="size-3" />
      <Link
        to={needsPath(first.id)}
        className={cn("truncate text-text-secondary hover:underline", KM_FOCUS)}
      >
        {plainWords(first.short)}
      </Link>
      {findings.length > 1 && (
        <Link
          to={KM_PATHS.needs}
          className={cn("flex-none hover:underline", KM_FOCUS)}
        >
          and {findings.length - 1} more in {KM_NAMES.toFix}
        </Link>
      )}
    </span>
  );
}

/** Quiet links in the note line: "12 notes", "See its skills". */
export function NoteLink({
  to,
  children,
}: {
  to: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <Link
      to={to}
      className={cn("hover:text-text-secondary hover:underline", KM_FOCUS)}
    >
      {children}
    </Link>
  );
}
