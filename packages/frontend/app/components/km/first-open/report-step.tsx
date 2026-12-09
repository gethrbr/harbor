/**
 * First look, step 5: what your agents load, and what goes wrong. Each line
 * shows only when it is true, in order of harm, with its own fix. One
 * primary, Open Harbor, lands on Needs you (Enter does the same).
 *
 * It marks First look seen only once it has shown a real scan, so a first
 * open that races the scan comes back next time.
 */
import { useEffect } from "react";

import { motion, useReducedMotion } from "framer-motion";
import { FileText, Share2 } from "lucide-react";

import { useFirstLookSeen } from "@/components/km/first-look-seen";
import type {
  FactLine,
  LearningLine,
  ReportLine,
} from "@/components/km/first-report";
import { KindTile } from "@/components/km/parts";
import { Button } from "@/components/ui/button";
import { KM_NAMES } from "@/lib/constants/km-names";
import { cn } from "@/lib/utils";

import { listVariants, riseVariants } from "./motion";
import { CARD, PRESS, Rise } from "./parts";

type Line =
  | { type: "finding"; line: ReportLine }
  | { type: "learning"; line: LearningLine }
  | { type: "fact"; line: FactLine };

/** The most lines the report shows. */
const MOST = 5;

export function ReportStep({
  lines,
  learning,
  facts,
  read,
  realScan,
  onFix,
  onLearn,
  onOpen,
}: {
  lines: ReportLine[];
  learning: LearningLine | null;
  /** What fills a thin report: the load, the rules files; or, with none, a first step. */
  facts: FactLine[];
  read: string;
  /** False when the server holds no scan: then it is not marked seen. */
  realScan: boolean;
  onFix: (line: ReportLine) => void;
  onLearn: (to: string) => void;
  onOpen: () => void;
}): React.ReactElement {
  const reduced = useReducedMotion() ?? false;
  const markSeen = useFirstLookSeen((s) => s.markSeen);
  useEffect(() => {
    if (realScan) markSeen();
  }, [realScan, markSeen]);

  // Broken rules first; then corrections the other agents never saw; then
  // the rest by harm. A thin Mac's facts follow, and the line about what
  // Harbor does with the next correction comes last.
  const [first, ...rest] = lines;
  const corrections = learning?.action ? learning : null;
  const forward = learning && !learning.action ? learning : null;
  const shown: Line[] = [
    ...(first?.key === "broken"
      ? [{ type: "finding" as const, line: first }]
      : []),
    ...(corrections ? [{ type: "learning" as const, line: corrections }] : []),
    ...(first && first.key !== "broken"
      ? [{ type: "finding" as const, line: first }]
      : []),
    ...rest.map((line) => ({ type: "finding" as const, line })),
    ...facts.map((line) => ({ type: "fact" as const, line })),
  ].slice(0, forward ? MOST - 1 : MOST);
  if (forward) shown.push({ type: "learning", line: forward });
  const anythingWrong = lines.length > 0 || Boolean(corrections);
  const noRules = facts.some((f) => f.key === "empty");
  const link = (entry: Line): { label: string; to: string } | null =>
    entry.type === "finding" ? null : entry.line.action;

  return (
    <div className="w-[640px] max-w-full">
      <Rise>
        <h1 className="text-2xl font-semibold leading-tight tracking-[-0.012em] text-text-primary">
          {anythingWrong
            ? "Here is what your agents load, and what goes wrong"
            : noRules
              ? "Your agents have no rules files yet"
              : "Here is what your agents load"}
        </h1>
      </Rise>
      <Rise>
        <p className="mt-2.5 text-sm text-text-tertiary">{read}</p>
      </Rise>

      {shown.length > 0 && (
        <motion.ul
          variants={listVariants(reduced)}
          className={cn(CARD, "mt-[22px]")}
        >
          {shown.map((entry) => (
            <motion.li
              key={entry.type === "learning" ? "learning" : entry.line.key}
              data-line={
                entry.type === "learning" ? "learning" : entry.line.key
              }
              variants={riseVariants(reduced)}
              className="grid grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-3 border-t-[0.5px] border-border px-3.5 py-3 first:border-t-0"
            >
              {entry.type === "finding" ? (
                <KindTile kind={entry.line.kind} className="mt-0 size-4" />
              ) : entry.type === "fact" ? (
                <FileText aria-hidden className="size-4 text-text-tertiary" />
              ) : (
                <Share2 aria-hidden className="size-4 text-text-tertiary" />
              )}
              <span className="min-w-0">
                <span className="block text-[13px] font-medium text-text-primary">
                  {entry.line.title}
                </span>
                {entry.line.detail && (
                  <span className="mt-0.5 block text-xs text-text-tertiary">
                    {entry.line.detail}
                  </span>
                )}
              </span>
              {entry.type === "finding" ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onFix(entry.line)}
                  className={`h-7 rounded-lg px-2.5 text-xs ${PRESS}`}
                >
                  {entry.line.action}
                </Button>
              ) : link(entry) ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const action = link(entry);
                    if (action) onLearn(action.to);
                  }}
                  className={`h-7 rounded-lg px-2.5 text-xs ${PRESS}`}
                >
                  {link(entry)?.label}
                </Button>
              ) : (
                <span />
              )}
            </motion.li>
          ))}
        </motion.ul>
      )}

      <Rise className="mt-[22px] flex items-center gap-2">
        <Button data-primary onClick={onOpen} className={`h-8 px-3 ${PRESS}`}>
          Open Harbor
        </Button>
      </Rise>
      <Rise>
        <p className="mt-3.5 text-xs text-text-tertiary">
          Each fix shows you the change first. Undo any time in{" "}
          {KM_NAMES.history}.
        </p>
      </Rise>
    </div>
  );
}
