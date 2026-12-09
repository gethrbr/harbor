/**
 * A new Claude Code skill: its name, when an agent should use it, where it
 * applies (all projects or one) and what it says. Saved as
 * `<place>/.claude/skills/<name>/SKILL.md` through the Harbor app, with Undo
 * in History, like every other skill write.
 *
 * It opens as every pane does, in the column beside the list: the Skills page
 * opens it through its pane (`useSkillPane`) at `NEW_SKILL_PATH`, so words not
 * saved ask before they are thrown away, as an open SKILL.md edit does.
 */
import { useEffect, useId, useRef, useState } from "react";

import {
  PANE_ACTION,
  PaneBadge,
  PaneBody,
  PaneFooter,
  PaneHead,
  PaneShell,
} from "@/components/km/pane-frame";
import { ALL_PROJECTS, KM_NAMES } from "@/components/km/paths";
import { useSkillWrite } from "@/components/km/skill-sheet";
import {
  asSkillName,
  type SkillPlace,
  skillNameProblem,
} from "@/components/km/skills";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { SKILL_TEXT_MAX } from "@/lib/api/knowledge-contract";

const EVERYWHERE = "everywhere";

/** The pane's address while New skill is open: never a real SKILL.md path. */
export const NEW_SKILL_PATH = "harbor:new-skill";

export function NewSkillPane({
  places,
  startIn,
  takenIn,
  onClose,
  onDirty,
}: {
  places: readonly SkillPlace[];
  /** The place picked first: the project the screen shows, or all projects. */
  startIn: string | null;
  /** The Claude Code skill names already in a place, so a clash is said before saving. */
  takenIn: (repoId: string | null) => readonly string[];
  /** Cancel and the ✕: the page's pane asks first when there are words. */
  onClose: () => void;
  /** Whether there are words not saved, for the page's pane guard. */
  onDirty: (dirty: boolean) => void;
}): React.ReactElement {
  const formId = useId();
  const nameBox = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [place, setPlace] = useState<string>(startIn ?? EVERYWHERE);
  const [tried, setTried] = useState(false);
  // Saved: the pane closes in the render where the page has heard "not dirty".
  const [saved, setSaved] = useState(false);
  const { run, pending } = useSkillWrite();

  // The pane opens on its first field, as New rule opens on its words.
  useEffect(() => {
    nameBox.current?.focus();
  }, []);

  const dirty = !saved && (name !== "" || description !== "" || body !== "");
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);
  // A saved skill never asks to be thrown away: by this effect, the page's
  // pane already knows nothing is waiting.
  useEffect(() => {
    if (saved) onClose();
  }, [saved, onClose]);

  const repoId = place === EVERYWHERE ? null : place;
  const where = places.find((p) => p.repoId === repoId) ?? places[0];
  const nameProblem = skillNameProblem(name, takenIn(repoId));
  const descriptionProblem =
    description.trim() === ""
      ? "Say what it does and when an agent should use it."
      : null;

  const add = (): void => {
    setTried(true);
    if (nameProblem || descriptionProblem) return;
    run(
      {
        type: "skill-new",
        skill: { name, description: description.trim(), body, repoId },
      },
      {
        done: `Added ${name}`,
        description:
          repoId === null
            ? "Claude Code can use it in every project."
            : `Claude Code can use it in ${where?.label ?? "that project"}.`,
        failed: `${name} was not added`,
      },
      () => setSaved(true),
    );
  };

  return (
    <PaneShell label="New skill">
      <PaneHead onClose={onClose}>
        <PaneBadge>New skill</PaneBadge>
      </PaneHead>
      <PaneBody>
        <p className="text-xs leading-relaxed text-text-secondary">
          A skill is a set of steps Claude Code loads when a task calls for it.
          Harbor saves it in its own folder, and Undo in {KM_NAMES.history}{" "}
          takes it away again.
        </p>
        <form
          id={formId}
          aria-label="New skill"
          className="mt-4 grid gap-5"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <div className="grid gap-1.5">
            <Label htmlFor="skill-name">Name</Label>
            <Input
              id="skill-name"
              ref={nameBox}
              value={name}
              autoComplete="off"
              spellCheck={false}
              placeholder="release-notes"
              aria-invalid={tried && nameProblem !== null}
              onChange={(e) => setName(asSkillName(e.target.value))}
            />
            <p
              className={
                tried && nameProblem
                  ? "text-xs text-destructive"
                  : "text-xs text-text-tertiary"
              }
            >
              {tried && nameProblem
                ? nameProblem
                : "Lowercase letters, digits and hyphens. It is also the folder's name."}
            </p>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="skill-description">When to use it</Label>
            <Input
              id="skill-description"
              value={description}
              maxLength={1024}
              placeholder="Write release notes from the pull requests merged since the last tag"
              aria-invalid={tried && descriptionProblem !== null}
              onChange={(e) => setDescription(e.target.value)}
            />
            <p
              className={
                tried && descriptionProblem
                  ? "text-xs text-destructive"
                  : "text-xs text-text-tertiary"
              }
            >
              {tried && descriptionProblem
                ? descriptionProblem
                : "Agents read this line to decide when to load the skill."}
            </p>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="skill-place">Applies</Label>
            <Select value={place} onValueChange={setPlace}>
              <SelectTrigger id="skill-place" aria-label="Applies">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {places.map((p) => (
                  <SelectItem
                    key={p.repoId ?? EVERYWHERE}
                    value={p.repoId ?? EVERYWHERE}
                  >
                    {p.repoId === null ? ALL_PROJECTS : `Only in ${p.label}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="skill-body">Steps</Label>
            <Textarea
              id="skill-body"
              value={body}
              maxLength={SKILL_TEXT_MAX}
              placeholder="The steps an agent follows when it uses this skill."
              onChange={(e) => setBody(e.target.value)}
              className="min-h-[240px] resize-y text-sm leading-relaxed"
            />
          </div>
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
            <Button
              type="submit"
              form={formId}
              className={PANE_ACTION}
              disabled={pending}
            >
              Add skill
            </Button>
          </>
        }
      />
    </PaneShell>
  );
}
