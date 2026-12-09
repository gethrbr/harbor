/**
 * `/knowledge/how-tos/:howToId`: one how-to, the text agents get, and every
 * version of it.
 *
 * An agent's edit goes live at once,
 * unless it adds a link, an install, a risky command or a secret the live
 * page did not have. That edit waits here for
 * Approve or Decline, and agents keep the previous version until then.
 *
 * The text is the agents' words, so it is rendered as plain text with its
 * line breaks, never as HTML.
 */
import { Fragment, useState } from "react";

import { isAxiosError } from "axios";
import { AlertTriangle, Bot, Check, ChevronRight, X } from "lucide-react";
import { useNavigate, useParams } from "react-router";

import { LoadError } from "@/components/shared/load-error";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { UserAvatar } from "@/components/ui/user-avatar";
import {
  type HowToDetail,
  type HowToRevision,
  useApproveHowToRevision,
  useArchiveHowTo,
  useHowTo,
  useRejectHowToRevision,
  useRevertHowTo,
} from "@/lib/api/how-tos";
import { HOW_TOS_LIST_PATH } from "@/lib/constants/routes";
import { cn } from "@/lib/utils";

import {
  GroupHeader,
  HarborPage,
  TABLE_HEAD_CLASS,
} from "./_components/harbor-page";
import {
  avatarUser,
  heldBecause,
  revisionAuthorName,
  timeAgo,
  times,
} from "./_how-tos/how-to-format";

export function meta() {
  return [{ title: "How-to | Harbor" }];
}

/** The status a version shows in the Versions table. */
export function versionStatusLabel(
  revision: HowToRevision,
  howTo: Pick<HowToDetail, "version" | "status">,
): string {
  if (revision.status === "HELD") return "Waiting";
  if (revision.status === "REJECTED") return "Declined";
  if (revision.version === howTo.version && howTo.status === "ACTIVE") {
    return "Live now";
  }
  if (revision.version === howTo.version && howTo.status === "ARCHIVED") {
    return "Last live";
  }
  return "Earlier";
}

/** Whether this revision is a live version a person can restore. */
export function canRevertTo(
  revision: HowToRevision,
  howTo: Pick<HowToDetail, "version">,
): boolean {
  return revision.status === "LIVE" && revision.version !== howTo.version;
}

/** Plain text, line breaks kept. React escapes it; nothing is parsed as HTML. */
function HowToText({ text }: { text: string }) {
  return (
    <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-text-primary">
      {text}
    </div>
  );
}

function Facts({ howTo }: { howTo: HowToDetail }) {
  const facts: React.ReactNode[] = [
    howTo.spaceName ?? "No Space",
    howTo.status === "PENDING" ? "Not live yet" : `Version ${howTo.version}`,
    `Opened ${times(howTo.openCount)}`,
    `Used ${times(howTo.citedCount)}`,
  ];

  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 text-xs text-text-tertiary">
      {facts.map((fact, index) => (
        <span key={index} className="flex items-center gap-2">
          {fact}
          <span aria-hidden className="text-text-tertiary">
            ·
          </span>
        </span>
      ))}
      <span
        className="flex items-center gap-1.5"
        title={new Date(howTo.updatedAt).toLocaleString()}
      >
        Last edited
        {howTo.lastEditor ? (
          <>
            {" by "}
            <UserAvatar size="xxs" user={avatarUser(howTo.lastEditor)} />
            {howTo.lastEditor.name},
          </>
        ) : null}{" "}
        {timeAgo(howTo.updatedAt)}
      </span>
    </p>
  );
}

