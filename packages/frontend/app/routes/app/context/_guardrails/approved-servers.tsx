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
import { useId, useState } from "react";

import { Plus, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  type Guardrail,
  MCP_APPROVED_ID,
  isMcpApprovedMatcher,
  useCreateGuardrail,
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
  ladder,
}: {
  /** The list's row, or undefined before the workspace has one. */
  guardrail: Guardrail | undefined;
  /** The page's mode control for that row, so every rule is switched the same way. */
  ladder: React.ReactNode;
}) {
  const headingId = useId();
  const inputId = useId();
  const create = useCreateGuardrail();
  const update = useUpdateGuardrail();
  const [draft, setDraft] = useState("");

  const list =
    guardrail && isMcpApprovedMatcher(guardrail.matcher)
      ? guardrail.matcher.mcpApproved
      : [];
  const value = draft.trim();
  const error = addError(value, list);
  const pending = create.isPending || update.isPending;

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
      <div className="mb-2 flex items-baseline gap-2">
        <h2 id={headingId} className={sectionTitleClass}>
          Approved MCP servers
        </h2>
        {guardrail ? (
          <div className="text-xs tabular-nums text-text-tertiary">
            {list.length} approved
          </div>
        ) : null}
      </div>
      <div
        className={cn(
          "overflow-hidden rounded-2xl border bg-card",
          guardrail ? "border-border" : "border-dashed border-border",
        )}
      >
        <div className="flex items-center gap-4 border-b border-border/60 px-4 py-3">
          <p className="min-w-0 flex-1 text-xs leading-relaxed text-text-secondary">
            {guardrail
              ? "Agents may call only these servers. A call to any other server gets what the mode says."
              : "Name the MCP servers your agents may call. The list starts in Observe: it counts calls to other servers and stops nothing until you choose Block."}
          </p>
          {guardrail ? ladder : null}
        </div>

        {list.length > 0 ? (
          <ul className="divide-y divide-border/60">
            {list.map((entry) => (
              <li
                key={entry}
                className="flex h-10 items-center gap-3 pl-4 pr-2"
              >
                <span
                  className="min-w-0 flex-1 truncate font-mono text-xs text-text-primary"
                  title={entry}
                >
                  {entry}
                </span>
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
        ) : guardrail ? (
          <p className="px-4 py-3 text-xs text-text-tertiary">
            No server is approved. Every MCP call except Harbor&apos;s own gets
            what the mode says.
          </p>
        ) : null}

        <form
          onSubmit={add}
          className="border-t border-border/60 px-4 py-3 first:border-t-0"
        >
          <label htmlFor={inputId} className="sr-only">
            Server to approve
          </label>
          <div className="flex items-center gap-2">
            <Input
              id={inputId}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="mcp.linear.app or npx @modelcontextprotocol/server-postgres"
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
              {guardrail ? "Add" : "Start the list"}
            </Button>
          </div>
          <p
            id={`${inputId}-hint`}
            className={cn(
              "mt-2 text-2xs leading-relaxed",
              error ? "text-destructive" : "text-text-tertiary",
            )}
          >
            {error ??
              "Copy a name from harbor scan. Approving a host also approves it through mcp-remote."}
          </p>
        </form>
      </div>
    </section>
  );
}
