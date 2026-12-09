import { useTranslation } from "react-i18next";

import { Label } from "@/components/ui/label";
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

// Shared scope picker. Extracted from rule-detail-drawer so the
// same downgrade-clears-children behaviour drives both the per-entity drawers
// and the new BulkRescopeDialog. Caller owns the {scopeLevel, spaceId} pair;
// the picker just enforces internal coherence.
//
// Coherence the picker enforces on every onChange:
//   WORKSPACE → spaceId=null
//   PROJECT   → spaceId kept
//
// Backend resolveApprovalScope / normalizeBulkRescope also enforce this on
// the server side; the picker is
// the friendly UX twin, not the security boundary.
//
// The ladder is two rungs. PROJECT *is* the narrowest thing an atom can
// be scoped to.

const SCOPE_LEVELS: ContextScopeLevel[] = ["WORKSPACE", "PROJECT"];

export interface ScopePickerValue {
  scopeLevel: ContextScopeLevel;
  spaceId: string | null;
}

export function ScopePicker({
  value,
  onChange,
  disabled,
  levels = SCOPE_LEVELS,
  readOnly = false,
}: {
  value: ScopePickerValue;
  onChange: (next: ScopePickerValue) => void;
  disabled?: boolean;
  // Restrict the selectable levels. Defaults to both; the GitHub repo opt-in
  // passes ["PROJECT"] since a repo's atoms must never be workspace-wide (the
  // connector drops a WORKSPACE scope).
  levels?: ContextScopeLevel[];
  /**
   * Render the scope as a READING, for the view-only drawer. Twin of
   * `MultiScopePicker`'s prop of the same name - see it for why this lives in
   * the picker rather than being spelled out by each drawer, and for why it is
   * not the same thing as {@link disabled}.
   */
  readOnly?: boolean;
}) {
  const { t } = useTranslation("context");
  const spaces = useWorkspaceStore((s) => s.activeWorkspace?.spaces ?? []);
  const vocabulary = useScopeVocabulary();

  const handleLevelChange = (level: ContextScopeLevel) => {
    onChange({
      scopeLevel: level,
      spaceId: level === "WORKSPACE" ? null : value.spaceId,
    });
  };

  if (readOnly) {
    const space = spaces.find((p) => p.id === value.spaceId);
    return (
      <div className="flex flex-col gap-3">
        <FieldRow label={t("scope.label")}>
          <ReadValue>{vocabulary.levelLabel(value.scopeLevel)}</ReadValue>
        </FieldRow>
        {value.scopeLevel === "PROJECT" && (
          <FieldRow label={vocabulary.midLabel}>
            {/* The id is the fallback, not a blank: a PROJECT-scoped atom
                pointing at a Space this reader cannot see still has to render
                as something, and the id is at least answerable. */}
            <ReadValue>{space?.name ?? value.spaceId ?? "None"}</ReadValue>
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
          <SelectTrigger className="h-8 w-full max-w-[220px] text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {levels.map((s) => (
              <SelectItem key={s} value={s}>
                {vocabulary.levelLabel(s)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FieldRow>

      {value.scopeLevel === "PROJECT" && (
        <FieldRow label={vocabulary.midLabel}>
          <Select
            value={value.spaceId ?? ""}
            onValueChange={(spaceId) =>
              onChange({ scopeLevel: value.scopeLevel, spaceId })
            }
            disabled={disabled}
          >
            <SelectTrigger className="h-8 w-full max-w-[220px] text-xs">
              <SelectValue placeholder={vocabulary.midPlaceholder} />
            </SelectTrigger>
            <SelectContent>
              {spaces.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FieldRow>
      )}
    </div>
  );
}

// Picker is internally coherent - this helper tells the caller whether the
// current value is _complete_ enough to submit (PROJECT needs spaceId).
// Mirrors `resolveApprovalScope` / `normalizeBulkRescope`.
export function isScopePickerValueComplete(value: ScopePickerValue): boolean {
  return value.scopeLevel === "WORKSPACE" || !!value.spaceId;
}

/**
 * A scope reading in the control column. Twin of `MultiScopePicker`'s.
 *
 * `w-full max-w-[220px]` is load-bearing here and not in the twin.
 * `FieldRow` below is still `flex justify-between` (the multi picker's is a
 * grid, and its comment records why): the column only lines up because every
 * control in it carries that exact width. A bare span has no width, so
 * `justify-between` pinned it to the right edge and the Scope row sat 150px
 * out from Type, Category, Status and Owner. Wearing the control's width puts
 * the reading in the control's place.
 */
function ReadValue({ children }: { children: React.ReactNode }) {
  return (
    <span className="w-full max-w-[220px] truncate text-xs text-text-primary">
      {children}
    </span>
  );
}

function FieldRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <Label className="text-xs text-text-tertiary">{label}</Label>
      {children}
    </div>
  );
}