function HeldNotice({
  howTo,
  revision,
  canAct,
}: {
  howTo: HowToDetail;
  revision: HowToRevision;
  canAct: boolean;
}) {
  const [showText, setShowText] = useState(true);
  const approve = useApproveHowToRevision();
  const reject = useRejectHowToRevision();
  const navigate = useNavigate();
  const deciding = approve.isPending || reject.isPending;
  const params = { howToId: howTo.id, version: revision.version };
  const textId = `held-version-${revision.version}`;

  const madeOn =
    revision.baseVersion !== null &&
    howTo.status !== "PENDING" &&
    revision.baseVersion !== howTo.version
      ? ` It was made on version ${revision.baseVersion}.`
      : "";

  return (
    <section
      aria-label={`Version ${revision.version} waits for a person`}
      className="rounded-lg border-[0.5px] border-border bg-muted p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <AlertTriangle
          aria-hidden
          className="mt-0.5 size-3.5 shrink-0 text-status-warning"
        />
        <div className="min-w-0 flex-1 space-y-1 text-sm">
          <p className="font-medium text-text-primary">
            Version {revision.version} waits for a person because{" "}
            {heldBecause(revision.heldReason)}.
          </p>
          <p className="text-text-secondary">
            {howTo.status === "PENDING"
              ? "Agents get nothing from this how-to until then."
              : `Agents keep getting version ${howTo.version} until then.`}
            {madeOn}
          </p>
        </div>
        {canAct ? (
          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              className="text-status-success hover:text-status-success"
              disabled={deciding}
              onClick={() => approve.mutate(params)}
            >
              <Check />
              Approve
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={deciding}
              onClick={() =>
                // A page that never went live goes with its only edit.
                reject.mutate(params, {
                  onSuccess: (page) => {
                    if (!page) navigate(HOW_TOS_LIST_PATH);
                  },
                })
              }
            >
              <X />
              Decline
            </Button>
          </div>
        ) : null}
      </div>

      <Button
        variant="ghost"
        size="sm"
        className="-ml-2.5 mt-2"
        aria-expanded={showText}
        aria-controls={textId}
        onClick={() => setShowText((open) => !open)}
      >
        <ChevronRight
          aria-hidden
          className={cn("transition-transform", showText && "rotate-90")}
        />
        {showText
          ? `Hide version ${revision.version}`
          : `Show version ${revision.version}`}
      </Button>
      {showText ? (
        <div id={textId} className="mt-2 space-y-3 rounded-lg bg-card p-3">
          {revision.title !== howTo.title ? (
            <p className="text-sm text-text-secondary">
              New title:{" "}
              <span className="text-text-primary">{revision.title}</span>
            </p>
          ) : null}
          {revision.whenToUse !== howTo.whenToUse ? (
            <p className="text-sm text-text-secondary">
              New when:{" "}
              <span className="text-text-primary">{revision.whenToUse}</span>
            </p>
          ) : null}
          <HowToText text={revision.body} />
        </div>
      ) : null}
    </section>
  );
}

function RevisionAuthor({ revision }: { revision: HowToRevision }) {
  const name = revisionAuthorName(revision);
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {!revision.author ? (
        <Bot aria-hidden className="size-3.5 shrink-0 text-text-tertiary" />
      ) : (
        <UserAvatar
          size="xxs"
          user={avatarUser(revision.author)}
          className="shrink-0"
        />
      )}
      <span className="truncate text-text-primary">{name}</span>
      <span className="shrink-0 text-text-tertiary">
        {revision.authorKind === "AGENT" ? "agent" : "person"}
      </span>
    </span>
  );
}

