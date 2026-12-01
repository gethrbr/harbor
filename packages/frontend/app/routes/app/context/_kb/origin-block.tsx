// Where a piece of knowledge came from: the `Origin` section of both knowledge
// drawers.
//
// It renders the document quote, the person's own words and a timeline
// (see `buildTimeline`).

import { CheckCircle2, FileText, Loader2, Sparkles, Star } from "lucide-react";

import { UserAvatar } from "@/components/ui/user-avatar";
import { authorLabel, type AtomAuthor } from "@/lib/api/atom-author";
import {
  type Recommendation,
  useRecommendation,
} from "@/lib/api/recommendations";
import { cn } from "@/lib/utils";

import { StatedByQuote } from "../_components/capture-evidence";
import { SourceQuote } from "../_components/source-quote";

function formatDate(dateStr: string): string {
  return new Date(dateStr).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
}

/** `email` is nullable: an external identity has a handle and no address. */
function displayName(user: {
  name: string | null;
  email: string | null;
}): string {
  if (user.name && user.name.trim()) return user.name;
  return user.email ? (user.email.split("@")[0] ?? user.email) : "Unknown";
}

/** The person whose own words a rule is, for the quote's byline. */
function statedByName(recommendation: Recommendation): string | null {
  return recommendation.originator
    ? displayName(recommendation.originator)
    : null;
}

/** The uploaded document a rule was read out of, and the span it rests on. */
export interface OriginDocument {
  source: { id: string; name: string; fileName: string | null };
  /** `Convention.context` - null on rows extracted before the quote was captured. */
  quote: string | null;
}

interface TimelineEvent {
  icon: React.ReactNode;
  label: string;
  date: string;
  highlight?: boolean;
}

/**
 * The events, built from the origin rather than from the corrections list.
 *
 * `recommendation.corrections` includes the landed rule itself, created with
 * `createdById: resolvedById`, so it would show the approver as the one who
 * "suggested" it. Two guards: the row is excluded by id, and anything created
 * at or after the proposal is excluded, which also covers a prior landed rule
 * archived by a re-approval. Genuine pre-proposal drafts are linked by
 * `createProposal` after they exist (`recommendation.service.ts`), so they
 * always predate the proposal.
 */
function buildTimeline(
  recommendation: Recommendation,
  selfId: string,
  author: AtomAuthor | null,
  autoApproved: boolean,
): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  const proposedAt = new Date(recommendation.createdAt).getTime();

  const drafts = (recommendation.corrections ?? [])
    .filter(
      (c) => c.id !== selfId && new Date(c.createdAt).getTime() < proposedAt,
    )
    .sort(
      (a, b) =>
        new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );

  if (drafts.length > 0) {
    for (const draft of drafts) {
      events.push({
        icon: <UserAvatar size="xxs" user={draft.createdBy} />,
        label: `${displayName(draft.createdBy)} suggested`,
        date: formatDate(draft.createdAt),
      });
    }
  } else if (recommendation.importedFrom) {
    // `harbor init`'s rules import: a repo file wrote the rule and the person
    // only carried it in. The queue's `provenanceForRec` draws the same line.
    const importer = recommendation.originator
      ? displayName(recommendation.originator)
      : recommendation.capturedBy;
    events.push({
      icon: <FileText className="size-3.5 text-chart-2" />,
      label: importer
        ? `Imported from ${recommendation.importedFrom} by ${importer}`
        : `Imported from ${recommendation.importedFrom}`,
      date: formatDate(recommendation.createdAt),
    });
  } else if (recommendation.originator) {
    // Agent capture (CLI): the resolved User, preferred over the `capturedBy`
    // token as the inbox does. A rule the person stated to their agent says so.
    const said = Boolean(recommendation.evidence?.statedBy);
    events.push({
      icon: <UserAvatar size="xxs" user={recommendation.originator} />,
      label: `${displayName(recommendation.originator)} ${said ? "said this" : "submitted this"}`,
      date: formatDate(recommendation.createdAt),
    });
  } else if (recommendation.capturedBy) {
    events.push({
      icon: <Sparkles className="size-3.5 text-muted-foreground" />,
      label: `Captured by ${recommendation.capturedBy}`,
      date: formatDate(recommendation.createdAt),
    });
  }

  // An auto-added rule never visited the queue: its proposal is resolved with
  // the capturing person as `resolvedBy`, so say it went live without review.
  if (autoApproved) {
    events.push({
      icon: (
        <CheckCircle2 className="size-3.5 text-[hsl(var(--certainty-green-text))]" />
      ),
      label: "Went live without review",
      date: formatDate(recommendation.resolvedAt ?? recommendation.createdAt),
    });
    return events;
  }

  events.push({
    icon: <Star className="size-3.5 text-chart-4" />,
    label: "Suggested on Review",
    date: formatDate(recommendation.createdAt),
    highlight: true,
  });

  if (recommendation.resolvedBy && recommendation.resolvedAt) {
    events.push({
      icon: (
        <CheckCircle2 className="size-3.5 text-[hsl(var(--certainty-green-text))]" />
      ),
      label: `${displayName(recommendation.resolvedBy)} approved`,
      date: formatDate(recommendation.resolvedAt),
    });
  }

  // No sync row: `injectionCount` is a sync-fetch counter (every active row is
  // bumped on every fetch), not an event.

  return events;
}

