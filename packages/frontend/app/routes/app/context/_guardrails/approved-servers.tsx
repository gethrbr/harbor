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
 * One guardrail row, not a new table. The list is the matcher
 * `{ id: "mcp-approved-servers", mcpApproved: [...] }`, so it reuses the mode
 * ladder, the sync to every machine and the fire count. A new list starts in
 * Observe (the create path's default), so you see what would be stopped
 * before anything is.
 */
import { useId, useMemo, useState } from "react";

import { Plus, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  type Guardrail,
  type GuardrailFire,
  MCP_APPROVED_ID,
  isMcpApprovedMatcher,
  useCreateGuardrail,
  useGuardrailFires,
  useSetGuardrailMode,
  useUpdateGuardrail,
} from "@/lib/api/guardrails";
import { sectionTitleClass } from "@/lib/type-roles";
import { cn } from "@/lib/utils";

/** The title a new list is filed under; it is what an agent is told when stopped. */
export const APPROVED_LIST_TITLE = "Only approved MCP servers run";

/** The server's own limits (`mcpApprovedMatcherSchema`), checked before a round trip. */
const MAX_SERVERS = 200;
const MAX_LENGTH = 200;

/** The workspace's approved-servers row, if it has one. */
export function findApprovedList(
  rows: readonly Guardrail[],
): Guardrail | undefined {
  return rows.find((row) => isMcpApprovedMatcher(row.matcher));
}

/** How many recent fires the "not on the list" panel reads. */
const FIRES_READ = 500;

/** One server the list stopped or counted, from its fires. */
export interface OffListServer {
  readonly name: string;
  /** Fires that stopped a call (Block or Hold at the time). */
  readonly stopped: number;
  /** Fires that only counted a call (Observe at the time). */
  readonly counted: number;
  readonly lastAt: string;
  /** False when the name approves nothing: an older Harbor's tool name, or a name with a part cut out. */
  readonly approvable: boolean;
}

/**
 * The servers this list's fires name, newest first, leaving out any approved since.
 * An older Harbor named the tool (`mcp__notion__search`, `MCP:search`), and a name with a
 * path cut out on the wire ends in `…`; no list approves either, so those rows are shown
 * but offer no Approve.
 */
export function offListServers(
  fires: readonly GuardrailFire[],
  list: readonly string[],
): OffListServer[] {
  const approved = new Set(list.map((entry) => entry.toLowerCase()));
  const byName = new Map<
    string,
    { stopped: number; counted: number; lastAt: string }
  >();
  for (const fire of fires) {
    if (approved.has(fire.program.toLowerCase())) continue;
    const seen = byName.get(fire.program) ?? {
      stopped: 0,
      counted: 0,
      lastAt: fire.firedAt,
    };
    if (fire.mode === "OBSERVE") seen.counted += 1;
    else seen.stopped += 1;
    if (fire.firedAt > seen.lastAt) seen.lastAt = fire.firedAt;
    byName.set(fire.program, seen);
  }
  return [...byName.entries()]
    .map(([name, seen]) => ({
      name,
      ...seen,
      approvable: !/^(mcp__|MCP:)/.test(name) && addError(name, list) === null,
    }))
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt));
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
      className="flex min-w-0 flex-1 items-center gap-2 font-mono text-xs text-text-primary"
      title={name}
    >
      <span className="truncate">{shown.text}</span>
      {shown.builtIn ? (
        <span className="shrink-0 font-sans text-2xs text-text-tertiary">
          built in
        </span>
      ) : null}
    </span>
  );
}

/** Why `value` cannot be added to `list`, or null when it can. */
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