function VersionsTable({
  howTo,
  canAct,
  onRevert,
}: {
  howTo: HowToDetail;
  canAct: boolean;
  onRevert: (version: number) => void;
}) {
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const toggle = (version: number) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(version)) next.delete(version);
      else next.add(version);
      return next;
    });

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[560px] table-fixed border-collapse text-left">
        <thead>
          <tr>
            <th scope="col" className={cn(TABLE_HEAD_CLASS, "w-[104px]")}>
              Version
            </th>
            <th scope="col" className={TABLE_HEAD_CLASS}>
              Status
            </th>
            <th scope="col" className={TABLE_HEAD_CLASS}>
              By
            </th>
            <th scope="col" className={cn(TABLE_HEAD_CLASS, "w-[136px]")}>
              When
            </th>
            <th scope="col" className={cn(TABLE_HEAD_CLASS, "w-[136px]")}>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {howTo.revisions.map((revision) => {
            const expanded = open.has(revision.version);
            const textId = `version-${revision.version}-text`;
            return (
              <Fragment key={revision.version}>
                <tr
                  // The Version button is the keyboard's way to open a row;
                  // the row is the mouse's.
                  onClick={(e) => {
                    if (
                      (e.target as HTMLElement).closest(
                        "button, [data-row-action]",
                      )
                    ) {
                      return;
                    }
                    toggle(revision.version);
                  }}
                  className={cn(
                    "h-9 cursor-pointer text-sm transition-colors duration-fast",
                    "hover:bg-accent [&>td:first-child]:rounded-l-lg [&>td:last-child]:rounded-r-lg",
                  )}
                >
                  <td className="pl-1 pr-3">
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      aria-expanded={expanded}
                      aria-controls={textId}
                      aria-label={`Version ${revision.version}`}
                      onClick={() => toggle(revision.version)}
                    >
                      <ChevronRight
                        aria-hidden
                        className={cn(
                          "transition-transform",
                          expanded && "rotate-90",
                        )}
                      />
                      v{revision.version}
                    </Button>
                  </td>
                  <td className="truncate px-3">
                    <span
                      className={cn(
                        revision.status === "HELD"
                          ? "font-medium text-status-warning"
                          : revision.status === "REJECTED"
                            ? "text-text-tertiary"
                            : "text-text-primary",
                      )}
                    >
                      {versionStatusLabel(revision, howTo)}
                    </span>
                    {revision.revertOf !== null ? (
                      <span className="ml-2 text-xs text-text-tertiary">
                        Revert of v{revision.revertOf}
                      </span>
                    ) : null}
                  </td>
                  <td className="px-3">
                    <RevisionAuthor revision={revision} />
                  </td>
                  <td
                    className="truncate px-3 text-xs tabular-nums text-text-tertiary"
                    title={new Date(revision.createdAt).toLocaleString()}
                  >
                    {timeAgo(revision.createdAt)}
                  </td>
                  <td className="pr-1 text-right">
                    {canAct && canRevertTo(revision, howTo) ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        data-row-action
                        onClick={() => onRevert(revision.version)}
                      >
                        Revert to this
                      </Button>
                    ) : null}
                  </td>
                </tr>
                {expanded ? (
                  <tr id={textId}>
                    <td colSpan={5} className="px-3 pb-3 pt-1">
                      <HowToText text={revision.body} />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ArchiveButton({ howTo }: { howTo: HowToDetail }) {
  const archive = useArchiveHowTo();
  const navigate = useNavigate();

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="ghost" size="sm" disabled={archive.isPending}>
          Archive
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Archive {howTo.title}?</AlertDialogTitle>
          <AlertDialogDescription>
            Agents stop seeing it, and an agent cannot save a page with this
            title again.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            // An archived page is gone from this route, so the reader lands
            // where the how-tos are listed: Harbor's rules, under its How-tos kind.
            onClick={() =>
              archive.mutate(howTo.id, {
                onSuccess: () => navigate(HOW_TOS_LIST_PATH),
              })
            }
          >
            Archive
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function HowToSkeleton() {
  return (
    <div
      className="flex flex-col gap-6 px-3"
      aria-busy="true"
      aria-label="Loading the how-to"
    >
      <Skeleton className="h-4 w-80" />
      <div className="space-y-2">
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-11/12" />
        <Skeleton className="h-3.5 w-3/4" />
      </div>
    </div>
  );
}

function HowToView({ howTo }: { howTo: HowToDetail }) {
  const revert = useRevertHowTo();
  const [revertTo, setRevertTo] = useState<number | null>(null);
  const canAct = howTo.canCurate && howTo.status !== "ARCHIVED";
  // An archived page serves nothing, so nothing on it waits.
  const held =
    howTo.status === "ARCHIVED"
      ? []
      : howTo.revisions.filter((r) => r.status === "HELD");

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <Facts howTo={howTo} />
        {howTo.status === "ARCHIVED" ? (
          <p className="px-3 text-sm text-text-secondary">
            Archived. Agents no longer see this how-to.
          </p>
        ) : null}
        {held.map((revision) => (
          <HeldNotice
            key={revision.version}
            howTo={howTo}
            revision={revision}
            canAct={canAct}
          />
        ))}
      </div>

      <section className="flex flex-col gap-3" aria-labelledby="how-to-text">
        <GroupHeader
          id="how-to-text"
          label={
            howTo.status === "ARCHIVED" ? "Last live text" : "What agents get"
          }
        />
        {howTo.status === "PENDING" ? (
          <p className="px-3 text-sm text-text-secondary">
            Nothing yet. Agents get this how-to once a person approves its first
            version.
          </p>
        ) : (
          <div className="max-w-[760px] px-3">
            <HowToText text={howTo.body} />
          </div>
        )}
      </section>

      <section
        className="flex flex-col gap-1"
        aria-labelledby="how-to-versions"
      >
        <GroupHeader
          id="how-to-versions"
          label="Versions"
          count={howTo.revisions.length}
        />
        <VersionsTable howTo={howTo} canAct={canAct} onRevert={setRevertTo} />
      </section>

      <AlertDialog
        open={revertTo !== null}
        onOpenChange={(open) => !open && setRevertTo(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revert to version {revertTo}?</AlertDialogTitle>
            <AlertDialogDescription>
              Agents get the text of version {revertTo} again, saved as a new
              version. Version {howTo.version} stays in the list.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={revert.isPending}
              onClick={() => {
                if (revertTo === null) return;
                revert.mutate({ howToId: howTo.id, version: revertTo });
              }}
            >
              Revert
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export default function HowToRoute() {
  const { howToId = "" } = useParams();
  const { data, error, isPending, isError, refetch, isFetching } =
    useHowTo(howToId);

  const notFound = isAxiosError(error) && error.response?.status === 404;

  return (
    <HarborPage
      title={data?.title ?? "How-to"}
      description={data?.whenToUse}
      actions={
        data && data.canCurate && data.status !== "ARCHIVED" ? (
          <ArchiveButton howTo={data} />
        ) : undefined
      }
    >
      {/* `isPending`, not `isLoading`: the query waits for a workspace, and a
          query that has not started reads as `isLoading: false`. And a failed
          read is an error, never an empty page: "no text" would be a claim
          made out of a network error. */}
      {isPending ? (
        <HowToSkeleton />
      ) : isError || !data ? (
        <LoadError
          what="this how-to"
          hint={
            notFound
              ? "It is not in this workspace, or it was removed."
              : undefined
          }
          onRetry={notFound ? undefined : () => refetch()}
          retrying={isFetching}
        />
      ) : (
        <HowToView howTo={data} />
      )}
    </HarborPage>
  );
}
