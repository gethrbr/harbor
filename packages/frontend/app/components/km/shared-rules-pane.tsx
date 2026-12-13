/**
 * The pane that opens on a line the Graph draws between two places. It leads
 * with the answer ("harbor and milestone share 33 rules and 48 skills"), says
 * in one line why that matters, and offers one main action. The rules, the
 * near matches and the skills sit folded under it.
 */
import { useMemo, useState } from "react";

import { Check, ChevronRight, Copy, TriangleAlert } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { KnowledgeItemView } from "@/lib/api/knowledge-contract";
import { copyText } from "@/lib/copy-text";

import {
  type Band,
  type BandPair,
  everyProjectWrite,
  type ImportFix,
  importFix,
  importWrite,
  type WideCopy,
  wideCopies,
} from "./copies";
import type { ItemWrite } from "./item-writes";
import { skillName } from "./knowledge-links";
import { agentNames, baseName, ruleWords } from "./model";
import { homePath } from "./paths";

/** What a done write's toast says. */
export interface CopiesDone {
  title: string;
  description: string;
}

const plural = (n: number, one: string, many = `${one}s`): string =>
  `${n} ${n === 1 ? one : many}`;

const isCopy = (p: BandPair): boolean =>
  p.kind === "same-words" || p.kind === "similar";
const isSkill = (row: KnowledgeItemView): boolean =>
  row.source.kind === "skill";

/** What the pane lists, each thing once. */
export interface BandContents {
  /** Pairs an open finding says disagree or are read twice. */
  clashing: BandPair[];
  /** Rules written word for word in both: one pair per rule. */
  same: BandPair[];
  /** Rules close in words but not the same. */
  near: BandPair[];
  /** Skill names in both, sorted, each once. */
  skills: string[];
}

/** The band's pairs sorted into what the pane shows, with repeats dropped. */
export function bandContents(band: Band): BandContents {
  const textKey = (row: KnowledgeItemView): string =>
    row.text.trim().toLowerCase();
  const seenText = new Set<string>();
  const same: BandPair[] = [];
  for (const p of band.pairs) {
    if (p.kind !== "same-words" || isSkill(p.a)) continue;
    const key = textKey(p.a);
    if (seenText.has(key)) continue;
    seenText.add(key);
    same.push(p);
  }
  const skills = new Set<string>();
  for (const p of band.pairs) {
    if (!isCopy(p) || !isSkill(p.a)) continue;
    skills.add(skillName(p.a) ?? p.a.text.slice(0, 40));
  }
  return {
    clashing: band.pairs.filter(
      (p) => p.kind === "conflict" || p.kind === "double",
    ),
    same,
    // Two rules both places already hold word for word are not a difference:
    // "close" pairs them only across, A here with B there.
    near: band.pairs.filter(
      (p) =>
        p.kind === "similar" &&
        !isSkill(p.a) &&
        !(seenText.has(textKey(p.a)) && seenText.has(textKey(p.b))),
    ),
    skills: [...skills].sort((a, b) => a.localeCompare(b)),
  };
}

/** "harbor and milestone share 33 rules and 48 skills." */
export function bandAnswer(
  from: string,
  to: string,
  contents: BandContents,
): string {
  const parts: string[] = [];
  if (contents.same.length > 0)
    parts.push(plural(contents.same.length, "rule"));
  if (contents.skills.length > 0)
    parts.push(plural(contents.skills.length, "skill"));
  if (parts.length > 0)
    return `${from} and ${to} share ${parts.join(" and ")}.`;
  if (contents.clashing.length > 0)
    return `${from} and ${to} disagree on ${plural(contents.clashing.length, "rule")}.`;
  return `${from} and ${to} have ${plural(contents.near.length, "rule")} that are close.`;
}