export function ApprovedServers({
  guardrail,
}: {
  /** The list's row, or undefined before the workspace has one. */
  guardrail: Guardrail | undefined;
}) {
  const headingId = useId();
  const inputId = useId();
  const create = useCreateGuardrail();
  const update = useUpdateGuardrail();
  const setMode = useSetGuardrailMode();
  const [draft, setDraft] = useState("");

  const list = useMemo(
    () =>
      guardrail && isMcpApprovedMatcher(guardrail.matcher)
        ? guardrail.matcher.mcpApproved
        : [],
    [guardrail],
  );
  const value = draft.trim();
  const error = addError(value, list);
  const pending = create.isPending || update.isPending;
  const { data: fires } = useGuardrailFires(MCP_APPROVED_ID, {
    limit: FIRES_READ,
  });
  const blocked = useMemo(
    () => (guardrail ? offListServers(fires ?? [], list) : []),
    [fires, list, guardrail],
  );
  // Hold stops a call too, so it reads as on; the switch itself sets Block or Observe.
  const blocking = guardrail !== undefined && guardrail.mode !== "OBSERVE";

  const save = (next: string[], onDone?: () => void) => {
    const matcher = {
      id: guardrail?.matcher.id ?? MCP_APPROVED_ID,
      mcpApproved: next,
    };
    if (guardrail) {
      update.mutate(
        { guardrailId: guardrail.id, input: { matcher } },
        { onSuccess: onDone },
      );
    } else {
      create.mutate(
        { title: APPROVED_LIST_TITLE, matcher },
        { onSuccess: onDone },
      );
    }
  };

  const add = (event: React.FormEvent) => {
    event.preventDefault();
    if (value === "" || error !== null || pending) return;
    save([...list, value], () => setDraft(""));
  };

  return (
    <section aria-labelledby={headingId}>
      <div className="mb-2 flex items-center gap-3">
        <h2 id={headingId} className={sectionTitleClass}>
          MCP servers
        </h2>
        <div className="ml-auto flex items-center gap-2 text-xs text-text-secondary">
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
      </div>

      <div className="grid overflow-hidden rounded-2xl border border-border bg-card md:grid-cols-2">
        <div className="flex flex-col border-border/60 md:border-r">
          <h3 className="px-4 pb-1 pt-3 text-xs font-medium text-[hsl(var(--certainty-green-text))]">
            Allowed{list.length > 0 ? ` (${list.length})` : ""}
          </h3>
          <ul className="divide-y divide-border/60">
            <li className="flex h-10 items-center gap-3 px-4">
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-text-tertiary">
                Harbor
              </span>
              <span className="text-2xs text-text-tertiary">always</span>
            </li>
            {list.map((entry) => (
              <li
                key={entry}
                className="flex h-10 items-center gap-3 pl-4 pr-2"
              >
                <ServerName name={entry} />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove ${entry}`}
                  disabled={pending}
                  onClick={() => save(list.filter((item) => item !== entry))}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
          <form
            onSubmit={add}
            className="mt-auto border-t border-border/60 px-4 py-3"
          >
            <label htmlFor={inputId} className="sr-only">
              Server to allow
            </label>
            <div className="flex items-center gap-2">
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
                className="mt-2 text-2xs leading-relaxed text-destructive"
              >
                {error}
              </p>
            ) : null}
          </form>
        </div>

        <div className="flex flex-col border-t border-border/60 md:border-t-0">
          <h3
            className={cn(
              "px-4 pb-1 pt-3 text-xs font-medium",
              blocking ? "text-destructive" : "text-text-secondary",
            )}
          >
            {blocking ? "Blocked" : "Not allowed (running, blocking is off)"}
            {blocked.length > 0 ? ` (${blocked.length})` : ""}
          </h3>
          {blocked.length > 0 ? (
            <ul className="divide-y divide-border/60">
              {blocked.map((server) => (
                <li
                  key={server.name}
                  className="flex h-10 items-center gap-3 pl-4 pr-2"
                >
                  <ServerName name={server.name} />
                  <span className="shrink-0 text-2xs tabular-nums text-text-tertiary">
                    {server.stopped + server.counted}{" "}
                    {server.stopped + server.counted === 1 ? "call" : "calls"}
                  </span>
                  {server.approvable ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={pending}
                      onClick={() => save([...list, server.name])}
                    >
                      Allow
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-4 py-3 text-xs text-text-tertiary">
              {guardrail
                ? "No calls to other servers yet."
                : "Allow a server to start the list."}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
