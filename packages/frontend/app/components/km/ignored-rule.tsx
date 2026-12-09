/**
 * The rule pane's lead for a rule agents ignore: one line with the command
 * they ran and how often, then Block it, with Watch and Ask first beside it.
 * It makes a guardrail through the Guardrails page's own calls
 * (`useBlockCommand`), with Undo on its toast, and shows the same thing as a
 * `harbor guardrails add` line.
 */
import { useState } from "react";

import { Check } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  type GuardrailMode,
  MODE_CHOICES,
  useBlockCommand,
} from "@/lib/api/guardrails";
import type { Finding, KnowledgeItemView } from "@/lib/api/knowledge-contract";

import { plainWords } from "./model";
import { harborCommand, TerminalLine } from "./terminal-line";

/** The command an open broken finding about one of these places would block. */
export function ignoredCommand(
  places: readonly KnowledgeItemView[],
  findings: readonly Finding[],
): string | null {
  for (const finding of findings) {
    if (finding.kind !== "broken" || finding.status !== "open") continue;
    const rule = finding.evidence[0];
    if (
      !rule ||
      !places.some(
        (p) => p.source.path === rule.path && p.source.line === rule.line,
      )
    )
      continue;
    for (const option of finding.options) {
      for (const change of option.changes) {
        if (change.type === "guardrail") return change.pattern;
      }
    }
  }
  return null;
}

/** `harbor guardrails add "<command>" [hold|block]`: Watch takes no word. */
export function blockCommandLine(command: string, mode: GuardrailMode): string {
  const word = mode === "BLOCK" ? ["block"] : mode === "HOLD" ? ["hold"] : [];
  return harborCommand("guardrails", "add", command, ...word);
}

const ACTION: Record<GuardrailMode, string> = {
  BLOCK: "Block it",
  HOLD: "Ask first",
  OBSERVE: "Watch it",
};

const DONE: Record<GuardrailMode, string> = {
  BLOCK: "Blocking",
  HOLD: "Asking first before",
  OBSERVE: "Watching",
};

export function IgnoredRule({
  item,
  command,
}: {
  item: KnowledgeItemView;
  command: string;
}): React.ReactElement {
  const [mode, setMode] = useState<GuardrailMode>("BLOCK");
  const [done, setDone] = useState<GuardrailMode | null>(null);
  const block = useBlockCommand();
  const times = item.brokenCount;
  return (
    <section
      aria-label="Agents ignore this rule"
      className="mt-3 grid gap-2.5 rounded-md border border-status-warning/40 bg-status-warning/10 p-3"
    >
      <p className="text-[13px] leading-5 text-text-primary">
        Agents ran{" "}
        <code className="rounded bg-muted px-1 py-px text-[12px]">
          {command}
        </code>{" "}
        {times === 1 ? "once" : `${times.toLocaleString()} times`} in 30 days
        though this rule says not to.
      </p>
      {done ? (
        <p className="flex items-center gap-1.5 text-[13px] text-status-success">
          <Check className="size-3.5" aria-hidden />
          {DONE[done]} {command}. Undo is on the message, or in Blocked
          commands.
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={block.isPending}
            aria-busy={block.isPending || undefined}
            onClick={() =>
              block.mutate(
                {
                  command,
                  mode,
                  // What the agent is told when it is stopped: the rule itself.
                  title: plainWords(item.text).trim().slice(0, 200),
                },
                { onSuccess: (made) => setDone(made.mode) },
              )
            }
          >
            {ACTION[mode]}
          </Button>
          <Tabs
            value={mode}
            onValueChange={(value) => {
              const choice = MODE_CHOICES.find((c) => c.mode === value);
              if (choice) setMode(choice.mode);
            }}
          >
            <TabsList
              aria-label="What happens when an agent runs it"
              className="h-8 p-0.5"
            >
              {MODE_CHOICES.map((choice) => (
                <TabsTrigger
                  key={choice.mode}
                  value={choice.mode}
                  className="h-7 px-2 text-xs"
                >
                  {choice.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
      )}
      <TerminalLine stacked command={blockCommandLine(command, mode)} />
    </section>
  );
}
