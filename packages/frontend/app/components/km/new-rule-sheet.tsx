/**
 * New rule: two questions, "What should your agents know?" and "Who
 * should know it?". Every agent (kept in Harbor) is the default; one file is
 * the advanced choice, written by the Harbor app after it shows the change.
 *
 * It opens as every pane does, in the column beside the list (the page wraps
 * it in a `PaneShell`), with the shared head, body and footer.
 */
import { useEffect, useId, useRef, useState } from "react";

import { Check } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { AgentId, ItemTarget } from "@/lib/api/knowledge-contract";
import { KM_NAMES, KM_ONE } from "@/lib/constants/km-names";
import { cn } from "@/lib/utils";

import { AgentPills } from "./agent-pills";
import { harborBridge } from "./bridge";
import { LockedHint } from "./locked-hint";
import type { RuleFileChoice } from "./manager";
import {
  PANE_ACTION,
  PaneBadge,
  PaneBody,
  PaneFooter,
  PaneHead,
} from "./pane-frame";
import { KM_FOCUS } from "./parts";

const EVERY_PROJECT = "__every__";

export interface NewRuleChoice {
  text: string;
  target: ItemTarget;
}

export function NewRulePane({
  onClose,
  initialText,
  initialRepo,
  initialWhere = "harbor",
  repos,
  files,
  agents,
  busy,
  onAdd,
}: {
  onClose: () => void;
  /** What was typed in the search, when the rule was not found. */
  initialText: string;
  /** The project picked in the sidebar: "For" starts on it. */
  initialRepo?: string | null;
  /**
   * Where it starts: kept in Harbor (opened from Learnings) or in a rules file
   * (opened from Rules files). A file start falls back to Harbor when this Mac
   * has no rules file to pick.
   */
  initialWhere?: "harbor" | "file";
  repos: readonly { id: string; name: string }[];
  /** Rules files on this Mac, for the advanced choice, in plain words. */
  files: readonly RuleFileChoice[];
  /** The agents on this Mac, to say who will know it. */
  agents: readonly AgentId[];
  busy: boolean;
  onAdd: (choice: NewRuleChoice) => void;
}): React.ReactElement {
  const [text, setText] = useState(initialText);
  const [where, setWhere] = useState<"harbor" | "file">(
    initialWhere === "file" && files.length > 0 ? "file" : "harbor",
  );
  // A picked project that is one of the choices, else Every project.
  const startRepo =
    initialRepo && repos.some((r) => r.id === initialRepo)
      ? initialRepo
      : EVERY_PROJECT;
  const [repoId, setRepoId] = useState<string>(startRepo);
  const [path, setPath] = useState<string>("");
  const box = useRef<HTMLTextAreaElement>(null);
  const textId = useId();
  const whoId = useId();
  const formId = useId();

  // The page mounts the pane fresh each time it opens: the words box is first.
  useEffect(() => {
    box.current?.focus();
  }, []);

  const toFile = where === "file";
  const needsApp = toFile && !harborBridge();
  const ready = text.trim() !== "" && (!toFile || path !== "");
  const file = files.find((f) => f.path === path) ?? null;
  const knows: readonly AgentId[] = toFile ? (file?.readers ?? []) : agents;

  const submit = (): void => {
    if (!ready || busy || needsApp) return;
    onAdd({
      text: text.trim(),
      target: toFile
        ? { kind: "file", path }
        : {
            kind: "harbor",
            repoId: repoId === EVERY_PROJECT ? null : repoId,
          },
    });
  };

  return (
    <>
      <PaneHead onClose={onClose}>
        <PaneBadge>New {KM_ONE.instructions}</PaneBadge>
      </PaneHead>
      <PaneBody>
        <form
          id={formId}
          aria-label={`New ${KM_ONE.instructions}`}
          className="grid gap-5"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="grid gap-2">
            <label
              htmlFor={textId}
              className="text-sm font-medium text-text-tertiary"
            >
              What should your agents know?
            </label>
            <Textarea
              id={textId}
              ref={box}
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  submit();
                }
              }}
              rows={6}
              placeholder="Use pnpm, never npm. Tests run with vitest."
              className="min-h-[132px] resize-y text-sm leading-5"
            />
          </div>

          <fieldset className="grid gap-2">
            <legend
              id={whoId}
              className="mb-2 text-sm font-medium text-text-tertiary"
            >
              Who should know it?
            </legend>
            <div
              role="radiogroup"
              aria-labelledby={whoId}
              className="grid gap-2"
            >
              <Choice
                on={!toFile}
                title="Every agent"
                detail="Kept in Harbor with your learnings, and given to each agent when a task needs it."
                onPick={() => setWhere("harbor")}
              />
              {files.length > 0 && (
                <Choice
                  on={toFile}
                  title="One rules file"
                  detail="Written into a file you pick. Only the agents that read that file get it."
                  onPick={() => setWhere("file")}
                />
              )}
            </div>
          </fieldset>

          {/* Keyed, so switching swaps two pickers rather than reusing one
              whose options change under it (Radix then reports "" as a pick,
              and the project went blank). */}
          {toFile ? (
            <Picker
              key="file"
              label="The file"
              value={path}
              onChange={setPath}
              placeholder="Pick a rules file"
              options={files.map((f) => ({ id: f.path, name: f.label }))}
            />
          ) : (
            repos.length > 0 && (
              <Picker
                key="project"
                label="For"
                value={repoId}
                onChange={setRepoId}
                options={[
                  { id: EVERY_PROJECT, name: "Every project" },
                  ...repos,
                ]}
              />
            )
          )}

          {agents.length > 1 && (
            <p className="flex items-center gap-2 text-xs text-text-tertiary">
              {toFile && !file ? (
                "Pick a file to see who will know it."
              ) : (
                <>
                  Who will know it
                  <AgentPills readers={knows} agents={agents} max={4} />
                </>
              )}
            </p>
          )}

          <p className="text-xs text-text-tertiary">
            {toFile
              ? "You\u2019ll see the change before it\u2019s saved."
              : `You can take it back in ${KM_NAMES.history}.`}
          </p>
        </form>
      </PaneBody>
      <PaneFooter
        end={
          <>
            <Button
              type="button"
              variant="ghost"
              className={PANE_ACTION}
              onClick={onClose}
            >
              Cancel
            </Button>
            <LockedHint locked={needsApp}>
              <Button
                type="submit"
                form={formId}
                variant="default"
                className={PANE_ACTION}
                disabled={!ready || needsApp}
                aria-busy={busy || undefined}
              >
                Add {KM_ONE.instructions}
              </Button>
            </LockedHint>
          </>
        }
      />
    </>
  );
}

