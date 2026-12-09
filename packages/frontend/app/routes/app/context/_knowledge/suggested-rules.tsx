/**
 * What the agents asked for and this library does not contain.
 *
 * A toolbar control next to the drawer that fills a gap with a rule. It renders
 * nothing when no gap clears the floors.
 *
 * These are search words, not questions: the raw prompt is never stored, so the
 * copy says "searched for", never "asked".
 *
 * This module is the one owner of the react-query hooks.
 */
import { PopoverClose } from "@radix-ui/react-popover";
import { Sparkles, X } from "lucide-react";
import { Link } from "react-router";

import { ActionTooltip } from "@/components/ui/action-tooltip";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  useDismissUnansweredQuestion,
  useUnansweredQuestions,
  type UnansweredGroup,
} from "@/lib/api/unanswered-questions";
import { NEW_RULE_PATH } from "@/lib/constants/routes";

/**
 * How many gaps the panel lists before it stops.
 *
 * A popover costs no page space, so six fit; the footer always names the total
 * so a reader does not think they have seen it all.
 */
const VISIBLE = 6;

/**
 * Where a suggestion goes when you take it.
 *
 * `?asked=` carries the search words as the question, not as a rule body: the
 * drawer prints them above an empty field and hides its generic starters while
 * they are there.
 */
function writeItHref(group: UnansweredGroup): string {
  return `${NEW_RULE_PATH}&asked=${encodeURIComponent(group.terms.join(" "))}`;
}

/**
 * @param canDismiss Whether this person holds `knowledge.curate` at the
 *   workspace, the grant the dismiss route asks for. Without it the X is not
 *   drawn, rather than drawn and answered with a 403.
 */
export function SuggestedRules({ canDismiss }: { canDismiss: boolean }) {
  const { data } = useUnansweredQuestions();
  const dismiss = useDismissUnansweredQuestion();

  // `Array.isArray`, not a truthiness check. This renders inside the toolbar,
  // so a throw on a malformed payload (a string has `slice` but no `map`) would
  // take the whole library down. The hook normalizes; this is the second guard.
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  // Nothing cleared the floors means nothing to suggest, so the control is
  // gone rather than reading zero. A truncated read can only hide gaps, never
  // invent them, so a quiet control is still honest.
  if (groups.length === 0) return null;

  const shown = groups.slice(0, VISIBLE);

  return (
    <Popover>
      <PopoverTrigger asChild>
        {/* A secondary button in the page header. The label stays ink; only the
            sparkle is the sun mark, because a suggestion is Harbor speaking.
            It is a glyph, not a coloured pill: an orange pill in a grey
            toolbar would read as a warning about the page. */}
        <Button variant="secondary">
          {/* Sparkles is this app's "we worked this out for you" glyph. */}
          <Sparkles aria-hidden />
          {/* One text run, not a number beside a string: as two flex
              children the row's gap plus the string's leading space would
              double the space after the count. */}
          <span className="tabular-nums">
            {groups.length}{" "}
            {groups.length === 1 ? "suggested rule" : "suggested rules"}
          </span>
        </Button>
      </PopoverTrigger>
      {/* Focus the panel, not the first X. Radix focuses the first tabbable
          that is not a link, and every Write is a link, so that would be the
          top row's Dismiss. Tab still reaches every row. */}
      <PopoverContent
        align="end"
        className="w-[30rem] rounded-xl border-neutral-200 p-0"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus();
        }}
      >
        <div className="border-b border-border px-4 py-3">
          <p className="text-sm font-medium text-text-primary">
            Asked about, never answered
          </p>
          {/* The floors and the denominator ride with the rows: rows above a
              floor mean nothing without "out of how many" empty searches. */}
          <p className="mt-0.5 text-xs text-text-tertiary">
            Your agents searched for these and the brain had nothing. Shown at{" "}
            {data?.floors.terms} or more words, asked {data?.floors.asks} or
            more times from {data?.floors.sessions} or more sessions, out of{" "}
            {data?.emptyRecalls} empty{" "}
            {data?.emptyRecalls === 1 ? "search" : "searches"} in the last{" "}
            {data?.windowDays} days.
          </p>
        </div>
        <TooltipProvider delayDuration={250}>
          <ul className="max-h-80 overflow-y-auto">
            {shown.map((group) => (
              <li
                key={group.key}
                className="flex items-center gap-3 border-b border-border px-4 py-2 last:border-0"
              >
                {/* The words wrap in full so a reader can judge the whole
                  search. They run in the order asked, with no attempt to make
                  a sentence of them. `break-words` is for one long token,
                  which has nowhere else to break. */}
                <div className="min-w-0 flex-1">
                  <p className="break-words text-sm font-medium text-text-primary">
                    {group.terms.join(" ")}
                  </p>
                  <p className="mt-0.5 text-xs tabular-nums text-text-tertiary">
                    {group.asks} asks · {group.sessions} sessions
                  </p>
                </div>
                {/* A secondary button, not primary: a view has one primary and
                  there are several of these. A bordered control is loud enough
                  among plain text. */}
                {/* `PopoverClose`, because Write opens a drawer over this page
                  and the panel would otherwise stay open behind it. */}
                <PopoverClose asChild>
                  <Button
                    asChild
                    variant="secondary"
                    size="sm"
                    className="shrink-0"
                  >
                    <Link to={writeItHref(group)}>Write</Link>
                  </Button>
                </PopoverClose>
                {/* The other answer to a gap: it is not one. Workspace-wide and
                  permanent, with Undo in the toast; the inbox's Dismiss glyph,
                  so it reads the same. */}
                {canDismiss && (
                  <ActionTooltip label="Dismiss">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-7 shrink-0"
                      aria-label={`Dismiss ${group.terms.join(" ")}`}
                      onClick={() => dismiss.mutate(group)}
                    >
                      <X className="size-3" />
                    </Button>
                  </ActionTooltip>
                )}
              </li>
            ))}
          </ul>
        </TooltipProvider>
        {/* The panel says the list is cut and stops, with nothing to click; the
            floors sentence above already gave the total. */}
        {groups.length > VISIBLE && (
          <p className="border-t border-border px-4 py-2 text-xs text-text-tertiary">
            Showing {VISIBLE} of {groups.length}.
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
