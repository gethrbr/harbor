import { useEffect, useState } from "react";

import { Archive, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  MinLengthHint,
  isUnderMinLength,
  minLengthReason,
} from "@/components/shared/min-length-hint";
import { WhyDisabled } from "@/components/shared/why-disabled";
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
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useArchiveUndo } from "@/lib/api/archive-undo";
import { atomAuthor } from "@/lib/api/atom-author";
import {
  type ContextScopeLevel,
  type Fact,
  type FactCategory,
  type FactStatus,
  type FactType,
  useArchiveFact,
  useCreateFact,
  useUpdateFact,
} from "@/lib/api/facts";
import { FACT_NOUN, MEMORY_SUBTITLE } from "@/lib/edition-copy";
import { displayName } from "@/lib/utils/display-name";

import {
  DrawerBody,
  DrawerFieldRow,
  DrawerFields,
  DrawerFooter,
  DrawerHeader,
  DrawerReadBody,
  DrawerReadValue,
  DrawerSection,
  KNOWLEDGE_DRAWER_PANEL,
  formatTimeAgo,
} from "./drawer-chrome";
import { OriginBlock } from "./origin-block";
import { OwnerPicker, type OwnerPickerValue } from "./owner-picker";
import { ScopePicker } from "./scope-picker";
import { VerificationSection } from "./verification-section";
import { AuditActivity } from "../_overview/audit-activity";

const TYPES: FactType[] = ["FEEDBACK", "PROJECT", "REFERENCE"];

const CATEGORIES: FactCategory[] = [
  "CODING",
  "TESTING",
  "ARCHITECTURE",
  "TOOLING",
  "STYLE",
  "WORKFLOW",
  "OTHER",
];

const STATUSES: FactStatus[] = ["ACTIVE", "DRAFT", "ARCHIVED"];

/** The shortest each field Save takes, said under the field while unmet. */
const MEMORY_MINS = { name: 3, description: 5, content: 10 } as const;

