/**
 * Approved MCP servers: Harbor Guard rule B.
 *
 * One list per workspace of the MCP servers its agents may call, by what each
 * server IS: a remote server's host (`mcp.linear.app`) or a local server's program
 * and package (`npx @modelcontextprotocol/server-postgres`), exactly as
 * `harbor scan` prints them. A machine names every MCP call's server the same way
 * and matches one that is not on the list, so the list's mode decides what an
 * unapproved server gets.
 *
 * One group of the Blocked commands list, on the list's own columns: a row
 * opens a pane with Allow or Remove (decided 2026-12-07). The list is the matcher
 * `{ id: "mcp-approved-servers", mcpApproved: [...] }`, so it reuses the mode
 * ladder, the sync to every machine and the fire count. A new list starts in
 * Observe (the create path's default), so you see what would be stopped
 * before anything is.
 *
 * The server keeps the list (`POST …/guardrails/approved-servers`), with the
 * same checks `harbor guardrails servers` meets; `addError` below repeats them
 * only so the field can say what is wrong while you type.
 */
import { useCallback, useId, useMemo, useState } from "react";

import { Check, Plus, X } from "lucide-react";

import { SortHead, sortRows, useListSort } from "@/components/km/list-sort";
import {
  LIST_GRID,
  LIST_ROW,
  LIST_ROW_OPEN,
  ListGroupHead,
  ListHead,
  PAGE_GUTTER,
} from "@/components/km/page-frame";
import {
  PANE_ACTION,
  PaneBody,
  PaneFooter,
  PaneSummary,
  PaneTitle,
} from "@/components/km/pane-frame";
import { SidePane } from "@/components/km/side-pane";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  type Guardrail,
  isMcpApprovedMatcher,
  useApprovedServers,
  useEditApprovedServers,
  useSetGuardrailMode,
} from "@/lib/api/guardrails";
import { cn } from "@/lib/utils";

import { COMMAND_COLS, ROW_OPENER, WHERE_CELL } from "./detail-pane";

/** The server's own limits (`approvedServerError`), checked as you type. */
const MAX_SERVERS = 200;
const MAX_LENGTH = 200;

/** The workspace's approved-servers row, if it has one. */
export function findApprovedList(
  rows: readonly Guardrail[],
): Guardrail | undefined {
  return rows.find((row) => isMcpApprovedMatcher(row.matcher));
}

/** A server's name as a person reads it: a key-named one loses its `(no config)` mark. */
function shownName(name: string): { text: string; builtIn: boolean } {
  const builtIn = name.endsWith(" (no config)");
  return {
    text: builtIn ? name.slice(0, -" (no config)".length) : name,
    builtIn,
  };
}

function ServerName({ name }: { name: string }) {
  const shown = shownName(name);
  return (
    <span
      className="flex min-w-0 flex-1 items-center gap-2 font-mono text-xs font-medium text-text-primary"
      title={name}
    >
      <span className="truncate">{shown.text}</span>
      {shown.builtIn ? (
        <span className="shrink-0 font-sans text-xs font-normal text-text-tertiary">
          built in
        </span>
      ) : null}
    </span>
  );
}

/** One row of the servers table. */
interface ServerRow {
  readonly key: string;
  readonly name: string;
  /** Harbor's own, one on the list, or one that ran without being on it. */
  readonly kind: "harbor" | "allowed" | "off";
  /** Calls seen, for a server that ran off the list. */
  readonly calls: number | null;
  readonly approvable?: boolean;
}

/** Why `value` cannot be added to `list`, or null when it can. Mirrors the server's `approvedServerError`. */
function addError(value: string, list: readonly string[]): string | null {
  if (value === "") return null;
  if (value.length > MAX_LENGTH) {
    return `That is ${value.length} characters; a server name is at most ${MAX_LENGTH}.`;
  }
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused here
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return "Paste one server per line, as harbor scan prints it.";
  }
  // Mirrors `isOpaqueIdentity` in the CLI's `_mcp-identity.mjs`: such a name stands
  // for many commands, so a machine never approves it.
  if (
    /(^|\s)\?(\s|$)/.test(value) ||
    value.includes("…") ||
    value.includes("(unrecognised option") ||
    /^\S+ -c$/.test(value)
  ) {
    return "That name hides part of the command, so it cannot be approved. Approve the server by its host or package instead.";
  }
  if (list.some((entry) => entry.toLowerCase() === value.toLowerCase())) {
    return "That server is already on the list.";
  }
  if (list.length >= MAX_SERVERS) {
    return `The list holds at most ${MAX_SERVERS} servers. Remove one first.`;
  }
  return null;
}

/**
 * The columns the servers sort by. Their own names, not the commands' above
 * them on the same page, so one `?sort=` orders one list.
 */
const SERVER_SORTS = ["server", "happens", "calls", "state"] as const;

