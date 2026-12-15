/**
 * The one Limits view: every installed agent and each of its accounts, every
 * usage window as a thin bar with its percent and when it resets, or "No
 * reading yet". Claude Code and Codex can take another account here ("Add
 * account"), signed in from the chat's terminal when a chat is open, else by
 * a command to run in any terminal.
 *
 * Shown where the composer's limit meter opens, and in Settings, Chats.
 */
import { useEffect, useRef, useState } from "react";

import { Plus } from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { KM_FOCUS } from "@/components/km/parts";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

import {
  ACCOUNT_VENDORS,
  accountsOf,
  addAccount,
  planKey,
  removeAccount,
  signInCommand,
  useAgentAccounts,
} from "./agent-accounts";
import { clockOf, percentOf, shortestFirst, shortLabel } from "./limit-relay";
import { useLivePlans } from "./live-plan";
import {
  type AgentAccount,
  logoIdOf,
  agentName,
  currentLimits,
  type PlanLimit,
} from "./model";
import { runInTerminal } from "./terminal-model";

const BUTTON = cn(
  "inline-flex h-6 select-none items-center gap-1 rounded-md px-1.5 text-2xs font-medium text-text-secondary outline-none transition-colors duration-press hover:bg-text-primary/[0.06] hover:text-text-primary disabled:pointer-events-none disabled:opacity-50 [&>svg]:size-3",
  KM_FOCUS,
);
const REMOVE = cn(BUTTON, "hover:bg-destructive/10 hover:text-destructive");

/**
 * The agents whose limits Harbor can read: Claude Code and Codex from their runs,
 * Copilot's monthly quotas from its chats, Antigravity from `agy usage`. Cursor,
 * Gemini CLI and OpenCode never say theirs.
 */
const REPORTS_LIMITS: readonly string[] = [
  "claude",
  "codex",
  "copilot",
  "antigravity",
];

/** "Cursor", "Cursor and OpenCode", "Cursor, Gemini CLI and OpenCode". */
function namesList(vendors: readonly string[]): string {
  const names = vendors.map(agentName);
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** A thin grey bar, filled to `percent`. */
export function LimitBar({
  percent,
  className,
}: {
  percent: number;
  className?: string;
}): React.ReactElement {
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-block h-1 w-10 flex-none overflow-hidden rounded-full bg-text-primary/10",
        className,
      )}
    >
      <span
        className="absolute inset-y-0 left-0 rounded-full bg-text-secondary"
        style={{ width: `${percent}%` }}
      />
    </span>
  );
}

/** "82% · resets 4:40 PM", or "82%" with no reset known. */
export function windowWords(limit: PlanLimit): string {
  const percent = `${percentOf(limit)}%`;
  return limit.resetsAt
    ? `${percent} · resets ${clockOf(limit.resetsAt)}`
    : percent;
}

/** "Resets Wed" or "Resets 4:40 PM"; null with no reset known. */
export function resetWords(limit: PlanLimit): string | null {
  return limit.resetsAt ? `Resets ${clockOf(limit.resetsAt)}` : null;
}

/** One window on one line: its name, a bar, the percent and when it resets. */
function WindowRow({ limit }: { limit: PlanLimit }): React.ReactElement {
  const percent = percentOf(limit);
  const reset = limit.resetsAt ? clockOf(limit.resetsAt) : null;
  return (
    <li
      className="flex items-center gap-2 text-xs"
      title={`${limit.label}: ${percent}% used${reset ? `, resets ${reset}` : ""}`}
    >
      <span className="w-12 flex-none text-text-secondary">
        {shortLabel(limit.label)}
      </span>
      <LimitBar percent={percent} className="h-1.5 min-w-0 flex-1" />
      <span className="w-9 flex-none text-right tabular-nums text-text-primary">
        {percent}%
      </span>
      {reset && (
        <span className="w-14 flex-none truncate text-right text-2xs text-text-tertiary">
          {reset}
        </span>
      )}
    </li>
  );
}

