import { useEffect, useMemo, useRef, useState } from "react";

import { Archive, ChevronRight, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";

import { DiscardDraftDialog } from "@/components/shared/discard-draft-dialog";
import {
  MinLengthHint,
  isUnderMinLength,
  minLengthMessage,
} from "@/components/shared/min-length-hint";
import { StatRow } from "@/components/shared/stat-row";
import { WhyDisabled } from "@/components/shared/why-disabled";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { DatePicker } from "@/components/ui/date-picker";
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
import { useDiscardGuard } from "@/hooks/use-discard-guard";
import { useArchiveUndo } from "@/lib/api/archive-undo";
import { atomAuthor } from "@/lib/api/atom-author";
import { useAtomUsage } from "@/lib/api/context-overview";
import {
  type Convention,
  type ConventionCategory,
  type ConventionStatus,
  useArchiveConvention,
  useCreateConvention,
  useUpdateConvention,
} from "@/lib/api/conventions";
import { useSpaceReach } from "@/lib/api/space-reach";
import { LEARNING_BODY_MAX_LENGTH } from "@/lib/constants";
import { cn } from "@/lib/utils";
import { displayName } from "@/lib/utils/display-name";

import {
  DrawerBody,
  DrawerFact,
  DrawerFacts,
  DrawerFieldRow,
  DrawerFields,
  DrawerFooter,
  DrawerHeader,
  DrawerReadBody,
  DrawerReadValue,
  DrawerSection,
  formatTimeAgo,
  KNOWLEDGE_DRAWER_PANEL,
} from "./drawer-chrome";
import {
  isMultiScopeComplete,
  MultiScopePicker,
  type MultiScopeValue,
} from "./multi-scope-picker";
import { OriginBlock } from "./origin-block";
import { OwnerPicker, type OwnerPickerValue } from "./owner-picker";
import { ReachSentence } from "./reach-sentence";
import { ReviewCatchChip, useReviewCatchCount } from "./review-catch-chip";
import { VerificationSection } from "./verification-section";
import { parseWindow } from "../_knowledge/knowledge-filters";
import {
  conventionKind,
  conventionTargets,
  KIND_LABELS,
} from "../_knowledge/knowledge-rows";
import { WINDOW_LABELS } from "../_knowledge/measurement-header";
import { formatLastUsed } from "../_knowledge/usage-cells";
import { AuditActivity } from "../_overview/audit-activity";

const CATEGORIES: ConventionCategory[] = [
  "CODING",
  "TESTING",
  "ARCHITECTURE",
  "TOOLING",
  "STYLE",
  "WORKFLOW",
  "OTHER",
];

const STATUSES: ConventionStatus[] = ["ACTIVE", "DRAFT", "ARCHIVED"];

/**
 * The server's bound (`convention.validation.ts`, on both create and update).
 * A named constant so the counter, the save gate and the sentence explaining
 * the block cannot drift from each other.
 */
const CONVENTION_BODY_MAX = LEARNING_BODY_MAX_LENGTH;
/** The shortest body Save takes, said under the field while it is unmet. */
const RULE_BODY_MIN = 5;

/**
 * Whether the drawer shows a rule's owner. Ownership names which teammate
 * stewards a rule; this edition has one person, so it is off and the code
 * stays for the team edition.
 */
const SHOWS_OWNER = false;

/** `YYYY-MM-DD` of a stored end date, or "" for a rule that never expires. */
function expiresOnOf(convention: Convention | null): string {
  return convention?.expiresAt ? convention.expiresAt.slice(0, 10) : "";
}

/**
 * the end of the picked day, in UTC, which is how
 * `resolveHorizon` stores every date it reads. The sweep archives the rule
 * once that instant has passed.
 */
function endOfDayIso(day: string): string {
  return `${day}T23:59:59.999Z`;
}

export function RuleDetailDrawer({
  open,
  onOpenChange,
  convention,
  readOnly = false,
  askedAbout,
  aboutCommand,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  convention: Convention | null;
  /**
   * What the agents searched for, from the *Write it* button on `/review`'s
   * unanswered questions.
   *
   * It is the question, never the body: these are tokenized search words, what
   * somebody looked for, not what anybody should be told. The body stays empty
   * (so the starters show) and these are shown above it as the thing being
   * answered. Ignored when `convention` is set.
   */
  askedAbout?: string;
  /**
   * The command a guardrail suggestion would stop, from its *Write the rule*.
   * Shown above the empty body like `askedAbout`, with its own caption.
   * Ignored when `convention` is set.
   */
  aboutCommand?: string;
  /**
   * View-only, for a reader who can see this rule but not change it.
   *
   * The same panel, not a second component: every block except the form
   * controls is already a reading (Usage, Origin, History). `readOnly` removes
   * the affordances: the textarea, the pickers, the verification verb, Archive
   * and Save.
   *
   * It is not a permission. The server decides; `conventions.update` /
   * `archive` refuse the same caller regardless of what this panel drew. This
   * is the courtesy of not offering a control that would 403.
   */
  readOnly?: boolean;
}) {
  const { t } = useTranslation("context");
  const createMutation = useCreateConvention();
  const updateMutation = useUpdateConvention();
  // Quiet: the archive's one toast, with its Undo, is said below.
  const archiveMutation = useArchiveConvention({ quiet: true });
  const announceArchived = useArchiveUndo();

  const isEdit = !!convention;
  /**
   * Which of the four convention-backed kinds this panel is showing.
   *
   * The same derivation the list uses, so the drawer's colour and body label
   * agree with the row that opened it. Creating always starts as a plain rule;
   * the kind is assigned by the capture pipeline, not offered by this form.
   */
  const drawerKind = convention ? conventionKind(convention) : "RULE";

  const [body, setBody] = useState("");
  /** Only so a picked starter lands with the caret in the field - see `RuleStarters`. */
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const [category, setCategory] = useState<ConventionCategory>("CODING");
  const [status, setStatus] = useState<ConventionStatus>("ACTIVE");
  // A rule's reach is a set. The stored row still carries the
  // mirror `spaceId`, so a legacy row with an empty array falls back to it,
  // the same fallback the service and the audit reader apply.
  const [scope, setScope] = useState<MultiScopeValue>({
    scopeLevel: "WORKSPACE",
    spaceIds: [],
  });
  // Only while the drawer is open - see the note on `useSpaceReach`.
  const { data: spaceReach } = useSpaceReach(open);
  // Drives whether the Reach block renders a `Caught (7d)` row at all.
  const reviewCatches = useReviewCatchCount({ conventionId: convention?.id });
  /**
   * The window comes from `?window=`, not from this component's own default.
   * The list's header states which window its columns cover; a drawer that
   * silently read a different one would print "Served (30 days)" beside a table
   * counting 7, and the two would never be reconciled by anyone. Reading the URL
   * also means the same React Query key as the list - a cache hit, not a fetch.
   */
  const [searchParams] = useSearchParams();
  const usageWindow = parseWindow(searchParams.get("window"));
  const { data: usageData } = useAtomUsage(usageWindow, "leastUsed");
  const usage = useMemo(
    () =>
      convention
        ? usageData?.rows.find((row) => row.entityId === convention.id)
        : undefined,
    [usageData, convention],
  );
  /** The rule's reach as STORED, so the delta is measured against the row. */
  const storedScope = useMemo(
    () =>
      convention
        ? {
            scopeLevel: convention.scopeLevel,
            spaceIds: conventionTargets(convention),
          }
        : undefined,
    [convention],
  );
  // Owner is a soft stewardship field. We track it locally only
  // when it diverges from the loaded value, so a no-op save doesn't fire an
  // OWNER_CHANGE audit row. `undefined` = "not touched"; `null` = "set to
  // unowned"; an OwnerPickerValue = "set to this user".
  const [ownerDraft, setOwnerDraft] = useState<
    OwnerPickerValue | null | undefined
  >(undefined);
  /** The end date being edited, `YYYY-MM-DD`; "" = never expires. */
  const [expiresOn, setExpiresOn] = useState("");

  useEffect(() => {
    if (open && convention) {
      setBody(convention.body);
      setCategory(convention.category);
      setStatus(convention.status);
      // One reader of the wire's `spaceIds ?? spaceId` fallback, shared
      // with the list (`conventionTargets`). Two copies is how the panel and
      // the row it opened from start disagreeing about a rule's reach.
      setScope({
        scopeLevel: convention.scopeLevel,
        spaceIds: conventionTargets(convention),
      });
      setOwnerDraft(undefined);
      setExpiresOn(expiresOnOf(convention));
    } else if (open) {
      // Empty, even when `askedAbout` is set. The question is rendered above
      // the field, not into it, see the prop.
      setBody("");
      setCategory("CODING");
      setStatus("ACTIVE");
      setScope({ scopeLevel: "WORKSPACE", spaceIds: [] });
      setOwnerDraft(undefined);
      setExpiresOn("");
    }
  }, [open, convention]);

  const handleSave = () => {
    const trimmed = body.trim();
    if (trimmed.length < RULE_BODY_MIN) return;

    // Always send the array, including empty at WORKSPACE. The
    // wire zeroes it there anyway; sending it explicitly means the drawer never
    // leaves a stale target behind for the server to guess about.
    const scopeData = {
      scopeLevel: scope.scopeLevel,
      spaceIds: scope.scopeLevel === "PROJECT" ? scope.spaceIds : [],
    };

    if (isEdit) {
      // Only emit ownerId when the picker was touched - otherwise the
      // controller's OWNER_CHANGE detector would fire on every save.
      const ownerData =
        ownerDraft === undefined
          ? {}
          : { ownerId: ownerDraft ? ownerDraft.id : null };
      // Sent only when it changed, like the owner, so an untouched
      // date is never rewritten from what the picker happened to show.
      const expiresData =
        expiresOn === expiresOnOf(convention)
          ? {}
          : { expiresAt: expiresOn ? endOfDayIso(expiresOn) : null };
      updateMutation.mutate(
        {
          conventionId: convention.id,
          data: {
            body: trimmed,
            category,
            status,
            ...scopeData,
            ...ownerData,
            ...expiresData,
          },
        },
        { onSuccess: () => onOpenChange(false) },
      );
    } else {
      createMutation.mutate(
        { body: trimmed, category, status, ...scopeData },
        { onSuccess: () => onOpenChange(false) },
      );
    }
  };

  const handleArchive = () => {
    if (!convention) return;
    archiveMutation.mutate(convention.id, {
      onSuccess: () => {
        announceArchived([
          {
            kind: "rule",
            id: convention.id,
            status: convention.status,
            lastReviewedAt: convention.lastReviewedAt,
          },
        ]);
        onOpenChange(false);
      },
    });
  };

  const saving = createMutation.isPending || updateMutation.isPending;
  const isPending = saving || archiveMutation.isPending;
  // Mirrors `convention.validation.ts`'s body ceiling. Checked here so the
  // button states the limit rather than letting the request 400 behind it.
  const isOverLimit = body.length > CONVENTION_BODY_MAX;
  /** Silent until the ceiling is actually in play - see the counter below. */
  const showCount = body.length >= CONVENTION_BODY_MAX * 0.9;
  // Not gated on `saving`: the Save button's `loading` swallows a second
  // click and keeps its colour, where `disabled` would grey it out mid-write.
  const isShort = isUnderMinLength(body, RULE_BODY_MIN);
  const canSave =
    !isShort &&
    !isOverLimit &&
    !archiveMutation.isPending &&
    isMultiScopeComplete(scope);
  // The sentence is the work; the pickers beside it are a click to redo. A
  // save or an archive closes through `onOpenChange` and never asks.
  const guard = useDiscardGuard({
    dirty: !readOnly && body !== (convention?.body ?? ""),
    onOpenChange,
  });

  return (
    <Sheet open={open} onOpenChange={guard.onOpenChange}>
      <SheetContent
        side="right"
        className={KNOWLEDGE_DRAWER_PANEL}
        // Opening is reading: Radix would focus the first field and show a
        // caret as if the rule were being edited. The field takes focus on click.
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        {/* Titled by the kind, as /knowledge names it ("Gotcha", not "Edit
            gotcha"): the verb is the loudest word on a panel most people open
            to read. `DrawerHeader` renders it into `SheetTitle`. The kind comes
            from the list's derivation, so the header matches the row that
            opened it. A create says what it does: there is no item yet. */}
        <DrawerHeader
          kind={drawerKind}
          title={isEdit || readOnly ? KIND_LABELS[drawerKind] : "Write a rule"}
          // Only the create has one; on an edit every line below is already a
          // reading of this rule.
          subtitle={
            isEdit || readOnly
              ? undefined
              : "One sentence your agents should never get wrong. Scope decides which of them read it."
          }
        />

        <DrawerBody>
          <div className="flex flex-col gap-1.5">
            {/* The question this rule is being written to answer, above the
                field and outside it so it is unmistakably the search rather
                than a draft. Plain type: a search is words, not a command. */}
            {!isEdit && !readOnly && askedAbout && (
              // A block, with the search on its own line first at reading size
              // and the instruction as its caption.
              <div className="mb-1.5 rounded-lg border border-border bg-muted px-3 py-2">
                <p className="text-sm font-medium text-text-primary">
                  {askedAbout}
                </p>
                <p className="mt-1 text-xs text-text-tertiary">
                  Your agents searched for this and found nothing. Write what
                  they should have been told.
                </p>
              </div>
            )}
            {!isEdit && !readOnly && !askedAbout && aboutCommand && (
              <div className="mb-1.5 rounded-lg border border-border bg-muted px-3 py-2">
                <p className="font-mono text-sm text-text-primary">
                  {aboutCommand}
                </p>
                <p className="mt-1 text-xs text-text-tertiary">
                  Suggested as a guardrail. Write when your agents should not
                  run it and why, and they learn the reason too.
                </p>
              </div>
            )}
            {/* `sr-only`: the header already names the panel, so a visible label
                would be a second naming. It remains the textarea's accessible
                name. */}
            <Label htmlFor="rule-body" className="sr-only">
              {isEdit ? KIND_LABELS[drawerKind] : t("conventions.body")}
            </Label>
            {/* No `maxLength`: a browser refuses every insertion into an
                over-length field but allows deletes, so a body past the
                attribute could not be fixed, only dismantled. The bound is
                enforced by `canSave` and `convention.validation.ts`, and
                stated rather than silently swallowing keystrokes. */}
            {readOnly ? (
              <DrawerReadBody>{body}</DrawerReadBody>
            ) : (
              <Textarea
                id="rule-body"
                ref={bodyRef}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder={t("conventions.bodyPlaceholder")}
                aria-invalid={isOverLimit || undefined}
                aria-describedby={
                  [isShort && "rule-body-min", showCount && "rule-body-count"]
                    .filter(Boolean)
                    .join(" ") || undefined
                }
                // Four rows holds a 600-900 character rule without an empty
                // create looking like a void. The field grows with `resize-y`.
                rows={4}
                // `leading-relaxed`: the one field holding multi-sentence prose,
                // which wants more leading than the app's global 1.3.
                className="min-h-[6rem] resize-y text-sm leading-relaxed"
              />
            )}
            {!readOnly && (
              <MinLengthHint
                id="rule-body-min"
                value={body}
                min={RULE_BODY_MIN}
              />
            )}
            {/* The counter appears when it starts to matter, from 90% of the
                cap; a permanent `80/8000` is never actionable. */}
            {!readOnly && showCount && (
              <span
                id="rule-body-count"
                className={cn(
                  "text-right text-xs tabular-nums",
                  isOverLimit ? "text-destructive" : "text-text-tertiary",
                )}
              >
                {body.length}/{CONVENTION_BODY_MAX}
                {isOverLimit && (
                  // Grey `676/300` reads as a stat, not a blocker, so say why
                  // Save is dead.
                  <span className="ml-1.5">
                    {body.length - CONVENTION_BODY_MAX} over. Trim to save.
                  </span>
                )}
              </span>
            )}
            {/* The starters show what a rule looks like on an empty create. They
                are gone the moment you type, so they never push the fields
                down or overwrite what you wrote. */}
            {/* Not when a question came with the panel: the reader already has
                what to write about, and a generic example would compete with it
                and could overwrite the answer. */}
            {!readOnly && !isEdit && !askedAbout && body.length === 0 && (
              <RuleStarters
                onPick={(text) => {
                  setBody(text);
                  // The caret belongs in the field the click just filled:
                  // picking a starter is the beginning of editing it, not the
                  // end of choosing one.
                  requestAnimationFrame(() => {
                    const el = bodyRef.current;
                    if (!el) return;
                    el.focus();
                    el.setSelectionRange(text.length, text.length);
                  });
                }}
              />
            )}
            {/* Verification sits against the rule text: "is this still true" is
                about the words directly above it. Only for a live rule, since
                an archived one would read "Current" beside "Status: Archived". */}
            {isEdit && convention.status === "ACTIVE" && (
              <div className="mt-1.5 border-t border-border pt-2.5">
                <VerificationSection
                  lastReviewedAt={convention.lastReviewedAt}
                  createdAt={convention.createdAt}
                  category={convention.category}
                  owner={convention.owner}
                />
              </div>
            )}
          </div>

          {/* Category, Scope, Status and Owner are one act, setting this rule's
              properties, so they sit in one well (`DrawerFields`, which has the
              padding rule) rather than as loose label and control pairs. */}
          <DrawerFields>
            <DrawerFieldRow label={t("conventions.category")}>
              {readOnly ? (
                <DrawerReadValue>
                  {t(`conventions.categories.${category}`)}
                </DrawerReadValue>
              ) : (
                <Select
                  value={category}
                  onValueChange={(v) => setCategory(v as ConventionCategory)}
                >
                  <SelectTrigger className="h-8 w-[220px] text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CATEGORIES.map((c) => (
                      <SelectItem key={c} value={c}>
                        {t(`conventions.categories.${c}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </DrawerFieldRow>

            {/* Scope, its Space picker and the reach sentence are one row of the
                well: the picker exists because of the scope, and the sentence
                captions both. */}
            <div className="flex flex-col gap-2.5">
              <MultiScopePicker
                value={scope}
                onChange={setScope}
                readOnly={readOnly}
              />
              {/* What the scope means, beside the picker that changes it:
                  the repos no Space reaches, and the consequence of a re-scope
                  once the picker has moved. */}
              {/* No `before` in read-only: the consequence line says what
                  this edit would change, and there is no edit. */}
              {/* Without its "applies to" line: the picker names the Spaces
                  itself. */}
              <ReachSentence
                value={scope}
                data={spaceReach}
                before={isEdit && !readOnly ? storedScope : null}
                showApplies={false}
              />
            </div>

            <DrawerFieldRow label={t("conventions.status")}>
              {readOnly ? (
                <DrawerReadValue>
                  {t(`conventions.statuses.${status}`)}
                </DrawerReadValue>
              ) : (
                <Select
                  value={status}
                  onValueChange={(v) => setStatus(v as ConventionStatus)}
                >
                  <SelectTrigger className="h-8 w-[220px] text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {STATUSES.map((s) => (
                      <SelectItem key={s} value={s}>
                        {t(`conventions.statuses.${s}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </DrawerFieldRow>

            {/* A rule can end on a date ("read-only until Thursday").
                The daily expiry sweep archives it after that day, with an
                "Expired" receipt on the Knowledge row. Edit only: a new rule
                gets its date once it exists. */}
            {isEdit && (
              <DrawerFieldRow label="Expires" htmlFor="rule-expires-on">
                {readOnly ? (
                  <DrawerReadValue>{expiresOn || "Never"}</DrawerReadValue>
                ) : (
                  // The house calendar. Clear lives in the popover so the trigger
                  // keeps the 220px track; it sets "" and Save sends null.
                  <DatePicker
                    id="rule-expires-on"
                    value={expiresOn || null}
                    onChange={(day) => setExpiresOn(day ?? "")}
                    placeholder="No expiry"
                    clearLabel="Clear"
                    // The server refuses a day already gone (it would retire
                    // the rule at the next sweep), so the picker does too.
                    fromDate={new Date().toISOString().slice(0, 10)}
                    align="end"
                    className="w-[220px] text-xs"
                  />
                )}
              </DrawerFieldRow>
            )}

            {/* A rule's owner is a team's steward; the local edition has one
                person, so the row is not drawn (`SHOWS_OWNER`). */}
            {isEdit && SHOWS_OWNER && (
              <DrawerFieldRow label="Owner">
                {readOnly ? (
                  // "Unowned", not a blank: no steward is a fact worth reading,
                  // and an empty cell reads as a failed load.
                  <DrawerReadValue>
                    {convention.owner
                      ? displayName(convention.owner)
                      : "Unowned"}
                  </DrawerReadValue>
                ) : (
                  <OwnerPicker
                    value={
                      ownerDraft === undefined ? convention.owner : ownerDraft
                    }
                    onChange={setOwnerDraft}
                  />
                )}
              </DrawerFieldRow>
            )}
          </DrawerFields>

          {/* Usage and Origin are separate sections: "is anyone using this" and
              "where did this come from" are different questions. */}
          {isEdit && (
            <DrawerSection
              title="Usage"
              // The window is a subtitle, said once. Omitted when nothing was
              // measured: a window is the scope of a measurement, and printing
              // `Last 30 days` over a rule with none would claim an empty count.
              subtitle={
                usage ? `Last ${WINDOW_LABELS[usageWindow]}` : undefined
              }
            >
              {/* The evidence sits on the surface that offers the verb: `Archive`
                  is in this drawer's footer. Same query as the list, so a cache
                  read. A `StatRow` rather than 12px `dl` rows, since these are
                  the numbers the retire decision turns on. */}
              {usage ? (
                <StatRow
                  stats={[
                    {
                      label: "Served",
                      value: usage.served.toLocaleString(),
                      detail: "sent to an agent",
                      info: "Every time this rule was sent to an agent in the window.",
                    },
                    {
                      label: "Cited",
                      // The pair, never a bare count: `cited` and `served` have
                      // different denominators.
                      value:
                        usage.citableServed === 0
                          ? "None"
                          : `${usage.cited.toLocaleString()} of ${usage.citableServed.toLocaleString()}`,
                      // The dash gets a reason, so "no serve could be cited" is
                      // not mistaken for a broken query.
                      detail:
                        usage.citableServed === 0
                          ? "none could be cited"
                          : "of the times it could be",
                      info: "Of the times it was sent where it could be cited, how often the agent cited it.",
                    },
                    {
                      label: "Last used",
                      value:
                        usage.citableServed === 0
                          ? "None"
                          : formatLastUsed(usage.lastUsedAt),
                      // "citation", not "serve": `lastUsedAt` is `MAX(occurredAt)`
                      // over cited serves (`atom-usage.service.ts`), so it is the
                      // last time an agent cited this rule.
                      detail:
                        usage.citableServed === 0
                          ? "none could be cited"
                          : "most recent citation",
                    },
                  ]}
                />
              ) : (
                // Never a `0` or a `never` on an unmeasured row: the same
                // rule the list's cells follow, and the same five reasons.
                <p className="text-xs text-text-tertiary">
                  Not measured. Usage is counted overnight, so a rule added
                  since then has no numbers yet.
                </p>
              )}
              {/* No `injectionCount`: `getActiveForMCP` / `getActiveForContext`
                  bump every active row on every fetch, so it counts sync
                  fetches and would over-report. The serve and cite numbers are
                  the three tiles above, from `useAtomUsage`. */}
              {/* REVIEW_CATCH. The `<dl>` is gated, not just the chip: the chip
                  hides at zero, and a "Caught (7d)" heading with nothing beside
                  it would show on every rule. */}
              {reviewCatches > 0 && (
                <DrawerFacts>
                  <DrawerFact label="Caught (7d)">
                    <ReviewCatchChip conventionId={convention.id} />
                  </DrawerFact>
                </DrawerFacts>
              )}
            </DrawerSection>
          )}

          {/* One section named for the question, "where did this come from".
              It always renders: `OriginBlock` picks the branch from the data
              (connector citation, uploaded document receipt, or author). */}
          {isEdit && (
            <DrawerSection title="Origin">
              <OriginBlock
                recommendationId={convention.recommendationId}
                selfId={convention.id}
                autoApproved={convention.autoApproved}
                author={atomAuthor(
                  convention.createdBy,
                  convention.authorIdentity,
                )}
                document={
                  convention.knowledgeSource
                    ? {
                        source: convention.knowledgeSource,
                        quote: convention.context,
                      }
                    : null
                }
              />
              {/* The timeline records how the rule was born, not when it was last
                  touched. No `Last reviewed` row: the verification line above
                  already renders that field. */}
              <p className="text-xs text-text-tertiary">
                Last updated {formatTimeAgo(convention.updatedAt)}
              </p>
            </DrawerSection>
          )}

          {/* Closed by default: an audit log is the deepest tier, and expanded
              it would push `Archive` below rows nobody asked for.
              `animate-collapsible-*`, not the accordion pair: Radix publishes a
              different height variable per primitive, and the accordion
              keyframes would make the panel simply appear (see
              `tailwind.config.ts`). */}
          {isEdit && (
            <Collapsible className="border-t border-border pt-4">
              <CollapsibleTrigger className="group flex w-full items-center gap-1.5 text-sm font-medium text-text-primary">
                <ChevronRight className="size-3.5 text-text-tertiary transition-transform duration-fast ease-apple group-data-[state=open]:rotate-90" />
                History
              </CollapsibleTrigger>
              <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
                <div className="-mx-5 pt-2.5">
                  <AuditActivity
                    entityType="CONVENTION"
                    entityId={convention.id}
                    chrome="bare"
                    emptyTitle="No history yet"
                    emptyDescription="Edits, archives, and approvals on this rule will appear here."
                  />
                </div>
              </CollapsibleContent>
            </Collapsible>
          )}
        </DrawerBody>

        <DrawerFooter>
          {/* `Close`, not `Cancel`: there is no edit to abandon. */}
          {readOnly ? (
            <>
              <span />
              <Button variant="secondary" onClick={() => onOpenChange(false)}>
                Close
              </Button>
            </>
          ) : (
            <>
              {isEdit && convention.status !== "ARCHIVED" ? (
                // Ghost, not red: an archived rule comes back from Undo.
                <Button
                  variant="ghost"
                  onClick={handleArchive}
                  disabled={saving || archiveMutation.isPending}
                >
                  {archiveMutation.isPending && (
                    <Loader2 className="animate-spin" />
                  )}
                  <Archive />
                  {t("conventions.archive")}
                </Button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  onClick={guard.requestClose}
                  disabled={isPending}
                >
                  Cancel
                </Button>
                <WhyDisabled
                  reason={isShort ? minLengthMessage(RULE_BODY_MIN) : undefined}
                >
                  <Button
                    variant="default"
                    onClick={handleSave}
                    disabled={!canSave || saving}
                  >
                    {saving && <Loader2 className="animate-spin" />}
                    {isEdit ? "Save changes" : "Create rule"}
                  </Button>
                </WhyDisabled>
              </div>
            </>
          )}
        </DrawerFooter>
        <DiscardDraftDialog {...guard.confirmProps} />
      </SheetContent>
    </Sheet>
  );
}

/**
 * Three rules to start from, on an empty create.
 *
 * They are examples of the form, not content: a rule is one sentence,
 * imperative, and carries its reason. Picking one fills the field and leaves
 * the caret in it, to be edited into your own.
 *
 * Deliberately generic and obviously not-yours (npm, Prisma, tests): a starter
 * that looked like a real decision could be saved unchanged, and an
 * invented rule in the brain gets served.
 */
const RULE_STARTERS = [
  "Use npm, not pnpm. The lockfile in this repo is npm's.",
  "Never run `prisma migrate reset`; it drops the development database.",
  "Every new endpoint ships with its test in the same PR.",
];

function RuleStarters({ onPick }: { onPick: (text: string) => void }) {
  return (
    <div className="mt-1 flex flex-col gap-1.5">
      <p className="text-xs text-text-tertiary">
        Not sure what a rule looks like? Start from one of these.
      </p>
      {RULE_STARTERS.map((starter) => (
        <button
          key={starter}
          type="button"
          onClick={() => onPick(starter)}
          className="rounded-lg border border-border px-3 py-2 text-left text-xs leading-relaxed text-text-secondary transition-colors duration-fast ease-apple hover:border-neutral-300 hover:bg-neutral-100/40 hover:text-text-primary"
        >
          {starter}
        </button>
      ))}
    </div>
  );
}