export function ApprovedServers({
  guardrail,
}: {
  /** The list's row, or undefined before the workspace has one. */
  guardrail: Guardrail | undefined;
}) {
  const headingId = useId();
  const inputId = useId();
  const edit = useEditApprovedServers();
  const setMode = useSetGuardrailMode();
  const [draft, setDraft] = useState("");
  const [openKey, setOpenKey] = useState<string | null>(null);
  const { sort, onSort } = useListSort(SERVER_SORTS);

  const list = useMemo(
    () =>
      guardrail && isMcpApprovedMatcher(guardrail.matcher)
        ? guardrail.matcher.mcpApproved
        : [],
    [guardrail],
  );
  const value = draft.trim();
  const error = addError(value, list);
  const pending = edit.isPending;
  const { data: view } = useApprovedServers();
  const blocked = guardrail ? (view?.offList ?? []) : [];
  // Hold stops a call too, so it reads as on; the switch itself sets Block or Observe.
  const blocking = guardrail !== undefined && guardrail.mode !== "OBSERVE";

  const add = (event: React.FormEvent) => {
    event.preventDefault();
    if (value === "" || error !== null || pending) return;
    edit.mutate({ add: value }, { onSuccess: () => setDraft("") });
  };

  // One table, in the landing mock's list look: Harbor, every allowed
  // server, then every server that ran without being allowed.
  const rows: readonly ServerRow[] = [
    { key: "harbor", name: "Harbor", kind: "harbor", calls: null },
    ...list.map(
      (name): ServerRow => ({
        key: `allowed:${name}`,
        name,
        kind: "allowed",
        calls: null,
      }),
    ),
    ...blocked.map(
      (server): ServerRow => ({
        key: `off:${server.name}`,
        name: server.name,
        kind: "off",
        calls: server.stopped + server.counted,
        approvable: server.approvable,
      }),
    ),
  ];
  const opened = rows.find((row) => row.key === openKey) ?? null;
  const closePane = useCallback(() => setOpenKey(null), []);
  const statusOf = (row: ServerRow): { text: string; tone: string } =>
    row.kind === "off"
      ? blocking
        ? { text: "Blocked", tone: "bg-status-danger/15 text-status-danger" }
        : {
            text: "Not allowed, still runs",
            tone: "border border-border text-text-tertiary",
          }
      : {
          text: row.kind === "harbor" ? "Always allowed" : "Allowed",
          tone: "bg-status-success/15 text-status-success",
        };

  /** What a server's status means for a call, in the row's second column. */
  const meaningOf = (row: ServerRow): string =>
    row.kind === "harbor"
      ? "It is how your agents read what they know."
      : row.kind === "allowed"
        ? "Your agents may call it."
        : blocking
          ? "Your agents are refused it."
          : "It still runs until blocking is on.";

  return (
    <section aria-labelledby={headingId}>
      {/* "MCP servers", as the page's tab names them. The switch is the
          list's one mode, so it stays with the list, not in a row's pane. */}
      <ListGroupHead
        label={<span id={headingId}>MCP servers</span>}
        actions={
          <div className="flex items-center gap-2 text-xs font-normal text-text-secondary">
            <label htmlFor={`${headingId}-block`}>
              Block every server not allowed
            </label>
            <Switch
              id={`${headingId}-block`}
              checked={blocking}
              disabled={!guardrail}
              onCheckedChange={(on) => {
                if (!guardrail) return;
                setMode.mutate({
                  guardrailId: guardrail.id,
                  mode: on ? "BLOCK" : "OBSERVE",
                });
              }}
            />
          </div>
        }
      />
      <p
        className={cn(
          PAGE_GUTTER,
          "border-b border-border/70 py-2.5 text-sm text-text-tertiary",
        )}
      >
        Outside services your agents can call for extra tools, like Linear or
        GitHub. Allow the ones you trust; with blocking on, agents are refused
        every other one.
      </p>
      <ListHead cols={COMMAND_COLS} sortable>
        <SortHead label="Server" col="server" sort={sort} onSort={onSort} />
        <SortHead
          label="What happens"
          col="happens"
          sort={sort}
          onSort={onSort}
        />
        <SortHead
          label="Calls"
          col="calls"
          sort={sort}
          onSort={onSort}
          first="desc"
          className={WHERE_CELL}
        />
        <SortHead label="Status" col="state" sort={sort} onSort={onSort} />
      </ListHead>
      <ul>
        {sortRows(rows, sort, {
          server: (row) => (row.kind === "harbor" ? "Harbor" : row.name),
          happens: meaningOf,
          calls: (row) => row.calls,
          state: (row) => statusOf(row).text,
        }).map((row) => {
          const status = statusOf(row);
          const open = row.key === openKey;
          return (
            // The whole row opens the pane; the name is its one tab stop.
            // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions
            <li
              key={row.key}
              onClick={() => setOpenKey(row.key)}
              className={cn(
                LIST_ROW,
                LIST_GRID,
                COMMAND_COLS,
                "cursor-pointer",
                open && LIST_ROW_OPEN,
              )}
            >
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  setOpenKey(row.key);
                }}
                aria-current={open ? "true" : undefined}
                aria-label={`Details for ${row.name}`}
                className={ROW_OPENER}
              >
                {row.kind === "harbor" ? (
                  <span className="truncate font-medium text-text-primary">
                    Harbor
                  </span>
                ) : (
                  <ServerName name={row.name} />
                )}
              </button>
              <p className="line-clamp-2 min-w-0" title={meaningOf(row)}>
                {meaningOf(row)}
              </p>
              <p
                className={cn(
                  WHERE_CELL,
                  "truncate text-xs tabular-nums text-text-tertiary",
                )}
              >
                {row.calls === null
                  ? ""
                  : `${row.calls.toLocaleString()} ${row.calls === 1 ? "call" : "calls"}`}
              </p>
              {/* A badge with one word or two, as every status on this page. */}
              <span
                className={cn(
                  "inline-flex h-5 min-w-0 max-w-full items-center justify-self-start truncate rounded-md px-1.5 text-xs font-medium",
                  status.tone,
                )}
              >
                {status.text}
              </span>
            </li>
          );
        })}
      </ul>
      {blocked.length === 0 ? (
        <p
          className={cn(
            PAGE_GUTTER,
            "flex h-11 items-center border-b border-border/70 text-sm text-text-tertiary",
          )}
        >
          {guardrail
            ? blocking
              ? "No calls to other servers yet."
              : "No calls to other servers yet. Turn on blocking to refuse them."
            : "No other server is allowed yet."}
        </p>
      ) : null}
      {/* Allowing a new server by name: the list's own field, under it. */}
      <form
        onSubmit={add}
        className={cn(PAGE_GUTTER, "border-b border-border/70 py-3")}
      >
        <label htmlFor={inputId} className="sr-only">
          Server to allow
        </label>
        <div className="flex max-w-[480px] items-center gap-2">
          <Input
            id={inputId}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="mcp.linear.app"
            className="font-mono text-xs"
            aria-invalid={error !== null}
            aria-describedby={`${inputId}-hint`}
            autoComplete="off"
            spellCheck={false}
          />
          <Button
            variant="secondary"
            size="sm"
            type="submit"
            disabled={value === "" || error !== null || pending}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            Allow
          </Button>
        </div>
        {error ? (
          <p
            id={`${inputId}-hint`}
            className="mt-2 text-xs leading-relaxed text-destructive"
          >
            {error}
          </p>
        ) : null}
      </form>

      {opened ? (
        <SidePane
          key={opened.key}
          label={opened.name}
          kind="Tool server"
          status={statusOf(opened).text}
          onClose={closePane}
        >
          <PaneBody>
            <PaneTitle mono={opened.kind !== "harbor"}>
              {shownName(opened.name).text}
            </PaneTitle>
            <PaneSummary>
              {opened.kind === "harbor"
                ? "Harbor's own tools are always allowed: it is how your agents read what they know."
                : opened.kind === "allowed"
                  ? "On your list: your agents may call it."
                  : blocking
                    ? "Not on your list, so your agents are refused it."
                    : "Not on your list. It still runs until blocking is on."}
            </PaneSummary>
            {opened.calls !== null ? (
              <p className="mt-4 text-xs tabular-nums text-text-tertiary">
                {opened.calls.toLocaleString()}{" "}
                {opened.calls === 1 ? "call" : "calls"} seen
              </p>
            ) : null}
            {opened.kind === "off" && opened.approvable === false ? (
              <p className="mt-4 text-xs leading-relaxed text-text-tertiary">
                This name hides part of the command, so it cannot be allowed.
                Allow the server by its host or package instead.
              </p>
            ) : null}
          </PaneBody>
          {/* Allowing is the pane's main step, on the left; taking a server
              off the list is the quiet one, on the right. */}
          {opened.kind === "allowed" ? (
            <PaneFooter
              end={
                <Button
                  variant="ghost"
                  className={PANE_ACTION}
                  disabled={pending}
                  aria-label={`Remove ${opened.name}`}
                  onClick={() =>
                    edit.mutate(
                      { remove: opened.name },
                      { onSuccess: closePane },
                    )
                  }
                >
                  <X aria-hidden="true" />
                  Remove from the list
                </Button>
              }
            />
          ) : opened.kind === "off" && opened.approvable ? (
            <PaneFooter>
              <Button
                className={PANE_ACTION}
                disabled={pending}
                aria-label={`Allow ${opened.name}`}
                onClick={() => edit.mutate({ add: opened.name })}
              >
                <Check aria-hidden="true" />
                Allow
              </Button>
            </PaneFooter>
          ) : null}
        </SidePane>
      ) : null}
    </section>
  );
}
