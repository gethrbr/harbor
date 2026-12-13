/**
 * When a finished live answer may give way to the chat as read from disk.
 *
 * The live answer is drawn from what the agent printed; once it ends, the next
 * read of the chat takes its place. Copilot and Cursor write their chat file a
 * moment after the answer ends, so the first read after it can hold neither the
 * message nor the reply: retired on that read, the answer vanished and came back
 * a read later. It gives way only to a read that holds a reply after the message.
 */
import type { ThreadDetail } from "./model";
import type { LiveRun } from "./use-thread-run";

/** Leeway for clocks: the agent stamps the message a little after Harbor sent it. */
const CLOCK_SLACK_MS = 5000;

/** The words two texts are compared by: no spacing, at most the first 60 characters. */
function opening(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 60);
}

/**
 * Whether `detail` holds the answer to `run`: an agent message after the
 * person's message. Found by time where the agent stamps its messages, else by
 * the words of the message sent.
 */
export function readHoldsAnswer(
  detail: ThreadDetail | undefined,
  run: Pick<LiveRun, "prompt" | "sentAt" | "sentText">,
): boolean {
  if (!detail) return false;
  const messages = detail.messages;
  const sent = Date.parse(run.sentAt);
  if (Number.isFinite(sent)) {
    // The answer follows the message. An agent message stamped near the send but
    // before the message is the end of the answer before it ("Send now" goes
    // within seconds of it), and taken for this one it threw the new message away.
    const asked = messages.findIndex((message) => {
      const at = message.at === null ? Number.NaN : Date.parse(message.at);
      return (
        message.role === "user" &&
        Number.isFinite(at) &&
        at >= sent - CLOCK_SLACK_MS
      );
    });
    if (
      asked !== -1 &&
      messages.slice(asked + 1).some((message) => message.role === "agent")
    ) {
      return true;
    }
  }
  const words = [run.prompt, run.sentText ?? ""].map(opening).filter(Boolean);
  if (words.length === 0) return false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    // A message stamped before the send is an earlier one in the same words
    // ("continue" again), never this one: its reply is not this answer.
    const at = message.at === null ? Number.NaN : Date.parse(message.at);
    if (Number.isFinite(sent) && at < sent - CLOCK_SLACK_MS) return false;
    const said = opening(message.text);
    if (!words.some((word) => said.includes(word) || word.includes(said))) {
      continue;
    }
    return messages.slice(index + 1).some((later) => later.role === "agent");
  }
  return false;
}

/**
 * How long after an answer ends a read takes its place even when the check above
 * cannot find it there (a reader that shows the chat some other way).
 */
export const RETIRE_ANYWAY_MS = 15_000;

/**
 * Whether the chat as read takes the finished live answer's place: it holds the
 * answer, or the answer ended long ago and the read was taken after it ended. A
 * copy read before the end never does: coming back to a chat whose answer ended
 * while you were in another one, the copy kept from your send held no answer, and
 * taking it made the answer vanish until the next read.
 */
export function readTakesOver(
  read: ThreadDetail | undefined,
  readAt: number,
  run: Pick<LiveRun, "prompt" | "sentAt" | "sentText" | "heardAt">,
  now: number,
): boolean {
  if (!read) return false;
  if (readHoldsAnswer(read, run)) return true;
  const doneAt = run.heardAt ?? Date.parse(run.sentAt);
  return now - doneAt > RETIRE_ANYWAY_MS && readAt >= doneAt;
}
