/**
 * Which account the chat's agent runs on: a property in the box's row, shown
 * only while the agent has two or more accounts (`agent-accounts.ts`). The
 * pick holds from the chat's next message. "Sign in" opens the chat's
 * terminal with the account's sign-in typed in.
 */
import { useRef, useState } from "react";

import * as PopoverPrimitive from "@radix-ui/react-popover";
import { Check, UserRound } from "lucide-react";

import {
  COMPOSER_CONTROL,
  ControlCaret,
} from "@/components/km/threads/composer";
import { PopoverSurface } from "@/components/km/threads/composer-motion";
import { cn } from "@/lib/utils";

import { accountsOf, useAgentAccounts } from "./agent-accounts";
import { signInHere } from "./limits-view";
import { agentName } from "./model";

export function AccountPicker({
  vendor,
  account,
  onPick,
  chatId = null,
  disabled = false,
}: {
  vendor: string;
  /** The account the chat runs on now. */
  account: string;
  onPick: (account: string) => void;
  /** The open chat, whose terminal signs in; null on a new chat. */
  chatId?: string | null;
  disabled?: boolean;
}): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const all = useAgentAccounts();
  const accounts = accountsOf(vendor, all);
  if (accounts.length < 2) return null;
  const current =
    accounts.find((each) => each.id === account) ?? accounts[0] ?? null;
  if (!current) return null;
  const agent = agentName(vendor);
  const choose = (id: string): void => {
    onPick(id);
    setOpen(false);
  };
  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setError(null);
      }}
    >
      <PopoverPrimitive.Trigger
        disabled={disabled}
        aria-label={`${agent} account: ${current.name}`}
        title={`Which ${agent} account this chat runs on`}
        className={COMPOSER_CONTROL}
      >
        <UserRound aria-hidden />
        {current.name}
        <ControlCaret />
      </PopoverPrimitive.Trigger>
      <PopoverSurface
        open={open}
        side="bottom"
        className="w-[15rem] py-1"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          list.current?.focus();
        }}
      >
        <div
          ref={list}
          role="radiogroup"
          aria-label={`${agent} account`}
          tabIndex={-1}
          onKeyDown={(event) => {
            const at = accounts.findIndex((each) => each.id === current.id);
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const by = event.key === "ArrowDown" ? 1 : -1;
              const next =
                accounts[(at + by + accounts.length) % accounts.length];
              if (next) onPick(next.id);
            } else if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              setOpen(false);
            }
          }}
          className="flex flex-col px-1 outline-none"
        >
          {accounts.map((each) => {
            const on = each.id === current.id;
            return (
              <div
                key={each.id}
                role="radio"
                aria-checked={on}
                aria-label={each.name}
                tabIndex={-1}
                onClick={() => choose(each.id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") choose(each.id);
                }}
                className={cn(
                  "flex cursor-default select-none items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-text-primary hover:bg-text-primary/[0.05]",
                  on && "bg-highlight",
                )}
              >
                <span className="min-w-0 flex-1 truncate">{each.name}</span>
                {on && (
                  <Check
                    aria-hidden
                    className="size-3.5 flex-none text-text-secondary"
                  />
                )}
              </div>
            );
          })}
        </div>
        {chatId && (
          <div className="mt-1 border-t border-border px-1 pt-1">
            <button
              type="button"
              onClick={() => {
                void signInHere(chatId, vendor, current.id).then((why) => {
                  setError(why);
                  if (why === null) setOpen(false);
                });
              }}
              className="flex w-full select-none items-center rounded-lg px-2 py-1.5 text-left text-xs text-text-secondary hover:bg-text-primary/[0.05] hover:text-text-primary"
            >
              Sign in to {current.name}
            </button>
            {error && (
              <p role="alert" className="px-2 pb-1 text-2xs text-destructive">
                {error}
              </p>
            )}
          </div>
        )}
      </PopoverSurface>
    </PopoverPrimitive.Root>
  );
}
