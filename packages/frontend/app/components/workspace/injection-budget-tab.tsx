/**
 * The injection budget: how many characters of Harbor context one session may
 * spend on its `<prior_knowledge>` block.
 *
 * It sits on the brain page as the last step of the lifecycle: capture,
 * review, serve. There is no manage check here; every `/settings/workspace/*`
 * route is behind `WithActiveWorkspace`.
 *
 * The server owns the range and the default. `min`, `max` and `default` come
 * back on the GET so the copy here cannot drift from `context-budget.ts`, and
 * `setCharBudget` clamps again before it writes.
 */
import { useEffect, useState } from "react";

import { toast } from "sonner";

import { LoadError } from "@/components/shared/load-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCharBudget, useSetCharBudget } from "@/lib/api/context-overview";
import { toastApiError } from "@/lib/api/error-toast";
import {
  SettingsRow,
  SettingsSaveRow,
  SettingsSection,
  SettingsSkeleton,
} from "@/routes/app/settings/_components/settings-primitives";

export function InjectionBudgetTab() {
  const { data, isError, refetch, isFetching } = useCharBudget();
  const setBudget = useSetCharBudget();

  // Draft string so the person can clear the field while typing. Seeded from the
  // manager-set value, empty while the workspace is on the server default.
  const [draft, setDraft] = useState<string>("");
  useEffect(() => {
    if (data) setDraft(data.budget === null ? "" : String(data.budget));
  }, [data]);

  if (!data) {
    // A failed read shows an error instead of loading forever.
    return isError ? (
      <LoadError
        what="the knowledge per lookup setting"
        onRetry={() => refetch()}
        retrying={isFetching}
      />
    ) : (
      <SettingsSkeleton sections={[{ titled: true, rows: 1 }]} />
    );
  }

  const parsed = draft.trim() === "" ? null : Number(draft);
  const isNumber = parsed !== null && Number.isFinite(parsed);
  const inRange =
    parsed === null || (isNumber && parsed >= data.min && parsed <= data.max);
  const usingDefault = data.budget === null;
  const dirty = (data.budget === null ? "" : String(data.budget)) !== draft;

  const save = (next: number | null) =>
    setBudget.mutate(next, {
      onSuccess: (result) =>
        toast.success(
          result.budget === null
            ? `Back to the default: ${result.effectiveBudget.toLocaleString()} characters per lookup.`
            : `Set to ${result.effectiveBudget.toLocaleString()} characters per lookup.`,
        ),
      // A save that fails silently leaves the field showing a number the server
      // never took.
      onError: (error) =>
        toastApiError(
          "Could not save that setting.",
          error,
          "set character budget",
        ),
    });

  return (
    // Named for what it limits. It caps every lookup (session start,
    // `harbor_get_knowledge`, the HTTP recall), not one per session.
    <SettingsSection
      description="The maximum number of characters an agent gets from one lookup. Harbor leaves out the least relevant items first. A lower number uses fewer tokens."
      title="Knowledge per lookup"
    >
      <SettingsRow
        label="Characters per lookup"
        description={`${
          usingDefault
            ? `Using the default of ${data.default.toLocaleString()}`
            : `Set to ${data.effectiveBudget.toLocaleString()}`
        } characters. Allowed: ${data.min.toLocaleString()} to ${data.max.toLocaleString()}.`}
        control={
          <div className="flex flex-col gap-1.5 sm:items-end">
            <div className="flex items-center gap-2">
              <Input
                aria-label="Characters per lookup"
                className="h-8 w-32 text-sm"
                inputMode="numeric"
                max={data.max}
                min={data.min}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={`${data.default} (default)`}
                step={100}
                type="number"
                value={draft}
              />
              <span className="text-xs text-text-tertiary">chars</span>
              {!usingDefault && (
                <Button
                  disabled={setBudget.isPending}
                  onClick={() => save(null)}
                  variant="ghost"
                >
                  Reset
                </Button>
              )}
            </div>
            {!inRange && (
              <p className="text-xs text-destructive">
                Enter a number between {data.min.toLocaleString()} and{" "}
                {data.max.toLocaleString()}.
              </p>
            )}
          </div>
        }
      />
      {/* The card's one Save. Reset stays by the field: it is a different
          request (`budget: null`), not a save of the text. */}
      <SettingsSaveRow
        dirty={dirty && inRange}
        pending={setBudget.isPending}
        onSave={() => save(parsed)}
      />
    </SettingsSection>
  );
}
