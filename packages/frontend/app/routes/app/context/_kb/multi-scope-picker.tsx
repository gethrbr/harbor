import { useMemo } from "react";

import { Check, ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { ContextScopeLevel } from "@/lib/api/conventions";
import { useWorkspaceStore } from "@/stores/workspaces";

import { useScopeVocabulary } from "./scope-vocabulary";

// Multi-target scope picker: atom X → Spaces {1,2,3}. The caller owns the
// {scopeLevel, spaceIds} pair; the picker keeps it coherent (WORKSPACE clears
// the ids, PROJECT uses them), as `normalizeConventionScope` and
// `readScopeTargets` do on the wire. Rules use it; the single-target
// `ScopePicker` next door serves `Fact`, which keeps one target.
// The ladder is two rungs.

const SCOPE_LEVELS: ContextScopeLevel[] = ["WORKSPACE", "PROJECT"];

export interface MultiScopeValue {
  scopeLevel: ContextScopeLevel;
  spaceIds: string[];
}

export function isMultiScopeComplete(value: MultiScopeValue): boolean {
  return value.scopeLevel === "WORKSPACE" || value.spaceIds.length > 0;
}

export function MultiScopePicker({
  value,
  onChange,
  disabled,
  readOnly = false,
}: {
  value: MultiScopeValue;
  onChange: (next: MultiScopeValue) => void;
  disabled?: boolean;
  /**
   * Render the scope as a reading rather than as controls, for the view-only
   * drawer a reader without manage rights gets.
   *
   * It lives here because this component owns the words: `useScopeVocabulary`
   * decides whether the rung is called a Space or a Space, and the id to name
   * map is here too.
   *
   * Distinct from {@link disabled}, which is a control you are being
   * refused - greyed, still chevroned, still tab-stopped. This renders no
   * control at all.
   */
  readOnly?: boolean;
}) {
  const { t } = useTranslation("context");
  const spaces = useWorkspaceStore((s) => s.activeWorkspace?.spaces ?? []);
  const vocabulary = useScopeVocabulary();

  const spaceName = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of spaces) map.set(p.id, p.name);
    return map;
  }, [spaces]);

  const handleLevelChange = (level: ContextScopeLevel) => {
    onChange({
      scopeLevel: level,
      spaceIds: level === "WORKSPACE" ? [] : value.spaceIds,
    });
  };

  const toggleSpace = (id: string) => {
    const set = new Set(value.spaceIds);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    onChange({ ...value, spaceIds: Array.from(set) });
  };

  if (readOnly) {
    const names = value.spaceIds.map((id) => spaceName.get(id) ?? id);
    return (
      <div className="flex flex-col gap-3">
        <FieldRow label={t("scope.label")}>
          <ReadValue>{vocabulary.levelLabel(value.scopeLevel)}</ReadValue>
        </FieldRow>
        {value.scopeLevel === "PROJECT" && (
          <FieldRow label={vocabulary.midLabel}>
            {/* The em-dash branch is not decoration. A PROJECT-scoped atom
                with an empty target list is a real stored state (the legacy
                mirror-`spaceId` rows the drawer falls back for), and a blank
                cell there reads as a failed lookup rather than as "none". */}
            <ReadValue>{names.length ? names.join(", ") : "None"}</ReadValue>
          </FieldRow>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <FieldRow label={t("scope.label")}>
        <Select
          value={value.scopeLevel}
          onValueChange={(v) => handleLevelChange(v as ContextScopeLevel)}
          disabled={disabled}
        >
          <SelectTrigger className="h-8 w-[220px] text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SCOPE_LEVELS.map((s) => (
              <SelectItem key={s} value={s}>
                {vocabulary.levelLabel(s)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FieldRow>

      {value.scopeLevel === "PROJECT" && (
        <MultiSelectRow
          label={vocabulary.midLabel}
          placeholder={vocabulary.midPlaceholder}
          selectedNames={value.spaceIds.map((id) => spaceName.get(id) ?? id)}
          disabled={disabled}
        >
          {spaces.map((p) => (
            <OptionRow
              key={p.id}
              label={p.name}
              checked={value.spaceIds.includes(p.id)}
              onClick={() => toggleSpace(p.id)}
            />
          ))}
        </MultiSelectRow>
      )}
    </div>
  );
}

/**
 * How many Space names the trigger spells out before it counts the rest.
 * Two fits most selections whole in 220px; past that, `+N` says how many more.
 */
const NAMED_IN_TRIGGER = 2;

/**
 * The trigger names the Spaces (truncated, then `+N`, as the /knowledge Space
 * column does). To drop a Space, untick it in the list.
 */
function MultiSelectRow({
  label,
  placeholder,
  selectedNames,
  disabled,
  children,
}: {
  label: string;
  placeholder: string;
  selectedNames: string[];
  disabled?: boolean;
  children: React.ReactNode;
}) {
  const named = selectedNames.slice(0, NAMED_IN_TRIGGER);
  const more = selectedNames.length - named.length;
  return (
    <FieldRow label={label}>
      <Popover>
        <PopoverTrigger asChild disabled={disabled}>
          <button
            type="button"
            // Every name, for the ones the width or the `+N` hides.
            aria-label={
              selectedNames.length === 0
                ? label
                : `${label}: ${selectedNames.join(", ")}`
            }
            title={selectedNames.join(", ") || undefined}
            className="flex h-8 w-[220px] items-center justify-between gap-2 rounded-lg border border-input bg-transparent px-3 text-xs text-text-secondary hover:bg-accent disabled:opacity-50"
          >
            {selectedNames.length === 0 ? (
              <span className="truncate">{placeholder}</span>
            ) : (
              <span className="flex min-w-0 items-baseline gap-1">
                {/* Only the names truncate; `+N` is the half a narrow
                    trigger must not eat. */}
                <span className="truncate text-text-primary">
                  {named.join(", ")}
                </span>
                {more > 0 && (
                  <span className="shrink-0 tabular-nums text-text-tertiary">
                    +{more}
                  </span>
                )}
              </span>
            )}
            <ChevronDown className="!size-3 shrink-0 opacity-50" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-[240px] p-1">
          <ScrollArea className="max-h-[260px]">{children}</ScrollArea>
        </PopoverContent>
      </Popover>
    </FieldRow>
  );
}

function OptionRow({
  label,
  checked,
  onClick,
}: {
  label: string;
  checked: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center justify-between rounded px-2 py-1.5 text-left text-xs hover:bg-neutral-100/40"
    >
      <span className="truncate">{label}</span>
      {checked && <Check className="!size-3 shrink-0 text-text-primary" />}
    </button>
  );
}

/**
 * A scope reading in the control column. Mirrors `DrawerReadValue` in
 * `drawer-chrome.tsx`; kept local like `FieldRow` below so the read-only rows
 * line up with the editable ones.
 */
function ReadValue({ children }: { children: React.ReactNode }) {
  return (
    <span className="min-w-0 truncate text-xs text-text-primary">
      {children}
    </span>
  );
}

/**
 * The same grid as `DrawerFieldRow`, kept as a local copy so a dialog using
 * this picker (`bulk-rescope-dialog.tsx`) need not depend on `drawer-chrome`.
 */
function FieldRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_220px] items-center gap-3">
      <Label className="text-xs text-text-tertiary">{label}</Label>
      {children}
    </div>
  );
}
