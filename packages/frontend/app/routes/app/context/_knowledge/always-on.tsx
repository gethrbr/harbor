// The two pieces of `/context/always-on` that are not a list.
//
// A pinned rule is a `Convention` with `alwaysInject: true`, so the list
// absorbs its rows. These two do not come for free:
//
//  1. The cap. A session receives at most 5 always-on rules (800 chars),
//     selected oldest first, so a 6th pinned rule looks live and never ships.
//  2. The dedicated endpoint. Pinning bypasses the relevance floor and is
//     gated on manage rights at the chosen scope, so it has its own route.
//
// Every rule here reaches the whole scope, so there is no visibility picker.

import { useState } from "react";

import { AlertTriangle, Loader2 } from "lucide-react";

import { DiscardDraftDialog } from "@/components/shared/discard-draft-dialog";
import {
  MinLengthHint,
  isUnderMinLength,
  minLengthMessage,
} from "@/components/shared/min-length-hint";
import { WhyDisabled } from "@/components/shared/why-disabled";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useDiscardGuard } from "@/hooks/use-discard-guard";
import { useCreateAlwaysOnRule } from "@/lib/api/always-on-rules";
import { ALWAYS_ON_SCOPE_RIGHTS } from "@/lib/edition-copy";

import type { KnowledgeRow } from "./knowledge-rows";
import {
  ScopePicker,
  isScopePickerValueComplete,
  type ScopePickerValue,
} from "../_kb/scope-picker";

const MAX_BODY = 300;
/** The shortest rule Add takes, said under the field while it is unmet. */
const MIN_BODY = 5;

// MIRRORS the backend recall caps in `KnowledgeGraphService`
// (ALWAYS_ON_MAX_RULES / ALWAYS_ON_MAX_CHARS). KEEP IN SYNC with
// knowledge-graph.service.ts.
export const ALWAYS_ON_MAX_RULES = 5;
export const ALWAYS_ON_MAX_CHARS = 800;

/**
 * Which pinned rows a session would drop, by the backend's own selection order.
 *
 * Oldest-first is not a display preference - it is what the server does, so
 * the rules at risk are the NEWEST ones. Sorting this list the way the rest of
 * the screen sorts (newest first) would mark exactly the wrong rows.
 */
export function alwaysOnRowsPastCap(
  rows: readonly KnowledgeRow[],
): ReadonlySet<string> {
  const pinned = rows
    .filter((row) => row.kind === "ALWAYS_ON" && row.status === "ACTIVE")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  return new Set(pinned.slice(ALWAYS_ON_MAX_RULES).map((row) => row.id));
}

/**
 * The cap is applied per session against that session's in-scope set, so the
 * exact drop list is not computable here - but once the workspace holds more
 * than the cap, some session can lose a rule, and that has to be visible.
 */
export function AlwaysOnCapNotice({ count }: { count: number }) {
  if (count === 0) return null;

  if (count <= ALWAYS_ON_MAX_RULES) {
    return (
      <p className="text-xs text-text-tertiary">
        A session receives up to {ALWAYS_ON_MAX_RULES} always-on rules (
        {ALWAYS_ON_MAX_CHARS} characters), oldest first. You have {count}. Rules
        that only matter sometimes belong in the rest of this list, where
        they&rsquo;re pulled in when they&rsquo;re relevant.
      </p>
    );
  }

  return (
    <div className="flex items-start gap-2 rounded-lg bg-muted px-3 py-2.5 text-xs text-text-secondary">
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-status-warning" />
      <p>
        <span className="font-medium text-text-primary">
          {count} rules pinned, but a session receives at most{" "}
          {ALWAYS_ON_MAX_RULES} ({ALWAYS_ON_MAX_CHARS} characters).
        </span>{" "}
        Selection is oldest first, so the newest pinned rules may never be sent.
        Trim the list, or un-pin a rule so it&rsquo;s pulled in whenever
        it&rsquo;s relevant instead.
      </p>
    </div>
  );
}

export function AddAlwaysOnRuleDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const create = useCreateAlwaysOnRule();
  const [body, setBody] = useState("");
  const [scope, setScope] = useState<ScopePickerValue>({
    scopeLevel: "WORKSPACE",
    spaceId: null,
  });

  const reset = () => {
    setBody("");
    setScope({ scopeLevel: "WORKSPACE", spaceId: null });
  };

  const trimmed = body.trim();
  const isShort = isUnderMinLength(body, MIN_BODY);
  const canSubmit =
    !isShort && trimmed.length <= MAX_BODY && isScopePickerValueComplete(scope);

  const submit = () => {
    if (!canSubmit) return;
    create.mutate(
      {
        body: trimmed,
        scopeLevel: scope.scopeLevel,
        spaceId: scope.spaceId ?? undefined,
      },
      {
        onSuccess: () => {
          reset();
          onOpenChange(false);
        },
      },
    );
  };

  // Every close clears the draft, so a dismissal that would lose typed words
  // asks first. Saving closes through `onOpenChange` and never asks.
  const guard = useDiscardGuard({
    dirty: body !== "",
    onOpenChange: (next) => {
      if (!next) reset();
      onOpenChange(next);
    },
  });

  return (
    <Dialog open={open} onOpenChange={guard.onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Add an always-on rule</DialogTitle>
          <DialogDescription>
            A short standing instruction every agent in this scope follows, in
            every session.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <Label
              htmlFor="always-on-body"
              className="text-xs text-text-tertiary"
            >
              Rule
            </Label>
            <Textarea
              id="always-on-body"
              value={body}
              onChange={(e) => setBody(e.target.value)}
              maxLength={MAX_BODY}
              rows={3}
              placeholder="Run npx tsc --noEmit before ending any conversation."
              aria-describedby={isShort ? "always-on-body-min" : undefined}
            />
            <div className="flex items-start gap-2">
              <MinLengthHint
                id="always-on-body-min"
                value={body}
                min={MIN_BODY}
              />
              <span className="ml-auto text-xs text-text-tertiary tabular-nums">
                {trimmed.length}/{MAX_BODY}
              </span>
            </div>
          </div>

          <ScopePicker value={scope} onChange={setScope} />
          <p className="text-xs text-text-tertiary">
            Always-on rules reach everyone in the chosen scope
            {ALWAYS_ON_SCOPE_RIGHTS}. They reach a repo only once it&rsquo;s
            linked in Sources.
          </p>
        </div>

        <DialogFooter>
          <Button variant="secondary" onClick={guard.requestClose}>
            Cancel
          </Button>
          <WhyDisabled
            reason={isShort ? minLengthMessage(MIN_BODY) : undefined}
          >
            <Button
              variant="default"
              onClick={submit}
              disabled={!canSubmit || create.isPending}
            >
              {create.isPending && <Loader2 className="animate-spin" />}
              Add rule
            </Button>
          </WhyDisabled>
        </DialogFooter>
        <DiscardDraftDialog {...guard.confirmProps} />
      </DialogContent>
    </Dialog>
  );
}
