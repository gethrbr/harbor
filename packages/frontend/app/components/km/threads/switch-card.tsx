/**
 * Where a chat moved to another agent: one quiet line says what Harbor
 * carried over ("Carried over to Codex: the last 12 messages, 3 of your
 * rules, 4 files mentioned"), read from the message the switch sent, and
 * "See what was sent" opens the exact text the new agent got.
 */
import { useState } from "react";

import { ChevronDown } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { ChatEvent } from "./chat-parts";
import { relayFrom } from "./limit-relay";
import { RelayTakeover } from "./relay-cards";
import { carriedLine, carriedSummary, splitSwitched } from "./switches";

export function SwitchCard({
  text,
  agent,
  vendor = null,
  at = null,
}: {
  /** The whole message the switch sent: what Harbor carried, then the person's words. */
  text: string;
  /** The agent it went to, as the chat names it ("Codex"). */
  agent: string;
  /** Its vendor id, for its logo on a relay's card. */
  vendor?: string | null;
  /** When it was sent, for a relay's "3:02 PM · Claude Code hit its 5-hour limit". */
  at?: string | null;
}): React.ReactElement | null {
  const [open, setOpen] = useState(false);
  const switched = splitSwitched(text);
  const summary = carriedSummary(text);
  if (!switched || !summary) return null;
  // A switch Harbor made because the agent ran out: the takeover card instead.
  const relay = relayFrom(switched.rest);
  if (relay) {
    return (
      <RelayTakeover
        from={relay}
        agent={agent}
        vendor={vendor}
        at={at}
        switched={switched}
        summary={summary}
      />
    );
  }
  return (
    <div data-switch-card>
      <ChatEvent>
        {carriedLine(switched, summary, agent)}
        {" · "}
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((was) => !was)}
          className={cn(
            "inline-flex items-center gap-0.5 rounded text-text-secondary hover:text-text-primary",
            KM_FOCUS,
          )}
        >
          See what was sent
          <ChevronDown
            aria-hidden
            className={cn(
              "size-3 transition-transform duration-press",
              open && "rotate-180",
            )}
          />
        </button>
      </ChatEvent>
      {open && (
        <pre
          aria-label="What Harbor sent"
          className="quiet-scrollbar mx-auto mb-1.5 max-h-80 max-w-[85%] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-card px-3 py-2 font-mono text-2xs leading-4 text-text-secondary"
        >
          {summary.sent}
        </pre>
      )}
    </div>
  );
}