export function SharedRulesPane({
  band,
  items,
  nameOf,
  onClose,
  onOpenRule,
  onWrite,
  busy,
  canWrite,
}: {
  band: Band;
  items: readonly KnowledgeItemView[];
  nameOf: (id: string) => string;
  onClose: () => void;
  onOpenRule: (id: string) => void;
  onWrite: (write: ItemWrite, done: CopiesDone) => void;
  busy: boolean;
  canWrite: (write: ItemWrite) => boolean;
}): React.ReactElement {
  const from = nameOf(band.from);
  const to = nameOf(band.to);
  const fix = useMemo(() => importFix(band, items), [band, items]);
  const wide = useMemo(
    () => wideCopies(band.pairs.flatMap((p) => [p.a, p.b])),
    [band],
  );
  const contents = useMemo(() => bandContents(band), [band]);
  const { clashing, same, near, skills } = contents;
  const copies = same.length + skills.length > 0;

  return (
    <aside
      aria-label={`${from} and ${to}`}
      className="flex min-h-0 flex-col border-l border-border"
    >
      <ScrollArea className="min-h-0 flex-1 [&_[data-radix-scroll-area-viewport]>div]:!block">
        <div className="flex flex-col gap-4 p-5">
          <div className="flex items-center gap-2 text-xs text-text-tertiary">
            <Badge variant="outline" className="font-normal">
              {from} and {to}
            </Badge>
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto h-6 px-2 text-xs text-text-secondary"
              onClick={onClose}
            >
              Close
            </Button>
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-[17px] font-semibold leading-snug tracking-tight text-text-primary">
              {bandAnswer(from, to, contents)}
            </p>
            {copies && (
              <p className="text-sm text-text-secondary">
                Change one and the other drifts.
              </p>
            )}
          </div>

          <MainAction
            fix={fix}
            wide={wide[0] ?? null}
            from={from}
            to={to}
            nameOf={nameOf}
            busy={busy}
            canWrite={canWrite}
            onWrite={onWrite}
            onClose={onClose}
          />

          <div className="flex flex-col border-t border-border">
            {clashing.length > 0 && (
              <Fold
                open
                title={
                  <span className="flex items-center gap-1.5 text-status-warning">
                    <TriangleAlert className="size-3.5" aria-hidden />
                    {plural(clashing.length, "rule")} in question
                  </span>
                }
              >
                <PairRows
                  pairs={clashing}
                  from={from}
                  to={to}
                  onOpenRule={onOpenRule}
                />
              </Fold>
            )}
            {same.length > 0 && (
              <Fold title={`Show the ${plural(same.length, "rule")}`}>
                <ul className="flex flex-col">
                  {same.map((p) => (
                    <li key={p.a.id}>
                      <button
                        type="button"
                        onClick={() => onOpenRule(p.a.id)}
                        className="w-full truncate py-1 text-left text-xs text-text-secondary hover:text-text-primary"
                      >
                        {ruleWords(p.a)}
                      </button>
                    </li>
                  ))}
                </ul>
              </Fold>
            )}
            {near.length > 0 && (
              <Fold
                title={`${plural(near.length, "rule")} that ${near.length === 1 ? "is" : "are"} close but not the same`}
              >
                <PairRows
                  pairs={near}
                  from={from}
                  to={to}
                  onOpenRule={onOpenRule}
                />
              </Fold>
            )}
            {skills.length > 0 && (
              <Fold title={`Show the ${plural(skills.length, "skill")}`}>
                <p className="py-1 text-xs leading-5 text-text-secondary">
                  {skills.join(", ")}
                </p>
              </Fold>
            )}
          </div>
        </div>
      </ScrollArea>
    </aside>
  );
}

