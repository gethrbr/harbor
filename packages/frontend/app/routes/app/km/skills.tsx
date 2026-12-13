/**
 * Knowledge's Skills tab (`/knowledge?type=skills`), the one place for
 * skills; the old `/skills` opens it (`moved.tsx`). Every skill your agents
 * can use, grouped by where it
 * applies (everywhere, one project, a plugin, built into the agent), with how
 * often each was used in 30 days, what it costs before every message, and a
 * switch, so a person can manage skills and see which are global (decided
 * 2026-12-06).
 *
 * Writes, all on paths the other screens use: one skill's switch is an item
 * write (`useWriteItems`, `POST /skills/setting`), and "Turn off the unused
 * ones" is the skills card's own decision (`useApplyDecision`). A row opens
 * the skill in a pane beside the list (`SkillPane`), where its SKILL.md is edited and the skill is
 * moved or removed; "New skill" opens its form in that same pane (`NewSkillPane`). Knowledge and
 * skills are managed in the app (decided 2026-12-07). Every write goes through
 * the Harbor app and lands in History with an Undo.
 */
import { useMemo, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Blocks, ListFilter } from "lucide-react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";

import { AgentLogo } from "@/components/km/agent-logo";
import { AgentReachShort } from "@/components/km/agent-logos";
import {
  CancelledError,
  DecisionError,
  kmKeys,
  useApplyDecision,
  useFindings,
  useSkills,
  useSummary,
} from "@/components/km/api";
import {
  harborBridge,
  OPEN_IN_APP,
  OPEN_IN_APP_HINT,
} from "@/components/km/bridge";
import { CleanupList } from "@/components/km/cleanup-list";
import { EmptyState } from "@/components/km/empty-state";
import { ghostFilterClass, QUIET_BUTTON } from "@/components/km/filter-bar";
import { EXPIRED, useWriteItems } from "@/components/km/item-writes";
import { ListError } from "@/components/km/list-error";
import {
  type ListSortControl,
  SortHead,
  sortRows,
  useListSort,
} from "@/components/km/list-sort";
import { LockedHint } from "@/components/km/locked-hint";
import { AGENTS, wordsFor } from "@/components/km/model";
import {
  LIST_GRID,
  LIST_ROW,
  LIST_ROW_OPEN,
  LIST_ROW_TITLE,
  ListGroupHead,
  ListHead,
  PAGE_GUTTER,
  PageNote,
  PageScroll,
  PageToolbar,
} from "@/components/km/page-frame";
import { usePageListKeys } from "@/components/km/page-list-keys";
import { KM_FOCUS, Loading, PageBar } from "@/components/km/parts";
import { KM_NAMES } from "@/components/km/paths";
import {
  PROJECT_PARAM,
  usePickedProject,
} from "@/components/km/picked-project";
import {
  DECISION_TOAST_SPOT,
  statusOf,
  undoLastDecision,
  useDecisions,
} from "@/components/km/session-store";
import { SidePaneLayout, SidePaneSlot } from "@/components/km/side-pane";
import { NEW_SKILL_PATH, NewSkillPane } from "@/components/km/skill-new-sheet";
import { SkillPane, undoAll, useSkillPane } from "@/components/km/skill-sheet";
import {
  countSkills,
  copiesWord,
  countUniqueSkills,
  everyMessageTokens,
  filterSkills,
  skillFilterFrom,
  groupSkills,
  lockReason,
  pluginRows,
  type PluginRow,
  pluginName,
  skillIsOn,
  skillCopies,
  skillCounts,
  skillPlaces,
  skillTitle,
  unusedCard,
  usesWord,
  type SkillFilter,
} from "@/components/km/skills";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { toastApiError, toastError } from "@/lib/api/error-toast";
import {
  AGENT_IDS,
  type AgentId,
  type SkillView,
} from "@/lib/api/knowledge-contract";
import { thisComputer } from "@/lib/platform-words";
import { cn } from "@/lib/utils";

const ALL = "all";

