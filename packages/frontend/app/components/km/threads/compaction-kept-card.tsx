/**
 * Under a compaction in the chat: what the compaction dropped that Harbor sends back to the
 * agent with the next message (the prompt hook's `<kept_after_compact>`,
 * `cli/src/hooks/_kept-work.mjs`): the agent's plan, the files it changed, and the person's
 * asks word for word. Read off the chat's own transcript (`kept` on the compaction event);
 * when the chat held none of them, nothing shows and the quiet "Compacted the chat" line
 * stands alone. Grey like the plan card.
 */
import type { CompactionKept } from "./model";

/** The most asks the hook sends back, word for word (`KEPT_ASKS` in `_kept-work.mjs`). */
export const KEPT_ASKS = 10;

export interface KeptRow {
  label: string;
  value: string;
}

/** The card's rows, in the order the agent gets them; none when the chat held nothing. */
export function keptRows(kept: CompactionKept | undefined): KeptRow[] {
  if (!kept) return [];
  const rows: KeptRow[] = [];
  const plan = kept.plan ?? [];
  if (plan.length > 0) {
    const done = plan.filter((item) => item.done).length;
    const next = plan.find((item) => !item.done);
    rows.push({
      label: "The plan",
      value: next
        ? `${done} of ${plan.length} done; next: ${next.text}`
        : `all ${plan.length} done`,
    });
  }
  if (kept.files > 0) {
    rows.push({ label: "Files", value: `${kept.files} changed` });
  }
  if (kept.asks > 0) {
    rows.push({
      label: "Your asks",
      value:
        kept.asks > KEPT_ASKS
          ? `the last ${KEPT_ASKS} of ${kept.asks}, word for word`
          : kept.asks === 1
            ? "1, word for word"
            : `all ${kept.asks}, word for word`,
    });
  }
  return rows;
}

export function CompactionKeptCard({
  kept,
  agent,
}: {
  kept: CompactionKept | undefined;
  /** The chat's agent, as the chat names it ("Claude Code"). */
  agent: string;
}): React.ReactElement | null {
  const rows = keptRows(kept);
  if (rows.length === 0) return null;
  return (
    <section
      aria-label="What Harbor kept"
      className="mt-1 rounded-3xl border border-border bg-muted/50 pb-3"
    >
      <header className="px-3.5 pt-3">
        <h3 className="text-xs font-medium text-text-primary">
          Harbor kept what compaction drops
        </h3>
      </header>
      <p className="px-3.5 pt-1 text-xs leading-5 text-text-secondary">
        Sent back to {agent} with the next message.
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 px-3.5 pt-2 text-xs leading-5">
        {rows.map((row) => (
          <div key={row.label} className="contents">
            <dt className="text-text-tertiary">{row.label}</dt>
            <dd dir="auto" className="min-w-0 break-words text-text-secondary">
              {row.value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
