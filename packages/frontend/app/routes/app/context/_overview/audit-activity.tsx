// Activity feed surfacing
// every ContextEvent in the workspace. Reads from the audit-log endpoint,
// so any event kind the server writes shows here without code changes.
//
// The "Stories" surface (KnowledgeStories) tells the narrative arc of
// a single Recommendation; this surface is per-event, raw, and the basis
// for the History tab inside each Convention and Fact drawer.

import { formatDistanceToNow } from "date-fns";
import { CheckCircle2, History, XCircle } from "lucide-react";

import { Skeleton } from "@/components/ui/skeleton";
import {
  useContextEvents,
  type ContextAction,
  type ContextEvent,
  type ContextEntityType,
} from "@/lib/api/context-overview";
import { FACT_LABEL } from "@/lib/edition-copy";
import { cn } from "@/lib/utils";

import {
  CardBody,
  CardEmptyState,
  CardHeader,
  SectionCard,
} from "./section-card";

const ENTITY_LABEL: Record<ContextEntityType, string> = {
  CONVENTION: "Rule",
  FACT: FACT_LABEL,
  RECOMMENDATION: "Suggestion",
  KNOWLEDGE_SOURCE: "Source",
};

const ACTION_LABEL: Record<ContextAction, string> = {
  CREATE: "Created",
  APPROVE: "Approved",
  DISMISS: "Dismissed",
  EDIT: "Edited",
  ARCHIVE: "Archived",
  RESCOPE: "Re-scoped",
  OWNER_CHANGE: "Owner changed",
};

function ActionIcon({ action }: { action: ContextAction }) {
  switch (action) {
    case "APPROVE":
    case "CREATE":
      return (
        <CheckCircle2 className="size-3 text-[hsl(var(--certainty-green-text))]" />
      );
    case "DISMISS":
    case "ARCHIVE":
      return <XCircle className="size-3 text-destructive" />;
    default:
      return <History className="size-3 text-text-tertiary" />;
  }
}

function summarizeAfter(event: ContextEvent): string | null {
  const after = event.after as Record<string, unknown> | null;
  if (!after) return null;
  // CONVENTION-shaped APPROVE: body summary is most informative
  if (typeof after.body === "string" && after.body.length > 0) {
    return after.body;
  }
  // FACT: name is the carrier
  if (typeof after.name === "string" && after.name.length > 0) {
    return after.name;
  }
  return null;
}

interface AuditActivityProps {
  entityType?: ContextEntityType;
  entityId?: string;
  emptyTitle?: string;
  emptyDescription?: string;
  chrome?: "card" | "bare";
  title?: string;
  meta?: string;
}

export function AuditActivity({
  entityType,
  entityId,
  emptyTitle = "No activity yet",
  emptyDescription = "Approvals, dismissals and edits will appear here.",
  chrome = "card",
  title = "Activity log",
  meta,
}: AuditActivityProps) {
  const query = useContextEvents({ entityType, entityId, pageSize: 25 });

  const events = query.data?.pages.flatMap((p) => p.events) ?? [];

  const body = (() => {
    if (query.isLoading) {
      return (
        <CardBody>
          <div className="space-y-2">
            <Skeleton className="h-6 w-full rounded" />
            <Skeleton className="h-6 w-full rounded" />
            <Skeleton className="h-6 w-3/4 rounded" />
          </div>
        </CardBody>
      );
    }
    if (events.length === 0) {
      return (
        <CardEmptyState
          icon={History}
          title={emptyTitle}
          description={emptyDescription}
        />
      );
    }
    return (
      <CardBody className="gap-0 p-0">
        <ul className="divide-y divide-border">
          {events.map((event) => {
            const summary = summarizeAfter(event);
            const when = formatDistanceToNow(new Date(event.occurredAt), {
              addSuffix: true,
            });
            return (
              <li
                key={event.id}
                className="flex items-start gap-2 px-5 py-2.5 text-xs"
              >
                <span className="mt-0.5">
                  <ActionIcon action={event.action} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-text-primary">
                    <span className="font-medium">
                      {ACTION_LABEL[event.action] ?? event.action}
                    </span>
                    <span className="text-text-tertiary">·</span>
                    <span className="text-text-secondary">
                      {ENTITY_LABEL[event.entityType] ?? event.entityType}
                    </span>
                  </div>
                  {summary ? (
                    <p className="mt-0.5 truncate text-text-tertiary">
                      {summary}
                    </p>
                  ) : null}
                </div>
                <span className="shrink-0 text-text-tertiary">{when}</span>
              </li>
            );
          })}
        </ul>
        {query.hasNextPage ? (
          <div className="border-t border-border px-5 py-2">
            <button
              type="button"
              onClick={() => void query.fetchNextPage()}
              disabled={query.isFetchingNextPage}
              className={cn(
                "text-xs text-text-tertiary hover:text-text-primary",
                query.isFetchingNextPage && "opacity-50",
              )}
            >
              {query.isFetchingNextPage ? "Loading…" : "Load more"}
            </button>
          </div>
        ) : null}
      </CardBody>
    );
  })();

  if (chrome === "bare") return body;

  return (
    <SectionCard>
      <CardHeader title={title} meta={meta} />
      {body}
    </SectionCard>
  );
}
