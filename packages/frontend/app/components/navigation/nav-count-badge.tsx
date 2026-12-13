/**
 * The count pill on a sidebar nav row, shared by every row that carries one.
 *
 * - `alert`: bright red (`--badge-alert`). Unread items addressed to the user.
 * - `queue`: a pale amber tint (`--badge-queue`). A count to work through,
 *   which can sit high for a week.
 * - `quiet`: the bare number in the row's meta grey. A standing count that is
 *   worth knowing but not urgent; red stays for what needs you now.
 */
export type NavCountTone = "alert" | "queue" | "ink" | "quiet";

const TONE_CLASS: Record<NavCountTone, string> = {
  alert: "bg-badge-alert font-semibold text-white",
  queue: "bg-badge-queue font-semibold text-badge-queue-foreground",
  /** The landing mock's count: an ink pill with paper words, no hue. */
  ink: "bg-text-primary font-semibold text-background",
  quiet: "font-medium text-text-tertiary",
};

export function NavCountBadge({
  count,
  tone,
  label,
}: {
  count: number;
  tone: NavCountTone;
  /** Noun for the hover title, e.g. "unread" - the pill truncates past 99. */
  label: string;
}): React.ReactElement | null {
  if (count <= 0) return null;

  return (
    <span
      // `min-w-4 px-1` rather than a fixed `w-4`: at three glyphs ("99+") a
      // square pill clips its own contents. `text-2xs` (11px) is the type floor.
      className={`ml-auto flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-2xs leading-none tabular-nums ${TONE_CLASS[tone]}`}
      title={`${count} ${label}`}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}
