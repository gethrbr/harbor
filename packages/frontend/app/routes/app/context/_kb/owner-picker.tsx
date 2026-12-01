import { useMemo, useState } from "react";

import { Check, ChevronDown, UserX } from "lucide-react";

import {
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { UserAvatar } from "@/components/ui/user-avatar";
import { displayName } from "@/lib/utils/display-name";
import { useUserStore } from "@/stores/user";

// Shared owner picker used by the rule and memory drawers.
// Mirrors the Linear-streaming-picker pattern: click → set immediately +
// close. `null` selection un-owns the row (the route for de-stewarding).
// Renders a compact avatar+name trigger so it slots into the existing
// FieldRow rhythm in each drawer.

export interface OwnerPickerValue {
  id: string;
  name: string | null;
  email: string;
  avatar: string | null;
}

interface OwnerPickerProps {
  value: OwnerPickerValue | null;
  onChange: (next: OwnerPickerValue | null) => void;
  disabled?: boolean;
  /**
   * What "nobody" is called here. Defaults to the ownership reading, and is
   * overridden by the identity-link surface,
   * where the same control answers a different question: an external login with
   * no person behind it is *not linked*, and calling that "Unowned" would say
   * the knowledge has no steward when what we mean is we cannot name its author.
   */
  emptyLabel?: string;
}

/** The one person a row can be owned by: you. */
function useSignedInPerson(): {
  people: OwnerPickerValue[];
  isLoading: false;
} {
  const me = useUserStore((s) => s.user);
  const people = useMemo(
    () =>
      me
        ? [
            {
              id: me.id,
              name: me.name ?? null,
              email: me.email,
              avatar: me.avatar ?? null,
            },
          ]
        : [],
    [me],
  );
  return { people, isLoading: false };
}

export function OwnerPicker({
  value,
  onChange,
  disabled,
  emptyLabel = "Unowned",
}: OwnerPickerProps) {
  const { people, isLoading } = useSignedInPerson();
  const [open, setOpen] = useState(false);

  const triggerLabel = value
    ? displayName(value)
    : isLoading
      ? "Loading…"
      : emptyLabel;

  return (
    <Popover open={open} onOpenChange={(o) => !disabled && setOpen(o)}>
      <PopoverTrigger asChild>
        {/* A field, not a Button: it sits in a column of `SelectTrigger`s
            (Category, Scope, Status) and was the one pill among them. Same
            box, edge, radius, type and focus halo as those triggers. */}
        <button
          type="button"
          className="flex h-8 w-[220px] items-center justify-between gap-2 rounded-lg border border-input bg-card px-3 text-xs text-text-primary transition-[background-color,border-color,box-shadow] duration-press ease-apple active:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:border-foreground/40 focus-visible:ring-[3px] focus-visible:ring-ring/10"
          disabled={disabled}
        >
          <span className="flex items-center gap-2 truncate">
            {value ? (
              <UserAvatar
                size="xs"
                user={{
                  name: value.name,
                  email: value.email,
                  avatar: value.avatar,
                }}
              />
            ) : (
              <span className="flex size-5 items-center justify-center rounded-full bg-neutral-100 text-text-tertiary">
                <UserX className="!size-3" />
              </span>
            )}
            <span className="truncate">{triggerLabel}</span>
          </span>
          <ChevronDown className="size-4 shrink-0 opacity-50" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="w-[260px] p-0 rounded-lg border border-neutral-200 shadow-float"
        align="end"
      >
        <Command>
          <CommandList>
            <CommandGroup>
              <CommandItem
                value="unowned"
                onSelect={() => {
                  onChange(null);
                  setOpen(false);
                }}
                className="gap-2"
              >
                <span className="flex size-5 items-center justify-center rounded-full bg-neutral-100 text-text-tertiary">
                  <UserX className="!size-3" />
                </span>
                <span className="flex-1 text-text-tertiary">{emptyLabel}</span>
                {!value && <Check className="!size-3" />}
              </CommandItem>
              {people.map((person) => (
                <CommandItem
                  key={person.id}
                  value={`${person.name ?? ""} ${person.email} ${person.id}`}
                  onSelect={() => {
                    onChange(person);
                    setOpen(false);
                  }}
                  className="gap-2"
                >
                  <UserAvatar
                    size="xs"
                    user={{
                      name: person.name,
                      email: person.email,
                      avatar: person.avatar,
                    }}
                  />
                  <span className="flex-1 truncate">{displayName(person)}</span>
                  {value?.id === person.id && <Check className="!size-3" />}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
