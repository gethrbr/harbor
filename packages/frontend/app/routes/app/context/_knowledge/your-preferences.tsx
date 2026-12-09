/**
 * "Your preferences": the signed-in person's own, private list, with delete.
 *
 * A preference is how one person likes to work ("I prefer pnpm"). It is never
 * reviewed or shared, and comes back at the start of their own sessions.
 *
 * A toolbar control beside `SuggestedRules` that renders nothing for a person
 * who keeps no preferences. This module is the one owner of the react-query
 * hooks, so the page itself must not read these queries.
 */
import { useState } from "react";

import { Loader2, Trash2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { toastApiError } from "@/lib/api/error-toast";
import {
  useDeletePersonalPreference,
  usePersonalPreferences,
  type PersonalPreference,
} from "@/lib/api/personal-preferences";
import { PREFERENCES_UNSEEN } from "@/lib/edition-copy";
import { cn } from "@/lib/utils";

function PreferenceRow({ preference }: { preference: PersonalPreference }) {
  const [confirming, setConfirming] = useState(false);
  const remove = useDeletePersonalPreference();

  const onDelete = () => {
    remove.mutate(preference.id, {
      onError: (error) => {
        setConfirming(false);
        toastApiError(
          "Couldn't delete that preference",
          error,
          "delete personal preference",
        );
      },
    });
  };

  return (
    <li className="flex items-start gap-3 px-4 py-2.5">
      <p className="min-w-0 flex-1 break-words text-sm text-text-primary">
        {preference.content}
      </p>
      {confirming ? (
        <span className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setConfirming(false)}
            disabled={remove.isPending}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            variant="default"
            onClick={onDelete}
            disabled={remove.isPending}
          >
            {remove.isPending && <Loader2 className="animate-spin" />}
            Delete
          </Button>
        </span>
      ) : (
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Delete preference: ${preference.content}`}
          onClick={() => setConfirming(true)}
          // Centred on the first line of a preference that wraps.
          className={cn("size-7", "-my-1 shrink-0")}
        >
          <Trash2 aria-hidden />
        </Button>
      )}
    </li>
  );
}

export function YourPreferences() {
  const { data } = usePersonalPreferences();
  // `Array.isArray`, never a truthiness check: this renders in the page's
  // toolbar, so a throw here takes the library down with it.
  const preferences = Array.isArray(data) ? data : [];
  if (preferences.length === 0) return null;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="secondary">
          <span className="tabular-nums">
            Your preferences · {preferences.length}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[30rem] rounded-xl border-neutral-200 p-0"
      >
        <div className="border-b border-border px-4 py-3">
          <p className="text-sm font-medium text-text-primary">
            Your preferences
          </p>
          <p className="mt-0.5 text-xs text-text-tertiary">
            Only you and your own agents see these. Your agent keeps one when
            you say how you like to work, and it comes back at the start of your
            sessions. Nobody reviews them, and {PREFERENCES_UNSEEN}.
          </p>
        </div>
        <ul className="max-h-80 divide-y divide-border overflow-y-auto">
          {preferences.map((preference) => (
            <PreferenceRow key={preference.id} preference={preference} />
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