/**
 * The list's columns: Skill, From, Agents, Used, then the switch. With a
 * skill open the list is about 470px at a 1280px window, and its names were
 * cut ("Competitive tear..."). The pane says where the skill is from and
 * what it does, so the list drops From and the description.
 */
const SKILL_COLS =
  "grid-cols-[minmax(0,1fr)_148px_150px_96px_36px] group-data-[pane]/skills:grid-cols-[minmax(0,1fr)_120px_72px_36px]";
const HIDE_WITH_PANE = "group-data-[pane]/skills:hidden";

/** The columns a skill list sorts by, within each group. */
const SKILL_SORTS = ["skill", "from", "agents", "used"] as const;
type SkillSort = (typeof SKILL_SORTS)[number];

function SkillColumns({
  sort,
  onSort,
}: ListSortControl<SkillSort>): React.ReactElement {
  return (
    <ListHead cols={SKILL_COLS} sortable>
      <SortHead label="Skill" col="skill" sort={sort} onSort={onSort} />
      <SortHead
        label="From"
        col="from"
        sort={sort}
        onSort={onSort}
        className={HIDE_WITH_PANE}
      />
      <SortHead
        label="Agents"
        col="agents"
        sort={sort}
        onSort={onSort}
        first="desc"
      />
      <SortHead
        label="Used"
        col="used"
        sort={sort}
        onSort={onSort}
        first="desc"
        align="end"
      />
      <span />
    </ListHead>
  );
}

/** "113 skills." or, with one agent shown, "40 skills for Codex." */
function countLine(all: number, agent: AgentId | null): string {
  const skills =
    all === 1 ? "1 skill" : `${all.toLocaleString("en-US")} skills`;
  return agent ? `${skills} for ${AGENTS[agent].name}.` : `${skills}.`;
}

/** Knowledge's Skills tab: the switches live on its rows, a plugin is one row. */
export function SkillsTab(): React.ReactElement {
  const skills = useSkills();
  const findings = useFindings();
  const summary = useSummary();
  const repos = useMemo(() => summary.data?.repos ?? [], [summary.data]);
  const repoNames = useMemo(
    () => new Map(repos.map((r) => [r.id, r.name])),
    [repos],
  );

  if (skills.isError) {
    return (
      <>
        <PageBar title={KM_NAMES.knowledge} />
        <div className="pt-4">
          <ListError
            what="your agents' skills"
            onRetry={() => void skills.refetch()}
            retrying={skills.isFetching}
          />
        </div>
      </>
    );
  }
  if (!skills.data) {
    return (
      <>
        <PageBar title={KM_NAMES.knowledge} />
        <Loading what="your agents' skills" cols={SKILL_COLS} />
      </>
    );
  }
  return (
    <SkillsScreen
      skills={skills.data}
      findings={findings.data ?? []}
      repos={repos}
      repoNames={repoNames}
    />
  );
}