/** A folded group: its title is the button that opens it. */
function Fold({
  title,
  open,
  children,
}: {
  title: React.ReactNode;
  open?: boolean;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <Collapsible defaultOpen={open} asChild>
      <section className="group/fold border-b border-border py-1">
        <CollapsibleTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="-mx-2 w-[calc(100%+16px)] justify-start px-2 text-sm font-medium text-text-primary"
          >
            <ChevronRight
              aria-hidden
              className="text-text-tertiary transition-transform group-data-[state=open]/fold:rotate-90"
            />
            {title}
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="pb-2 pl-6">
          {children}
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}

/** Two rules side by side, each labelled with its place. */
function PairRows({
  pairs,
  from,
  to,
  onOpenRule,
}: {
  pairs: readonly BandPair[];
  from: string;
  to: string;
  onOpenRule: (id: string) => void;
}): React.ReactElement {
  return (
    <ul className="flex flex-col">
      {pairs.map((p) => (
        <li
          key={`${p.a.id}|${p.b.id}`}
          className="flex flex-col gap-0.5 border-b border-border/60 py-1.5 last:border-b-0"
        >
          {[
            { row: p.a, where: from },
            { row: p.b, where: to },
          ].map(({ row, where }) => (
            <button
              key={row.id}
              type="button"
              onClick={() => onOpenRule(row.id)}
              className="flex w-full min-w-0 gap-2 text-left text-xs text-text-secondary hover:text-text-primary"
            >
              <span className="w-20 flex-none truncate text-xs leading-5 text-text-tertiary">
                {where}
              </span>
              <span className="truncate">{ruleWords(row)}</span>
            </button>
          ))}
        </li>
      ))}
    </ul>
  );
}

/**
 * The one thing to do. A safe import comes first. When an agent would lose the
 * rules through an import, Keep both leads and the import line waits, to copy,
 * under Advanced.
 * With no import, a rule written in many projects can go to every project.
 */
function MainAction({
  fix,
  wide,
  from,
  to,
  nameOf,
  busy,
  canWrite,
  onWrite,
  onClose,
}: {
  fix: ImportFix | null;
  wide: WideCopy | null;
  from: string;
  to: string;
  nameOf: (id: string) => string;
  busy: boolean;
  canWrite: (write: ItemWrite) => boolean;
  onWrite: (write: ItemWrite, done: CopiesDone) => void;
  onClose: () => void;
}): React.ReactElement {
  const keepBoth = (main: boolean): React.ReactElement => (
    <Button
      variant={main ? "default" : "ghost"}
      size="sm"
      className="self-start"
      onClick={onClose}
    >
      Keep both
    </Button>
  );

  if (fix) {
    const importer = nameOf(fix.importerPlace);
    const keeper = nameOf(fix.keeperPlace);
    const file = baseName(fix.importer);
    const shared = plural(fix.shared.length, "shared line");
    const write = importWrite(fix);
    const button = (
      <Button
        size="sm"
        className="self-start"
        disabled={busy || !canWrite(write)}
        onClick={() =>
          onWrite(write, {
            title: `${importer} reads ${keeper}'s ${file} now`,
            description: `Removed ${shared} from ${homePath(fix.importer)} and added ${fix.line}.`,
          })
        }
      >
        Make {importer} read {keeper}&rsquo;s file
      </Button>
    );
    if (fix.losers.length === 0) {
      return (
        <div className="flex flex-col gap-2">
          {button}
          <p className="text-xs leading-5 text-text-tertiary">
            {importer}&rsquo;s {file} drops its {shared} and reads {keeper}
            &rsquo;s.
          </p>
          <CopyLine line={fix.line} />
        </div>
      );
    }
    // An import is not safe here: keep both, and leave the line to copy.
    return (
      <div className="flex flex-col gap-2">
        <p className="flex gap-1.5 text-xs leading-5 text-status-warning">
          <TriangleAlert className="mt-0.5 size-3.5 flex-none" aria-hidden />
          <span>
            {agentNames(fix.losers)}{" "}
            {fix.losers.length === 1 ? "misses" : "miss"} imports, so an import
            would lose these rules there.
          </span>
        </p>
        {keepBoth(true)}
        <Collapsible>
          <CollapsibleTrigger asChild>
            <Button
              variant="link"
              size="sm"
              className="h-auto self-start p-0 text-xs text-text-tertiary"
            >
              Advanced
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2">
            <CopyLine line={fix.line} label="Add the import yourself:" />
          </CollapsibleContent>
        </Collapsible>
      </div>
    );
  }

  if (wide) {
    const write = everyProjectWrite(wide);
    return (
      <div className="flex flex-col gap-2">
        <Button
          size="sm"
          className="self-start"
          disabled={busy || !canWrite(write)}
          onClick={() =>
            onWrite(write, {
              title: "Every project gets it now",
              description: `Harbor keeps one copy of "${wide.text}" for all projects, in place of ${wide.projects.length}.`,
            })
          }
        >
          Give to every project
        </Button>
        <p className="line-clamp-2 text-xs leading-5 text-text-tertiary">
          Harbor keeps one copy of &ldquo;{wide.text}&rdquo; for every project,
          in place of the {wide.projects.length} in {from}, {to} and others.
        </p>
        {keepBoth(false)}
      </div>
    );
  }

  return keepBoth(true);
}

function CopyLine({
  line,
  label = "Or add it yourself:",
}: {
  line: string;
  label?: string;
}): React.ReactElement {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-text-tertiary">
      <span className="flex-none">{label}</span>
      <code className="min-w-0 truncate rounded bg-muted px-1.5 py-0.5 text-text-secondary">
        {line}
      </code>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Copy the line"
        className="size-6 flex-none"
        onClick={() => {
          void copyText(line).then(
            () => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            },
            () => toast.error("Could not copy the line"),
          );
        }}
      >
        {copied ? (
          <Check className="size-3.5" />
        ) : (
          <Copy className="size-3.5" />
        )}
      </Button>
    </div>
  );
}
