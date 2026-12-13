/**
 * One file's unified diff, drawn for reading: the old and new line numbers in
 * a quiet gutter, a sign column, and the code in the data face, wrapped so a
 * long line never pushes the panel sideways. Added and removed lines take a
 * light wash of the success and danger tokens, with the sign in full colour,
 * so the diff reads without colour too. Big files draw in pages. A live rule
 * the change breaks is said in one line under the first hunk.
 */
import { memo, useMemo, useState } from "react";

import { ShieldAlert } from "lucide-react";

import { KM_FOCUS } from "@/components/km/parts";
import { cn } from "@/lib/utils";

import { type BrokenRule, type DiffLine, parsePatch } from "./changes-model";
import { OpenInEditorBar } from "./open-in-editor";

const MODE_WORDS: Record<BrokenRule["mode"], string> = {
  observe: "counted only",
  hold: "asks first",
  block: "blocked",
};

/** One rule the change breaks, in its own words on one line; the whole of it on hover. */
export function RuleLine({ rule }: { rule: BrokenRule }): React.ReactElement {
  return (
    <div
      data-rule={rule.ruleId}
      title={`${rule.text} (${MODE_WORDS[rule.mode]})`}
      className="flex min-w-0 items-center gap-1.5 border-b border-border px-3 py-1 font-sans text-xs text-text-secondary"
    >
      <ShieldAlert
        aria-hidden
        strokeWidth={1.75}
        className="size-3 flex-none text-status-warning"
      />
      <span className="flex-none text-text-tertiary">Rule:</span>
      <span className="min-w-0 truncate">{rule.text}</span>
    </div>
  );
}

/** Lines drawn at first, and added by each "Show more". */
export const DIFF_PAGE = 600;

const ROW_LOOK: Record<Exclude<DiffLine["kind"], "hunk">, string> = {
  add: "bg-status-success/[0.07] text-text-primary",
  del: "bg-status-danger/[0.07] text-text-primary",
  context: "text-text-secondary",
  note: "text-text-tertiary italic",
};

const SIGN: Record<Exclude<DiffLine["kind"], "hunk">, string> = {
  add: "+",
  del: "−",
  context: "",
  note: "",
};

const SIGN_LOOK: Record<Exclude<DiffLine["kind"], "hunk">, string> = {
  add: "text-status-success",
  del: "text-status-danger",
  context: "",
  note: "",
};

function numbers(line: DiffLine): [number | null, number | null] {
  if (line.kind === "add") return [null, line.newNo];
  if (line.kind === "del") return [line.oldNo, null];
  if (line.kind === "context") return [line.oldNo, line.newNo];
  return [null, null];
}

function DiffRow({ line }: { line: DiffLine }): React.ReactElement {
  if (line.kind === "hunk") {
    return (
      <div
        data-kind="hunk"
        className="flex min-w-0 items-baseline gap-2 border-y border-border bg-text-primary/[0.025] px-4 py-1 text-text-tertiary first:border-t-0"
      >
        <span className="flex-none">{line.text.replace(/ @@.*$/, " @@")}</span>
        {line.section && (
          <span className="min-w-0 truncate text-text-secondary">
            {line.section}
          </span>
        )}
      </div>
    );
  }
  const [oldNo, newNo] = numbers(line);
  return (
    <div
      data-kind={line.kind}
      className={cn(
        "grid grid-cols-[var(--gutter)_var(--gutter)_1.25rem_minmax(0,1fr)]",
        ROW_LOOK[line.kind],
      )}
    >
      <span className="select-none pr-2 text-right text-text-tertiary/80">
        {oldNo ?? ""}
      </span>
      <span className="select-none pr-2 text-right text-text-tertiary/80">
        {newNo ?? ""}
      </span>
      <span
        aria-hidden
        className={cn("select-none text-center", SIGN_LOOK[line.kind])}
      >
        {SIGN[line.kind]}
      </span>
      <span className="whitespace-pre-wrap pr-3 [overflow-wrap:anywhere]">
        {line.text === "" ? "​" : line.text}
      </span>
    </div>
  );
}

function RuleLines({
  rules,
}: {
  rules: readonly BrokenRule[] | undefined;
}): React.ReactElement | null {
  if (!rules || rules.length === 0) return null;
  return (
    <>
      {rules.map((rule) => (
        <RuleLine key={rule.ruleId} rule={rule} />
      ))}
    </>
  );
}

/** A row, and under the first hunk header the rules the change breaks. */
function DiffRowWithRules({
  line,
  rules,
}: {
  line: DiffLine;
  rules: readonly BrokenRule[] | undefined;
}): React.ReactElement {
  return (
    <>
      <DiffRow line={line} />
      <RuleLines rules={rules} />
    </>
  );
}

/** A file's diff. `patch` is git's unified diff for that one file. */
export const DiffView = memo(function DiffView({
  patch,
  cut,
  rules,
  openPath,
}: {
  patch: string;
  /** The patch stops early, so the last line says the rest is left out. */
  cut: boolean;
  /** Live rules the change breaks, said under the first hunk; absent when none. */
  rules?: readonly BrokenRule[];
  /** The file's whole path, for "Open in editor" over the diff; absent, no button. */
  openPath?: string;
}): React.ReactElement {
  const lines = useMemo(() => parsePatch(patch), [patch]);
  const [shown, setShown] = useState(DIFF_PAGE);
  const widest = useMemo(() => {
    let most = 0;
    for (const line of lines) {
      const [oldNo, newNo] = numbers(line);
      most = Math.max(most, oldNo ?? 0, newNo ?? 0);
    }
    return String(most).length;
  }, [lines]);
  const visible = lines.length > shown ? lines.slice(0, shown) : lines;
  const hidden = lines.length - visible.length;
  return (
    <div
      role="region"
      aria-label="Diff"
      style={
        {
          "--gutter": `calc(${Math.max(2, widest)}ch + 0.75rem)`,
        } as React.CSSProperties
      }
      className="font-mono text-2xs leading-[18px] [font-variant-ligatures:none] [tab-size:4]"
    >
      {openPath && <OpenInEditorBar path={openPath} />}
      {(rules?.length ?? 0) > 0 && visible[0]?.kind !== "hunk" && (
        <RuleLines rules={rules} />
      )}
      {visible.map((line, at) => (
        <DiffRowWithRules
          key={at}
          line={line}
          rules={at === 0 && line.kind === "hunk" ? rules : undefined}
        />
      ))}
      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setShown((now) => now + DIFF_PAGE)}
          className={cn(
            "flex h-8 w-full items-center justify-center border-t border-border font-sans text-xs text-text-secondary transition-colors duration-press hover:bg-text-primary/[0.04] hover:text-text-primary",
            KM_FOCUS,
          )}
        >
          Show {Math.min(hidden, DIFF_PAGE).toLocaleString("en-US")} more of{" "}
          {hidden.toLocaleString("en-US")} lines
        </button>
      )}
      {cut && hidden === 0 && (
        <p className="border-t border-border px-3 py-2 font-sans text-xs text-text-tertiary">
          The rest of this file is left out: the changes are over the 200 KB
          Harbor shows.
        </p>
      )}
    </div>
  );
});