function SkillsScreen({
  skills,
  findings,
  repos,
  repoNames,
}: {
  skills: SkillView[];
  findings: NonNullable<ReturnType<typeof useFindings>["data"]>;
  repos: readonly { id: string; name: string }[];
  repoNames: ReadonlyMap<string, string>;
}): React.ReactElement {
  const client = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  // A link may open the list already narrowed; the menus take over after.
  const [menus, setMenus] = useState<SkillFilter>(() =>
    skillFilterFrom(searchParams),
  );
  // The project is the sidebar picker's (`?project=`), then an old link's
  // `?repo=`: one scope for the whole app, as on Tools.
  const filter: SkillFilter = {
    ...menus,
    repoId: searchParams.get(PROJECT_PARAM) || searchParams.get("repo") || null,
  };
  /** Sets the menus; a new project moves the sidebar's picker too. */
  const setFilter = (
    next: SkillFilter | ((f: SkillFilter) => SkillFilter),
  ): void => {
    const value = typeof next === "function" ? next(filter) : next;
    setMenus(value);
    if (value.repoId === filter.repoId) return;
    usePickedProject.getState().pick(value.repoId);
    const params = new URLSearchParams(searchParams);
    params.delete("repo");
    if (value.repoId) params.set(PROJECT_PARAM, value.repoId);
    else params.delete(PROJECT_PARAM);
    setSearchParams(params, { replace: true });
  };
  // A link may open one skill (`?skill=<its SKILL.md>`): the Threads panel's do.
  const linked = searchParams.get("skill");
  const pane = useSkillPane(
    linked && linked !== NEW_SKILL_PATH ? linked : null,
  );
  // J, K and the arrows walk the skills, as on Learnings and Threads.
  usePageListKeys({ opens: true });
  const places = useMemo(() => skillPlaces(repos), [repos]);
  /** Claude Code skill names already Everywhere (null) or in one project. */
  const takenIn = (repoId: string | null): string[] =>
    skills
      .filter(
        (s) =>
          s.agent === "claude" &&
          (repoId === null
            ? s.source === "user"
            : s.source === "project" && s.repoId === repoId),
      )
      .map((s) => s.path.split("/").at(-2) ?? s.name);
  // A switch shows where it is going while the Harbor app writes it.
  const [going, setGoing] = useState<ReadonlyMap<string, boolean>>(new Map());
  const done = useDecisions((s) => s.done);
  const markDone = useDecisions((s) => s.markDone);
  const apply = useApplyDecision();
  const write = useWriteItems();

  const agents = useMemo(
    () => [...new Set(skills.map((s) => s.agent))].sort(),
    [skills],
  );
  const projects = useMemo(
    () =>
      [...new Set(skills.flatMap((s) => (s.repoId ? [s.repoId] : [])))].sort(
        (a, b) => (repoNames.get(a) ?? a).localeCompare(repoNames.get(b) ?? b),
      ),
    [skills, repoNames],
  );
  const shown = filterSkills(skills, filter);
  const listSort = useListSort(SKILL_SORTS);
  const counts = skillCounts(shown);
  // Copies across every place, whatever the filter shows.
  const copies = useMemo(() => skillCopies(skills), [skills]);
  // The Agents column: every agent found, in the usual order, and which of
  // them has a skill of each name.
  const agentOrder = useMemo(
    () => AGENT_IDS.filter((id) => agents.includes(id)),
    [agents],
  );
  const holders = useMemo(() => {
    const map = new Map<string, AgentId[]>();
    for (const skill of skills) {
      const list = map.get(skill.name) ?? [];
      if (!list.includes(skill.agent)) list.push(skill.agent);
      map.set(skill.name, list);
    }
    return map;
  }, [skills]);
  // Each group in the list's order: by a column when one is pressed.
  const groups = groupSkills(shown, repoNames).map((group) => ({
    ...group,
    skills: sortRows(group.skills, listSort.sort, {
      skill: (s) => skillTitle(s.name),
      from: (s) =>
        pluginName(s.plugin) ??
        copiesWord(copies.get(s.name)) ??
        AGENTS[s.agent].name,
      agents: (s) => (holders.get(s.name) ?? [s.agent]).length,
      used: (s) => s.uses30,
    }),
  }));
  const words = everyMessageTokens(shown, filter.repoId);
  const card = unusedCard(findings, (f) => statusOf(f, done) === "open");
  const opened = skills.find((s) => s.path === pane.openPath) ?? null;
  const needsApp = !harborBridge();

  const refresh = (): void => {
    void client.invalidateQueries({ queryKey: kmKeys.all });
  };

  const turnOffUnused = (): void => {
    if (!card || apply.isPending) return;
    if (needsApp) {
      toastError(OPEN_IN_APP, OPEN_IN_APP_HINT);
      return;
    }
    const n = card.option.changes.length;
    apply.mutate(
      { finding: card.finding, option: card.option },
      {
        onSuccess: (outcome) => {
          markDone({
            findingId: card.finding.id,
            historyId: outcome.historyId,
            label: card.option.label,
            wroteFiles: outcome.wroteFiles,
          });
          toast.success(`Turned off ${n === 1 ? "1 skill" : `${n} skills`}`, {
            ...DECISION_TOAST_SPOT,
            description:
              "Claude Code no longer lists them. Undo turns them back on.",
            action: {
              label: "Undo",
              onClick: () => void undoLastDecision().finally(refresh),
            },
          });
        },
        onError: (error) => {
          // Cancel in the diff dialog is the person's choice: no error toast.
          if (error instanceof CancelledError) return;
          if (error instanceof DecisionError) {
            toastError("Nothing was turned off", error.message);
            return;
          }
          toastApiError("Nothing was turned off", error, "km skills unused");
        },
      },
    );
  };

  const setOn = (skill: SkillView, on: boolean): void => {
    setGoing((m) => new Map(m).set(skill.path, on));
    const name = skillTitle(skill.name);
    write.mutate(
      { type: "skill", path: skill.path, on },
      {
        onSuccess: ({ historyIds, wroteFiles }) => {
          toast.success(`${name} is ${on ? "on" : "off"}`, {
            ...DECISION_TOAST_SPOT,
            description: on
              ? `${AGENTS[skill.agent].name} lists it again.`
              : `${AGENTS[skill.agent].name} no longer lists it.`,
            action:
              historyIds.length > 0
                ? {
                    label: "Undo",
                    onClick: () =>
                      void undoAll(historyIds, wroteFiles).finally(refresh),
                  }
                : undefined,
          });
        },
        onError: (error) => {
          // Cancel in the diff dialog is the person's choice: no error toast.
          if (error instanceof CancelledError) return;
          const title =
            error instanceof DecisionError && error.message === EXPIRED
              ? "Not kept in History"
              : `${name} was not changed`;
          if (error instanceof DecisionError) {
            toastError(title, error.message);
            return;
          }
          toastApiError(title, error, "km skill switch");
        },
        onSettled: () => {
          setGoing((m) => {
            const next = new Map(m);
            next.delete(skill.path);
            return next;
          });
        },
      },
    );
  };

  const projectLabel = filter.repoId
    ? (repoNames.get(filter.repoId) ?? filter.repoId)
    : "Project";
  const agentLabel = filter.agent ? AGENTS[filter.agent].name : "Agent";

  // Where "New rule" sits on the other Knowledge tabs: the filter bar's right.
  const newButton = (
    // The page's one primary action, in the bar's right corner, where every
    // page's "New" sits (Blocked commands, Rules).
    <Button
      variant="default"
      size="sm"
      className="h-7 flex-none px-2.5 text-xs"
      onClick={() => pane.open(NEW_SKILL_PATH)}
      title={needsApp ? OPEN_IN_APP_HINT : undefined}
    >
      New skill
    </Button>
  );

  // The same bar and chips as the rest of Knowledge (`filter-bar.tsx`).
  // "Turn off the unused ones": the page's one bulk step, in the filter bar.
  const unusedAction = card ? (
    <LockedHint locked={needsApp}>
      <Button
        variant="outline"
        size="sm"
        className={QUIET_BUTTON}
        onClick={turnOffUnused}
        disabled={needsApp}
        aria-busy={apply.isPending || undefined}
        title={
          needsApp
            ? undefined
            : `${card.option.detail} Only your own Claude Code skills can be turned off, not plugin or built-in ones.`
        }
      >
        Turn off the unused ones
      </Button>
    </LockedHint>
  ) : undefined;

  const filterBar = (
    <PageToolbar>
      <nav
        aria-label="Filters"
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        <Button
          variant="ghost"
          size="sm"
          aria-pressed={!filter.agent && !filter.repoId && !filter.unusedOnly}
          className={cn(
            ghostFilterClass(
              !filter.agent && !filter.repoId && !filter.unusedOnly,
            ),
            KM_FOCUS,
          )}
          onClick={() =>
            setFilter({ agent: null, repoId: null, unusedOnly: false })
          }
        >
          All{" "}
          <span className="font-normal tabular-nums text-text-tertiary">
            {countSkills(skills)}
          </span>
        </Button>
        <Button
          variant="ghost"
          size="sm"
          aria-pressed={filter.unusedOnly}
          className={cn(ghostFilterClass(filter.unusedOnly), KM_FOCUS)}
          onClick={() =>
            setFilter((f) => ({ ...f, unusedOnly: !f.unusedOnly }))
          }
        >
          Unused only
        </Button>
        <Separator orientation="vertical" className="mx-1.5 h-4 flex-none" />
        {agents.length > 1 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                aria-label="Agent"
                aria-pressed={filter.agent !== null}
                className={cn(
                  ghostFilterClass(filter.agent !== null),
                  KM_FOCUS,
                )}
              >
                {filter.agent && <AgentLogo id={filter.agent} size={14} />}
                {agentLabel}
                <ChevronDown aria-hidden className="!size-3 opacity-70" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuRadioGroup
                value={filter.agent ?? ALL}
                onValueChange={(value) =>
                  setFilter((f) => ({
                    ...f,
                    agent:
                      value === ALL
                        ? null
                        : (agents.find((a) => a === value) ?? null),
                  }))
                }
              >
                <DropdownMenuRadioItem value={ALL}>
                  Any agent
                </DropdownMenuRadioItem>
                <DropdownMenuSeparator />
                {agents.map((id) => (
                  <DropdownMenuRadioItem key={id} value={id}>
                    <AgentLogo id={id} size={14} />
                    {AGENTS[id].name}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {projects.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                aria-label="Project"
                aria-pressed={filter.repoId !== null}
                className={cn(
                  ghostFilterClass(filter.repoId !== null),
                  KM_FOCUS,
                )}
              >
                {projectLabel}
                <ChevronDown aria-hidden className="!size-3 opacity-70" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuRadioGroup
                value={filter.repoId ?? ALL}
                onValueChange={(value) =>
                  setFilter((f) => ({
                    ...f,
                    repoId: value === ALL ? null : value,
                  }))
                }
              >
                <DropdownMenuRadioItem value={ALL}>
                  Any project
                </DropdownMenuRadioItem>
                <DropdownMenuSeparator />
                {projects.map((id) => (
                  <DropdownMenuRadioItem key={id} value={id}>
                    {repoNames.get(id) ?? id}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </nav>
      {unusedAction}
      {newButton}
    </PageToolbar>
  );

  // New skill opens in the pane column, in place of an open skill.
  const closePane = (): void => pane.open(null);
  // The pane hook closes it on Esc, so the slot leaves Esc alone.
  const adding = pane.openPath === NEW_SKILL_PATH;
  const newPane = adding ? (
    <SidePaneSlot onClose={closePane} escape={false}>
      <NewSkillPane
        places={places}
        startIn={filter.repoId}
        takenIn={takenIn}
        onClose={closePane}
        onDirty={pane.onDirty}
      />
    </SidePaneSlot>
  ) : null;

  if (skills.length === 0) {
    return (
      <>
        <PageBar title={KM_NAMES.knowledge} />
        <SidePaneLayout>
          <EmptyState
            className="flex-1"
            icon={Blocks}
            title="No skills yet"
            description={`Harbor lists the skills your agents can use once it has looked at ${thisComputer()}. Open the Harbor app so it can look, or add one with New skill.`}
            // No toolbar on an empty page, so the page's one action sits here.
            action={newButton}
          />
          {newPane}
        </SidePaneLayout>
        {pane.guard}
      </>
    );
  }

  return (
    <TooltipProvider delayDuration={300}>
      <PageBar title={KM_NAMES.knowledge} />
      {/* The list, and the open skill beside it, as a rule opens on Rules.
          The filters and the note are inside, so the pane stands full height
          under the page bar (`side-pane.tsx`). */}
      <SidePaneLayout>
        {filterBar}
        <PageNote>
          {/* Each number says what it counts (`skillCounts`). One agent shown:
            its own list. Every agent: each skill once. */}
          <span data-testid="skills-summary">
            {countLine(counts.all, filter.agent)}
          </span>{" "}
          <span
            data-testid="skills-detail"
            title={
              counts.nameOnly > 0
                ? `${counts.nameOnly} are listed by name only.${!filter.agent && counts.rows > counts.all ? " A skill two agents read counts once." : ""}`
                : undefined
            }
          >
            {counts.unused} not used in 30 days. Together they add about{" "}
            {wordsFor(words)} words to every message.
          </span>
        </PageNote>
        <PageScroll
          className="group/skills"
          data-pane={opened || adding ? "" : undefined}
        >
          <>
            {groups.length > 0 && <SkillColumns {...listSort} />}
            {/* The first group of the list: what to turn off, decided here. */}
            <CleanupList findings={findings} inPlace />

            {groups.length === 0 ? (
              <EmptyState
                icon={ListFilter}
                title="No skill fits these filters"
                description="Turn a filter off to see more skills."
              />
            ) : (
              groups.map((group) => {
                const row = (skill: SkillView): React.ReactElement => (
                  <SkillRow
                    key={`${skill.agent}:${skill.path}`}
                    skill={skill}
                    on={going.get(skill.path) ?? skillIsOn(skill)}
                    busy={going.has(skill.path)}
                    open={skill.path === pane.openPath}
                    onOpen={() => pane.open(skill.path)}
                    onSwitch={(on) => setOn(skill, on)}
                    copies={copiesWord(copies.get(skill.name))}
                    agents={agentOrder}
                    holders={holders.get(skill.name) ?? [skill.agent]}
                  />
                );
                if (group.key === "plugins") {
                  const plugins = pluginRows(group.skills);
                  return (
                    <section key={group.key} aria-label="Plugins">
                      <ListGroupHead label="Plugins" count={plugins.length} />
                      <ul>
                        {plugins.map((plugin) => (
                          <PluginItem
                            key={plugin.key}
                            plugin={plugin}
                            renderSkill={row}
                          />
                        ))}
                      </ul>
                    </section>
                  );
                }
                // Built-in skills ship with the agent: listed, quietly, and never counted.
                const quiet = group.key === "built-in";
                return (
                  <section
                    key={group.key}
                    aria-label={quiet ? "Built into the agent" : group.label}
                  >
                    <ListGroupHead
                      label={
                        quiet
                          ? group.skills.every((s) => s.agent === "claude")
                            ? "Built into Claude Code"
                            : "Built into the agent"
                          : group.label
                      }
                      count={
                        quiet
                          ? countUniqueSkills(group.skills)
                          : countSkills(group.skills)
                      }
                    />
                    <ul className={cn(quiet && "opacity-80")}>
                      {group.skills.map(row)}
                    </ul>
                  </section>
                );
              })
            )}
          </>
        </PageScroll>
        {opened && (
          <SidePaneSlot onClose={closePane} escape={false}>
            <SkillPane
              skill={opened}
              places={places}
              repoNames={repoNames}
              onClose={closePane}
              onDirty={pane.onDirty}
              on={going.get(opened.path) ?? skillIsOn(opened)}
              onSwitch={(on) => setOn(opened, on)}
            />
          </SidePaneSlot>
        )}
        {newPane}
      </SidePaneLayout>
      {pane.guard}
    </TooltipProvider>
  );
}

/** One plugin: what it brings and costs, opening to its skills. */
function PluginItem({
  plugin,
  renderSkill,
}: {
  plugin: PluginRow;
  renderSkill: (skill: SkillView) => React.ReactElement;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <li data-testid="plugin-row" data-plugin={plugin.key}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          KM_FOCUS,
          LIST_ROW,
          PAGE_GUTTER,
          "flex w-full items-center gap-3 text-left",
        )}
      >
        <ChevronRight
          aria-hidden
          className={cn(
            "size-3.5 flex-none text-text-tertiary transition-transform duration-fast",
            open && "rotate-90",
          )}
        />
        <span className="flex-none text-xs font-medium text-text-primary">
          {plugin.name}
        </span>
        {plugin.from && (
          <span className="min-w-0 flex-1 truncate text-text-tertiary">
            from {plugin.from}
          </span>
        )}
        <span className="flex-none tabular-nums text-text-tertiary">
          {plugin.skills === 1 ? "1 skill" : `${plugin.skills} skills`}
          {" · "}
          {usesWord(plugin.uses30)}
          {" · "}about {wordsFor(plugin.tokens)} words a message
        </span>
        <span
          className={cn(
            "w-8 flex-none text-right",
            plugin.on ? "text-text-secondary" : "text-text-tertiary",
          )}
        >
          {plugin.on ? "On" : "Off"}
        </span>
      </button>
      {open && <ul className="pl-6">{plugin.rows.map(renderSkill)}</ul>}
    </li>
  );
}

function SkillRow({
  skill,
  on,
  busy,
  onOpen,
  onSwitch,
  copies = null,
  agents,
  holders,
  open = false,
}: {
  skill: SkillView;
  on: boolean;
  busy: boolean;
  /** This skill is the one in the pane beside the list. */
  open?: boolean;
  onOpen: () => void;
  onSwitch: (on: boolean) => void;
  /** "in 4 projects, 4 copies, 2 versions": one skill installed in several places. */
  copies?: string | null;
  /** Every agent found, for the Agents column. */
  agents: readonly AgentId[];
  /** The agents that have a skill of this name. */
  holders: readonly AgentId[];
}): React.ReactElement {
  const title = skillTitle(skill.name);
  // In a plain browser the switch stays, turned off, and says why on hover.
  const locked =
    lockReason(skill) ?? (harborBridge() ? null : OPEN_IN_APP_HINT);
  const plugin = pluginName(skill.plugin);
  const from = plugin ?? copies ?? AGENTS[skill.agent].name;
  const toggle = (
    <Switch
      checked={on}
      disabled={locked !== null || busy}
      onCheckedChange={onSwitch}
      aria-label={`${title}: ${on ? "on" : "off"}`}
    />
  );
  return (
    <li
      data-testid="skill-row"
      data-skill={skill.name}
      className={cn(
        LIST_GRID,
        SKILL_COLS,
        LIST_ROW,
        // The open skill's row, as the open rule's: a lit row with a bar.
        open && LIST_ROW_OPEN,
      )}
    >
      <button
        type="button"
        data-list-row=""
        aria-current={open ? "true" : undefined}
        onClick={onOpen}
        className={cn(
          KM_FOCUS,
          "flex h-full min-w-0 items-center gap-2 rounded-sm text-left after:absolute after:inset-0 after:content-['']",
        )}
      >
        <span className={cn(LIST_ROW_TITLE, "shrink")}>{title}</span>
        {skill.description ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-text-tertiary",
                  HIDE_WITH_PANE,
                )}
              >
                {skill.description}
              </span>
            </TooltipTrigger>
            <TooltipContent className="max-w-sm">
              {skill.description}
            </TooltipContent>
          </Tooltip>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
      </button>
      <span
        className={cn("truncate text-text-tertiary", HIDE_WITH_PANE)}
        title={from}
        data-testid={copies && !plugin ? "skill-copies" : undefined}
      >
        {from}
      </span>
      <AgentReachShort readers={holders} agents={agents} />
      {/* Unused is quieter than a use count: grey, never a colour. */}
      <span
        className={cn(
          "truncate text-right tabular-nums",
          skill.uses30 === 0 ? "text-text-tertiary" : "text-text-secondary",
        )}
      >
        {usesWord(skill.uses30)}
      </span>
      <span className="relative z-[1] flex justify-end">
        {locked ? (
          <Tooltip>
            <TooltipTrigger asChild>
              {/* A disabled switch hears no pointer, so the tooltip sits on its wrapper. */}
              <span className="inline-flex rounded-full">{toggle}</span>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs">{locked}</TooltipContent>
          </Tooltip>
        ) : (
          toggle
        )}
      </span>
    </li>
  );
}
