/**
 * An ask Harbor answered for you, said in the chat as one quiet line instead
 * of a card: "Harbor allowed `npm test`, you allowed it earlier in this chat".
 * Harbor answers only what you already said yes to: "Allow for this chat" on
 * the same exact command (or tool) earlier in the chat, or your
 * `harbor allow-once` for this exact call. It also runs a shell command it can
 * prove only reads ("read only, so it ran without asking"). A grant from this
 * chat can be taken back from the line, so the next such call asks you again.
 */
import { useState } from "react";

import { HarbourMark } from "@/components/km/parts";
import { Button } from "@/components/ui/button";

import {
  type AutoAnswer,
  forgetAutoGrant,
  useAutoAnswers,
} from "./approvals-store";
import type { ApprovalAuto } from "./model";

/** Why Harbor could answer, as the line ends. */
export function allowedWhy(auto: ApprovalAuto): string {
  if (auto.why === "chat") return "you allowed it earlier in this chat";
  if (auto.why === "read-only") return "read only, so it ran without asking";
  const rule = auto.rule ? `rule: ${auto.rule.text}, ` : "";
  const reason = auto.reason ? ` (${auto.reason})` : "";
  return `${rule}you allowed it once with harbor allow-once${reason}`;
}

/** One line per thing allowed: the same grant on the same call twice is one line, "2 times". */
export interface AllowedLine {
  key: string;
  answer: AutoAnswer;
  times: number;
}

/** The chat's answers as lines, in the order they first came. */
export function allowedLines(
  answers: readonly AutoAnswer[],
): readonly AllowedLine[] {
  const lines: AllowedLine[] = [];
  const byKey = new Map<string, AllowedLine>();
  for (const answer of answers) {
    const { auto } = answer;
    // The same read twice is one line, "2 times"; each allow-once is its own.
    const source =
      auto.why === "read-only" ? "" : (auto.grantId ?? auto.autoId);
    const key = `${auto.why}\u0000${source}\u0000${auto.tool}\u0000${auto.detail}`;
    const known = byKey.get(key);
    if (known) {
      known.times += 1;
      known.answer = answer;
      continue;
    }
    const line = { key, answer, times: 1 };
    byKey.set(key, line);
    lines.push(line);
  }
  return lines;
}

export function HarborAllowedLine({
  line,
  onForget = forgetAutoGrant,
}: {
  line: AllowedLine;
  /** Forget the grant; true when it is gone. */
  onForget?: (answer: AutoAnswer) => Promise<boolean>;
}): React.ReactElement {
  const { answer, times } = line;
  const { auto, forgotten } = answer;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const canForget = auto.why === "chat" && auto.grantId !== null;
  const forget = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      if (!(await onForget(answer))) setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex min-h-7 items-center gap-2 py-0.5 text-xs leading-5 text-text-tertiary">
      <HarbourMark className="size-3 flex-none text-text-tertiary" />
      <p
        dir="auto"
        title={`Harbor allowed ${auto.detail}, ${allowedWhy(auto)}`}
        className="min-w-0 flex-1 truncate"
      >
        <span className="text-text-secondary">Harbor allowed</span>{" "}
        <code className="rounded-sm bg-muted px-1 font-mono text-2xs text-text-secondary">
          {auto.detail}
        </code>
        {times > 1 ? ` ${times} times` : ""}, {allowedWhy(auto)}
        {forgotten ? ". Asks you next time" : ""}
        {failed ? ". This app cannot forget it yet: restart Harbor" : ""}
      </p>
      {canForget && !forgotten && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          title={`The next ${auto.detail} in this chat asks you first`}
          onClick={() => void forget()}
          className="-my-0.5 h-6 flex-none px-2 text-xs text-text-secondary"
        >
          {busy ? "Forgetting" : "Ask next time"}
        </Button>
      )}
    </div>
  );
}

/** Every ask Harbor answered in this chat's latest run, one quiet line each. */
export function HarborAllowedLines({
  threadId,
}: {
  threadId: string;
}): React.ReactElement | null {
  const answers = useAutoAnswers(threadId);
  if (answers.length === 0) return null;
  return (
    <div className="mt-2 flex flex-col">
      {allowedLines(answers).map((line) => (
        <HarborAllowedLine key={line.key} line={line} />
      ))}
    </div>
  );
}