function Choice({
  on,
  title,
  detail,
  onPick,
}: {
  on: boolean;
  title: string;
  detail: string;
  onPick: () => void;
}): React.ReactElement {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      onClick={onPick}
      className={cn(
        KM_FOCUS,
        "grid grid-cols-[16px_minmax(0,1fr)] items-start gap-3 rounded-lg border-[0.5px] px-3 py-2.5 text-left transition-colors active:bg-button-ghost-pressed",
        on
          ? "border-text-tertiary bg-selected-row"
          : "border-border hover:bg-accent",
      )}
    >
      {/* A check on the picked card, never a radio dot (Roei, 2026-12-09:
          "remove the dot" on the menu's radio). */}
      <span aria-hidden className="mt-0.5 grid size-4 place-items-center">
        {on && <Check className="size-4 text-text-primary" />}
      </span>
      <span>
        <span className="block text-sm font-medium text-text-primary">
          {title}
        </span>
        <span className="block text-xs leading-5 text-text-tertiary">
          {detail}
        </span>
      </span>
    </button>
  );
}

function Picker({
  label,
  value,
  onChange,
  options,
  placeholder = "Pick one",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly { id: string; name: string }[];
  placeholder?: string;
}): React.ReactElement {
  return (
    <div className="flex items-center gap-3">
      <span className="w-16 text-sm font-medium text-text-tertiary">
        {label}
      </span>
      <Select
        value={value}
        onValueChange={(next) => {
          // Never a pick: an empty value is Radix clearing a stale choice.
          if (next) onChange(next);
        }}
      >
        <SelectTrigger aria-label={label} className="h-8 flex-1 text-sm">
          <SelectValue placeholder={placeholder}>
            {options.find((o) => o.id === value)?.name ?? (
              <span className="text-text-tertiary">{placeholder}</span>
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.id} value={option.id}>
              {option.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
