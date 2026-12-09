/**
 * The Blocked commands page's list parts. A row opens its pane beside the
 * list the way every page does (`km/side-pane.tsx`); the pane holds what the
 * row's actions were (Add, Mode, Edit, Delete, Remove), so the list itself is
 * read, not pressed.
 */

/**
 * The list's columns, the same for every group on the page so each column
 * starts at one x: the command, what it tells the agent, where, its status.
 * Below `lg`, or with a pane open beside the list, Where is given up (the
 * pane says it) and never the command.
 */
export const COMMAND_COLS =
  "grid-cols-[minmax(0,1fr)_minmax(0,1fr)_168px] lg:grid-cols-[260px_minmax(0,1fr)_200px_176px] group-data-[pane]/pane:grid-cols-[minmax(0,5fr)_minmax(0,6fr)_132px]";

/**
 * A row grows to two lines so "Why it is stopped" is read, not cut to
 * "This overwrites ..." (decided 2026-12-09). Rows stay 40px when it fits.
 */
export const ROW_TALL = "h-auto min-h-10 py-2";

/** "Why it is stopped": up to two lines, then cut. */
export const REASON_CELL =
  "line-clamp-2 min-w-0 text-sm leading-5 text-text-secondary";

/** The Where column's cell, in the column names and in every row. */
export const WHERE_CELL =
  "hidden min-w-0 lg:block group-data-[pane]/pane:hidden";

/** The command that opens a row's pane: the row's one tab stop. */
export const ROW_OPENER =
  "flex min-w-0 items-center gap-2.5 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card";

/**
 * A guardrail's sentence with its `code` spans set as code. The library
 * writes "exactly as `rm -rf` would", and the pane showed the backticks.
 */
export function WithCode({ text }: { text: string }): React.ReactElement {
  const parts = text.split(/`([^`\n]+)`/g);
  return (
    <>
      {parts.map((part, at) =>
        at % 2 === 1 ? (
          <code
            // The split alternates words and code: the place keys it.
            key={`${at}:${part}`}
            className="whitespace-nowrap rounded bg-muted px-1 font-mono text-[0.95em] text-text-primary"
          >
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}

/** The one placeholder a guardrail's safe command carries. */
const TARGETS = "{{targets}}";

/**
 * A guardrail's safe command, with `{{targets}}` shown as a readable
 * placeholder, and a line under it saying what the placeholder stands for.
 * The raw template read as a bug.
 */
export function RemedyCommand({
  run,
  className,
}: {
  run: string;
  className?: string;
}): React.ReactElement {
  const parts = run.split(TARGETS);
  return (
    <>
      <code className={className}>
        {parts.map((part, at) => (
          // The split alternates command and placeholder: the place keys it.
          <span key={`${at}:${part}`}>
            {at > 0 && (
              <span className="font-sans italic text-text-tertiary">
                &lt;files&gt;
              </span>
            )}
            {part}
          </span>
        ))}
      </code>
      {parts.length > 1 && (
        <p className="text-xs leading-relaxed text-text-tertiary">
          <span className="italic">&lt;files&gt;</span> is filled in with the
          paths the agent&apos;s own command named.
        </p>
      )}
    </>
  );
}
