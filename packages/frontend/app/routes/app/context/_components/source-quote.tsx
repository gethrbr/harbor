// Provenance: the receipt under a rule the extractor read out of a
// document.
//
// Lifted out of `recommendations.tsx`, where it was private. The inbox
// showed this receipt at the approval gate and `/knowledge` showed nothing
// afterwards, which is backwards: an approver has the source open in the next
// tab, and the person who finds the rule three months later does not. Both
// surfaces render one component for the same reason `context-format.ts` exists
// a receipt that disagrees with itself between two screens is worse than no
// receipt.

import { useEffect, useRef, useState } from "react";

import { FileText } from "lucide-react";
import { Link } from "react-router";

import { CONTEXT_REVIEW_PATH } from "@/lib/constants/routes";
import { cn } from "@/lib/utils";

/**
 * The uploaded document a rule was extracted from, plus the verbatim span it
 * rests on.
 *
 * The span is stored in `Convention.context` (`knowledge-source.service.ts`);
 * showing it means the approver does not have to trust a paraphrase. Two facts,
 * deliberately separate (the quote is what the rule rests on, the file is where
 * it came from), because a plausible-sounding rule with no quote is exactly the
 * row a reader should slow down on.
 *
 * The quote is not editable, and must not become so. Approve commits `body`;
 * `context` is evidence, and evidence you can edit is not evidence.
 *
 * Takes the two fields rather than a whole `Convention`, so the same receipt
 * can be rendered from a memory drawer or from a connector citation that has a
 * quote but no `Convention` row behind it.
 */
export function SourceQuote({
  source,
  quote,
}: {
  source: { id: string; name: string; fileName: string | null };
  quote: string | null;
}) {
  return (
    <div className="border-l-2 border-border pl-3">
      {quote ? (
        <p className="whitespace-pre-wrap text-xs italic leading-relaxed text-text-secondary">
          &ldquo;{quote}&rdquo;
        </p>
      ) : (
        // Extracted before the quote was captured. Said plainly rather than
        // hidden: "no receipt" is itself worth knowing.
        <p className="text-xs text-text-tertiary">
          No quote was captured for this one.
        </p>
      )}
      <p className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-text-tertiary">
        <FileText className="size-3 shrink-0" />
        <span className="truncate">{source.fileName ?? source.name}</span>
        <span>·</span>
        <Link
          to={`${CONTEXT_REVIEW_PATH}?sourceId=${source.id}`}
          className="hover:text-text-secondary hover:underline"
        >
          review every rule from this file
        </Link>
      </p>
    </div>
  );
}

/**
 * The verbatim excerpt a CONNECTOR proposal was distilled from
 * (`provenance.sourceQuote`), in the blockquote the document receipt above
 * wears, because it is the same claim: this is the text the rule rests on.
 *
 * Rendered by `/knowledge`'s Origin block and by `/review`'s open row, for the
 * reason this file exists: a receipt shown at the approval gate and not in the
 * library, or the other way round, is backwards.
 *
 * Clamped. `sourceQuote` is `z.string().min(1)` with NO maximum
 * (`distill-engine.ts`), so a quote pulled from a long PR body can run past the
 * panel. Four lines, then the reader asks for the rest.
 *
 * The toggle shows only when the clamp cut something. Measured, not guessed
 * from the length: a two-line quote in a wide panel offered "Show all" and
 * showed nothing more, while the same quote in a narrow one needs it.
 */
export function ConnectorQuote({ quote }: { quote: string }) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const textRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    const element = textRef.current;
    if (!element) return;
    const measure = (): void =>
      setOverflows(element.scrollHeight > element.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [quote, expanded]);

  return (
    <div className="border-l-2 border-border pl-3">
      <p
        ref={textRef}
        className={cn(
          "whitespace-pre-wrap text-xs italic leading-relaxed text-text-secondary",
          !expanded && "line-clamp-4",
        )}
      >
        &ldquo;{quote}&rdquo;
      </p>
      {/* Unclamped, nothing overflows, and the toggle stays to fold it back. */}
      {(overflows || expanded) && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 text-2xs text-text-tertiary transition-colors duration-fast ease-apple hover:text-text-secondary"
        >
          {expanded ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}
