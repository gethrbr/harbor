/**
 * How far an upload has got: a thin bar and one line of words under it.
 * One file says "Uploading, 40%"; a batch says "2 of 5 uploaded, 48%", the
 * percent being the whole batch's.
 */
import { cn } from "@/lib/utils";

export interface UploadProgressValue {
  /** Files fully sent. */
  done: number;
  total: number;
  /** Whole percent of the file being sent now, 0 to 100. */
  current: number;
}

/** The batch as one number: finished files plus the share of the one in flight. */
export function overallPercent({
  done,
  total,
  current,
}: UploadProgressValue): number {
  if (total <= 0) return 0;
  const percent = Math.round((done * 100 + current) / total);
  return Math.min(100, Math.max(0, percent));
}

export function uploadProgressLabel(value: UploadProgressValue): string {
  const percent = overallPercent(value);
  if (value.total > 1) {
    return `${value.done} of ${value.total} uploaded, ${percent}%`;
  }
  // Every byte is sent and the server is still taking it in: "100%" alone
  // would read as done while the button is still working.
  return percent >= 100 ? "Uploaded, finishing up" : `Uploading, ${percent}%`;
}

interface UploadProgressProps {
  value: UploadProgressValue;
  className?: string;
}

export function UploadProgress({
  value,
  className,
}: UploadProgressProps): React.ReactElement {
  const label = uploadProgressLabel(value);
  const percent = overallPercent(value);
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {/* The words are the bar's `aria-valuetext`, so a screen reader hears
          the same sentence the line under it shows, once.
          Not `ui/progress.tsx`: it keeps `value` for its own fill and never
          hands it to the Radix root, so its bar has no `aria-valuenow`. */}
      <div
        role="progressbar"
        aria-label="Upload progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={label}
        className="h-1 w-full overflow-hidden rounded-full bg-neutral-150"
      >
        <div
          className="h-full rounded-full bg-primary transition-[width] duration-base ease-apple motion-reduce:transition-none"
          style={{ width: `${percent}%` }}
        />
      </div>
      <p aria-hidden className="text-xs tabular-nums text-text-tertiary">
        {label}
      </p>
    </div>
  );
}