export interface OriginBlockProps {
  /** The proposal this row landed from - the key to its citation. Null = typed in by hand. */
  recommendationId: string | null;
  /** The row's own id, so it can be excluded from its own "who suggested this" list. */
  selfId: string;
  /**
   * Whose knowledge this is, the other person, or the external person who wrote
   * the source text (`atomAuthor`). Null when the row names nobody at all.
   *
   * Not `createdBy`, which on a connector row is the approver or the
   * integration owner, neither of whom wrote the text.
   */
  author: AtomAuthor | null;
  /** The uploaded document this rule was extracted from, when there is one. */
  document?: OriginDocument | null;
  /** The rule went live without the queue (`Convention.autoApproved`): no "proposed", no "approved". */
  autoApproved?: boolean;
}

export function OriginBlock({
  recommendationId,
  selfId,
  author,
  document,
  autoApproved = false,
}: OriginBlockProps) {
  const { data: recommendation, isLoading } =
    useRecommendation(recommendationId);

  // Only a row that HAS a proposal can be waiting on one. A hand-written rule
  // must not flash a spinner on its way to "Added by".
  if (recommendationId && isLoading) {
    return (
      <div className="flex items-center gap-2 text-xs text-text-tertiary">
        <Loader2 className="size-3 animate-spin" />
        Loading origin…
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {/* Not an `else`: a rule can carry a `knowledgeSource` receipt whether or
          not a proposal was ever raised for it. */}
      {document && (
        <SourceQuote source={document.source} quote={document.quote} />
      )}

      {/* The person's own words, when they stated this rule to their agent.
          Above the timeline for the reason the document receipt is: the quote
          is what the rule rests on, the timeline is who moved it. */}
      {recommendation?.evidence?.statedBy && (
        <StatedByQuote
          words={recommendation.evidence.statedBy}
          saidBy={statedByName(recommendation)}
          saidOn={recommendation.createdAt}
        />
      )}

      {recommendation ? (
        <Timeline
          events={buildTimeline(recommendation, selfId, author, autoApproved)}
        />
      ) : (
        // No proposal behind it (typed in by hand, or the proposal was cleared
        // by a `SetNull`). The author is still owed to the reader.
        !document &&
        author && (
          <p className="text-xs text-text-secondary">
            Added by{" "}
            <span className="text-text-primary">{authorLabel(author)}</span>
          </p>
        )
      )}
    </div>
  );
}

function Timeline({ events }: { events: TimelineEvent[] }) {
  return (
    // No `Origin` heading of its own. Both callers wrap this in a
    // `DrawerSection title="Origin"`, so a heading here renders two back to back
    // with nothing between them.
    //
    // No grey band and no `-mx-5` full bleed: a tint is for a container that
    // holds something, not for emphasis (the surface rule).
    <div className="flex flex-col">
      {events.map((event, i) => (
        <div key={i} className="flex items-start gap-2">
          <div className="flex flex-col items-center">
            <div className="mt-0.5 flex size-5 shrink-0 items-center justify-center">
              {event.icon}
            </div>
            {i < events.length - 1 && <div className="h-4 w-px bg-border" />}
          </div>
          <div className="flex items-baseline gap-1.5 pb-1">
            <span
              className={cn(
                "text-xs",
                event.highlight
                  ? "font-medium text-text-primary"
                  : "text-text-secondary",
              )}
            >
              {event.label}
            </span>
            <span className="text-xs text-text-tertiary">{event.date}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