/** Each window of one account, or "No reading yet". */
function Windows({
  limits,
}: {
  limits: readonly PlanLimit[];
}): React.ReactElement {
  if (limits.length === 0) {
    return <p className="text-xs text-text-tertiary">No reading yet</p>;
  }
  return (
    <ul className="flex flex-col gap-1.5">
      {shortestFirst(limits).map((limit) => (
        <WindowRow key={limit.label} limit={limit} />
      ))}
    </ul>
  );
}

/** Open the chat's terminal and type the sign-in for an account; null when done, else why not. */
export async function signInHere(
  chatId: string,
  vendor: string,
  account: string,
): Promise<string | null> {
  const reply = await signInCommand(vendor, account);
  if (!reply.ok) return reply.error;
  runInTerminal(chatId, reply.command);
  return null;
}

function AddAccount({
  vendor,
  chatId,
}: {
  vendor: string;
  chatId: string | null;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [command, setCommand] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const agent = agentName(vendor);
  // The name field takes the cursor when it opens from "Add account".
  useEffect(() => {
    if (open) field.current?.focus();
  }, [open]);

  const add = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const reply = await addAccount(vendor, name);
    setBusy(false);
    if (!reply.ok) {
      setError(reply.error);
      return;
    }
    setName("");
    setOpen(false);
    if (chatId) {
      runInTerminal(chatId, reply.signIn);
      return;
    }
    setCommand(reply.signIn);
  };

  if (command) {
    return (
      <div className="mt-1.5 text-2xs text-text-secondary">
        <p>
          To sign in, run this in a terminal, or open a chat and pick Sign in
          from the account menu:
        </p>
        <code className="mt-1 block select-all break-all rounded-md border border-border bg-card px-2 py-1 font-mono text-text-primary">
          {command}
        </code>
        <button
          type="button"
          onClick={() => setCommand(null)}
          className={cn(BUTTON, "mt-1")}
        >
          Done
        </button>
      </div>
    );
  }
  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(BUTTON, "mt-1 -ml-1.5")}
      >
        <Plus aria-hidden />
        Add account
      </button>
    );
  }
  return (
    <form
      className="mt-1.5 flex flex-col gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        void add();
      }}
    >
      <div className="flex items-center gap-1.5">
        <Input
          ref={field}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Work, Personal"
          aria-label={`Name of the new ${agent} account`}
          maxLength={40}
          className="h-7 text-xs"
        />
        <button
          type="submit"
          disabled={busy || name.trim() === ""}
          className={cn(
            BUTTON,
            "h-7 flex-none whitespace-nowrap bg-text-primary px-2.5 text-background hover:bg-text-primary/90 hover:text-background",
          )}
        >
          {chatId ? "Add and sign in" : "Add"}
        </button>
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            setError(null);
          }}
          className={cn(BUTTON, "h-7 flex-none")}
        >
          Cancel
        </button>
      </div>
      <p className="text-2xs text-text-tertiary">
        A separate sign-in with its own limits. Chats and rules stay shared.
      </p>
      {error && (
        <p role="alert" className="text-2xs text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}

function AccountBlock({
  vendor,
  account,
  several,
  limits,
  chatId,
  manage,
}: {
  vendor: string;
  account: AgentAccount;
  several: boolean;
  limits: readonly PlanLimit[];
  chatId: string | null;
  manage: boolean;
}): React.ReactElement {
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-1">
      {several && (
        <div className="flex items-center gap-1">
          <span className="min-w-0 flex-1 truncate text-2xs font-medium text-text-secondary">
            {account.name}
          </span>
          {chatId && (
            <button
              type="button"
              onClick={() =>
                void signInHere(chatId, vendor, account.id).then(setError)
              }
              title={`Sign in to this ${agentName(vendor)} account in the chat's terminal`}
              className={BUTTON}
            >
              Sign in
            </button>
          )}
          {manage && !account.isDefault && (
            <button
              type="button"
              onClick={() =>
                void removeAccount(vendor, account.id).then((reply) =>
                  setError(reply.ok ? null : reply.error),
                )
              }
              title={`Forget this account in Harbor. Its sign-in stays in your keychain until you sign out of it.`}
              className={REMOVE}
            >
              Remove
            </button>
          )}
        </div>
      )}
      <Windows limits={limits} />
      {error && (
        <p role="alert" className="text-2xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

export function LimitsView({
  vendors,
  chatId = null,
  manage = false,
  compact = false,
  first,
}: {
  /** The agents shown, in the app's order (the installed ones). */
  vendors: readonly string[];
  /** The open chat, whose terminal signs in; null outside a chat. */
  chatId?: string | null;
  /** Show Remove on added accounts (Settings). */
  manage?: boolean;
  /** Only the readings, no Add account (the meter's popover; accounts are added in Settings). */
  compact?: boolean;
  /** The open agent's own windows, when the chat knows newer ones than the kept reading. */
  first?: { vendor: string; account: string; limits: readonly PlanLimit[] };
}): React.ReactElement {
  const all = useAgentAccounts();
  const keys = vendors.flatMap((vendor) =>
    accountsOf(vendor, all).map((each) => planKey(vendor, each.id)),
  );
  const readings = useLivePlans(keys);
  const limitsOf = (vendor: string, account: string): readonly PlanLimit[] => {
    if (
      first &&
      first.vendor === vendor &&
      first.account === account &&
      first.limits.length > 0
    ) {
      return first.limits;
    }
    return currentLimits({
      limits: readings.get(planKey(vendor, account))?.limits,
    });
  };
  // An agent with nothing to show and no account to add shares one line at the foot,
  // so four "No reading yet" rows do not bury the ones with a reading.
  const quiet = vendors.filter(
    (vendor) =>
      (compact || !ACCOUNT_VENDORS.includes(vendor)) &&
      accountsOf(vendor, all).every(
        (account) => limitsOf(vendor, account.id).length === 0,
      ),
  );
  const shown = vendors.filter((vendor) => !quiet.includes(vendor));
  // "No usage seen yet" only where a reading can come; the rest never report one.
  // The popover says neither: it shows readings and nothing else.
  const waiting = quiet.filter((vendor) => REPORTS_LIMITS.includes(vendor));
  const silent = quiet.filter((vendor) => !REPORTS_LIMITS.includes(vendor));
  return (
    <ul aria-label="Usage limits" className="flex flex-col gap-5">
      {shown.map((vendor) => {
        const id = logoIdOf(vendor);
        // The popover shows only what has a reading: an account with none is left out.
        const accounts = accountsOf(vendor, all).filter(
          (account) => !compact || limitsOf(vendor, account.id).length > 0,
        );
        const several = accounts.length > 1;
        return (
          <li key={vendor} className="flex flex-col gap-2.5">
            <span className="flex items-center gap-2 text-sm font-medium text-text-primary">
              {id && <AgentLogo id={id} size={16} />}
              <span className="truncate">{agentName(vendor)}</span>
            </span>
            <div className="flex flex-col gap-3">
              {accounts.map((account) => (
                <AccountBlock
                  key={account.id}
                  vendor={vendor}
                  account={account}
                  several={several}
                  limits={limitsOf(vendor, account.id)}
                  chatId={chatId}
                  manage={manage}
                />
              ))}
            </div>
            {!compact && ACCOUNT_VENDORS.includes(vendor) && (
              <AddAccount vendor={vendor} chatId={chatId} />
            )}
          </li>
        );
      })}
      {!compact && waiting.length > 0 && (
        <li className="text-xs text-text-tertiary">
          No usage seen yet from {namesList(waiting)}
        </li>
      )}
      {!compact && silent.length > 0 && (
        <li className="text-xs text-text-tertiary">
          {namesList(silent)} {silent.length === 1 ? "doesn't" : "don't"} report{" "}
          {silent.length === 1 ? "its" : "their"} limits
        </li>
      )}
    </ul>
  );
}
