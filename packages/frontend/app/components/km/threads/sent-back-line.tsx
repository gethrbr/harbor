/**
 * "Harbor sent it back": at the end of a turn Harbor ran the guard's own
 * rules over what the turn did (the files it edited, the commands it ran),
 * found an armed rule the turn broke anyway, and sent the agent back once to
 * fix it. Drawn in the same family as "Harbor stopped" (`memory-lines.tsx`):
 * the same card, mark and rise, with the rule in its own words and the call
 * that broke it.
 */
import { Appear, CARD, Mark } from "./memory-lines";
import type { ThreadSentBack } from "./model";

const SUBJECT =
  "break-all rounded-md bg-muted px-1 py-px font-mono text-xs text-text-primary";

/** The call as the line shows it: a file without its "Edit " or "Write ", a command as it ran. */
export function sentBackSubject(sentBack: ThreadSentBack): string {
  return sentBack.via === "file"
    ? sentBack.subject.replace(/^(?:Edit|Write) /, "")
    : sentBack.subject;
}

export function ChatSentBack({
  sentBack,
}: {
  sentBack: ThreadSentBack;
}): React.ReactElement {
  return (
    <Appear>
      <div className={CARD}>
        <Mark />
        <div className="min-w-0 flex-1">
          <p dir="auto" className="text-sm leading-5 text-text-primary">
            <span className="font-medium">Harbor sent it back:</span> &ldquo;
            {sentBack.rule}&rdquo;
          </p>
          <p className="mt-0.5 text-xs leading-5 text-text-tertiary">
            {sentBack.via === "file" ? "The change to " : "Running "}
            <code className={SUBJECT}>{sentBackSubject(sentBack)}</code> broke
            it. A Harbor guardrail for this repo, in{" "}
            {sentBack.mode === "block" ? "Block" : "Hold"}.
          </p>
        </div>
      </div>
    </Appear>
  );
}