export function MemoryDetailDrawer({
  open,
  onOpenChange,
  memory,
  readOnly = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  memory: Fact | null;
  /**
   * View-only, for a reader who can see this memory but not change it. Twin
   * of `RuleDetailDrawer`'s prop; see that one for the reasoning.
   */
  readOnly?: boolean;
}) {
  const { t } = useTranslation("context");
  const createMutation = useCreateFact();
  const updateMutation = useUpdateFact();
  // Quiet: the archive's one toast, with its Undo, is said below.
  const archiveMutation = useArchiveFact({ quiet: true });
  const announceArchived = useArchiveUndo();

  const isEdit = !!memory;

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState("");
  const [type, setType] = useState<FactType>("FEEDBACK");
  const [category, setCategory] = useState<FactCategory>("CODING");
  const [status, setStatus] = useState<FactStatus>("ACTIVE");
  const [scopeLevel, setScopeLevel] = useState<ContextScopeLevel>("WORKSPACE");
  const [selectedSpaceId, setSelectedSpaceId] = useState<string>("");
  // See rule-detail-drawer for the touched-vs-untouched contract.
  const [ownerDraft, setOwnerDraft] = useState<
    OwnerPickerValue | null | undefined
  >(undefined);

  useEffect(() => {
    if (!open) return;
    if (memory) {
      setName(memory.name);
      setDescription(memory.description);
      setContent(memory.content);
      setType(memory.type);
      setCategory(memory.category);
      setStatus(memory.status);
      setScopeLevel(memory.scopeLevel);
      setSelectedSpaceId(memory.spaceId ?? "");
      setOwnerDraft(undefined);
    } else {
      setName("");
      setDescription("");
      setContent("");
      setType("FEEDBACK");
      setCategory("CODING");
      setStatus("ACTIVE");
      setScopeLevel("WORKSPACE");
      setSelectedSpaceId("");
      setOwnerDraft(undefined);
    }
  }, [open, memory]);

  // The first field still short, in reading order, so the dead Save can say
  // which one it is waiting on.
  const shortField = (
    [
      { key: "name", label: t("memories.name"), value: name },
      {
        key: "description",
        label: t("memories.descriptionField"),
        value: description,
      },
      { key: "content", label: t("memories.content"), value: content },
    ] as const
  ).find(({ key, value }) => isUnderMinLength(value, MEMORY_MINS[key]));

  const handleSave = () => {
    const trimmedName = name.trim();
    const trimmedDescription = description.trim();
    const trimmedContent = content.trim();
    if (shortField) return;

    const scopeData = {
      scopeLevel,
      ...(scopeLevel === "PROJECT" && selectedSpaceId
        ? { spaceId: selectedSpaceId }
        : {}),
    };

    if (isEdit) {
      const ownerData =
        ownerDraft === undefined
          ? {}
          : { ownerId: ownerDraft ? ownerDraft.id : null };
      updateMutation.mutate(
        {
          memoryId: memory.id,
          data: {
            name: trimmedName,
            description: trimmedDescription,
            content: trimmedContent,
            type,
            category,
            status,
            ...scopeData,
            ...ownerData,
          },
        },
        { onSuccess: () => onOpenChange(false) },
      );
    } else {
      createMutation.mutate(
        {
          name: trimmedName,
          description: trimmedDescription,
          content: trimmedContent,
          type,
          category,
          status,
          ...scopeData,
        },
        { onSuccess: () => onOpenChange(false) },
      );
    }
  };

  const handleArchive = () => {
    if (!memory) return;
    archiveMutation.mutate(memory.id, {
      onSuccess: () => {
        announceArchived([
          {
            kind: "memory",
            id: memory.id,
            status: memory.status,
            lastReviewedAt: memory.lastReviewedAt,
          },
        ]);
        onOpenChange(false);
      },
    });
  };

  const saving = createMutation.isPending || updateMutation.isPending;
  const isPending = saving || archiveMutation.isPending;

  // Not gated on `saving`: the Save button's `loading` swallows a second
  // click and keeps its colour, where `disabled` would grey it out mid-write.
  const canSave =
    !shortField &&
    !archiveMutation.isPending &&
    (scopeLevel === "WORKSPACE" ||
      (scopeLevel === "PROJECT" && !!selectedSpaceId));

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className={KNOWLEDGE_DRAWER_PANEL}>
        {/* `DrawerHeader` renders the name into `SheetTitle`: one string for the
            sighted reader and the screen reader both. */}
        <DrawerHeader
          kind="MEMORY"
          title={
            readOnly
              ? `View ${FACT_NOUN}`
              : isEdit
                ? t("memories.edit")
                : t("memories.add")
          }
          subtitle={isEdit || readOnly ? undefined : MEMORY_SUBTITLE}
        />

        <DrawerBody>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="memory-name" className="text-xs text-text-tertiary">
              {t("memories.name")}
            </Label>
            {readOnly ? (
              <DrawerReadBody>{name}</DrawerReadBody>
            ) : (
              <>
                <Input
                  id="memory-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t("memories.namePlaceholder")}
                  maxLength={100}
                  aria-describedby={
                    isUnderMinLength(name, MEMORY_MINS.name)
                      ? "memory-name-min"
                      : undefined
                  }
                  className="h-8 text-sm"
                />
                <MinLengthHint
                  id="memory-name-min"
                  value={name}
                  min={MEMORY_MINS.name}
                />
              </>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <Label
              htmlFor="memory-description"
              className="text-xs text-text-tertiary"
            >
              {t("memories.descriptionField")}
            </Label>
            {readOnly ? (
              <DrawerReadBody>{description}</DrawerReadBody>
            ) : (
              <>
                <Input
                  id="memory-description"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={t("memories.descriptionPlaceholder")}
                  maxLength={300}
                  aria-describedby={
                    isUnderMinLength(description, MEMORY_MINS.description)
                      ? "memory-description-min"
                      : undefined
                  }
                  className="h-8 text-sm"
                />
                <div className="flex items-start gap-2">
                  <MinLengthHint
                    id="memory-description-min"
                    value={description}
                    min={MEMORY_MINS.description}
                  />
                  <span className="ml-auto text-xs text-text-tertiary tabular-nums">
                    {description.length}/300
                  </span>
                </div>
              </>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <Label
              htmlFor="memory-content"
              className="text-xs text-text-tertiary"
            >
              {t("memories.content")}
            </Label>
            {readOnly ? (
              <DrawerReadBody>{content}</DrawerReadBody>
            ) : (
              <Textarea
                id="memory-content"
                value={content}
                onChange={(e) => setContent(e.target.value)}
                placeholder={t("memories.contentPlaceholder")}
                // Six, down from ten. Ten rows is 230px of empty box over a
                // two-line memory - the same void the rule drawer's `rows={8}`
                // was, and the field still grows (`resize-y`) and the panel
                // still scrolls.
                rows={6}
                aria-describedby={
                  isUnderMinLength(content, MEMORY_MINS.content)
                    ? "memory-content-min"
                    : undefined
                }
                className="text-sm leading-relaxed resize-y"
              />
            )}
            {!readOnly && (
              <MinLengthHint
                id="memory-content-min"
                value={content}
                min={MEMORY_MINS.content}
              />
            )}
          </div>

          {/* One well, not five rows floating on a 560px panel - see
              `DrawerFields`. */}
          <DrawerFields>
            <DrawerFieldRow label={t("memories.type")}>
              {readOnly ? (
                <DrawerReadValue>{t(`memories.types.${type}`)}</DrawerReadValue>
              ) : (
                <Select
                  value={type}
                  onValueChange={(v) => setType(v as FactType)}
                >
                  <SelectTrigger className="h-8 w-[220px] text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {TYPES.map((tp) => (
                      <SelectItem key={tp} value={tp}>
                        {t(`memories.types.${tp}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </DrawerFieldRow>

            <DrawerFieldRow label={t("memories.category")}>
              {readOnly ? (
                <DrawerReadValue>
                  {t(`memories.categories.${category}`)}
                </DrawerReadValue>
              ) : (
                <Select
                  value={category}
                  onValueChange={(v) => setCategory(v as FactCategory)}
                >
                  <SelectTrigger className="h-8 w-[220px] text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CATEGORIES.map((c) => (
                      <SelectItem key={c} value={c}>
                        {t(`memories.categories.${c}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </DrawerFieldRow>

            <ScopePicker
              value={{ scopeLevel, spaceId: selectedSpaceId || null }}
              onChange={(next) => {
                setScopeLevel(next.scopeLevel);
                setSelectedSpaceId(next.spaceId ?? "");
              }}
              readOnly={readOnly}
            />

            <DrawerFieldRow label={t("memories.status")}>
              {readOnly ? (
                <DrawerReadValue>
                  {t(`memories.statuses.${status}`)}
                </DrawerReadValue>
              ) : (
                <Select
                  value={status}
                  onValueChange={(v) => setStatus(v as FactStatus)}
                >
                  <SelectTrigger className="h-8 w-[220px] text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {STATUSES.map((s) => (
                      <SelectItem key={s} value={s}>
                        {t(`memories.statuses.${s}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </DrawerFieldRow>

            {isEdit && (
              <DrawerFieldRow label="Owner">
                {readOnly ? (
                  <DrawerReadValue>
                    {memory.owner ? displayName(memory.owner) : "Unowned"}
                  </DrawerReadValue>
                ) : (
                  <OwnerPicker
                    value={ownerDraft === undefined ? memory.owner : ownerDraft}
                    onChange={setOwnerDraft}
                  />
                )}
              </DrawerFieldRow>
            )}
          </DrawerFields>

          {isEdit && memory.status === "ACTIVE" && (
            <DrawerSection title="Verification">
              <VerificationSection
                lastReviewedAt={memory.lastReviewedAt}
                createdAt={memory.createdAt}
                category={memory.category}
                owner={memory.owner}
              />
            </DrawerSection>
          )}

          {/* No sync count: `Fact.injectionCount` increments on every
              fetch of an active row, so it is a sync-fetch counter, not a
              serve count, and would mislabel as usage. */}
          {/* `Origin`: the same block the rule drawer renders. Memories are the
              rows connectors produce for non-engineering knowledge
              (`draftFactFor`), so they carry a `recommendationId` whose
              permalink, capture time and verbatim sentence show here. */}
          {isEdit && (
            <DrawerSection title="Origin">
              <OriginBlock
                recommendationId={memory.recommendationId}
                selfId={memory.id}
                author={atomAuthor(memory.createdBy, memory.authorIdentity)}
              />
              {/* Still no `Last reviewed` row: the Verification block above
                  renders that same field, and two readings of one timestamp in
                  one panel is how a reader finds a disagreement that isn't
                  there. */}
              <p className="text-xs text-text-tertiary">
                Last updated {formatTimeAgo(memory.updatedAt)}
              </p>
            </DrawerSection>
          )}

          {isEdit && (
            <DrawerSection title="History">
              <div className="-mx-5">
                <AuditActivity
                  entityType="FACT"
                  entityId={memory.id}
                  chrome="bare"
                  emptyTitle="No history yet"
                  emptyDescription={`Edits, archives, and approvals on this ${FACT_NOUN} will appear here.`}
                />
              </div>
            </DrawerSection>
          )}
        </DrawerBody>

        <DrawerFooter>
          {readOnly ? (
            <>
              <span />
              <Button variant="secondary" onClick={() => onOpenChange(false)}>
                Close
              </Button>
            </>
          ) : (
            <>
              {isEdit && memory.status !== "ARCHIVED" ? (
                // Ghost, not red: an archived memory comes back from Undo.
                <Button
                  variant="ghost"
                  onClick={handleArchive}
                  disabled={saving || archiveMutation.isPending}
                >
                  {archiveMutation.isPending && (
                    <Loader2 className="animate-spin" />
                  )}
                  <Archive />
                  {t("memories.archive")}
                </Button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  onClick={() => onOpenChange(false)}
                  disabled={isPending}
                >
                  Cancel
                </Button>
                <WhyDisabled
                  reason={
                    shortField
                      ? minLengthReason(
                          shortField.label,
                          MEMORY_MINS[shortField.key],
                        )
                      : undefined
                  }
                >
                  <Button
                    variant="default"
                    onClick={handleSave}
                    disabled={!canSave || saving}
                  >
                    {saving && <Loader2 className="animate-spin" />}
                    {isEdit ? "Save changes" : `Create ${FACT_NOUN}`}
                  </Button>
                </WhyDisabled>
              </div>
            </>
          )}
        </DrawerFooter>
      </SheetContent>
    </Sheet>
  );
}
