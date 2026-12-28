/**
 * Which agent and which model a chat runs with. The property opens a panel
 * with the agents across the top as a strip of logos: the one shown spells
 * out its name, and the mark under it glides to the next agent. Under the
 * strip, a search field and that agent's models, one line each: the name,
 * and what it is for on the right. The models you used last come first. An
 * agent that is not installed stays in the strip, dimmed, and says so in one
 * sentence.
 *
 * Keys: type to search; Up and Down move, Enter uses the model, Escape
 * closes. Left and Right change the agent while the search is empty.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import * as PopoverPrimitive from "@radix-ui/react-popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AnimatePresence, motion } from "framer-motion";
import { ArrowLeft, ArrowRight, CornerDownLeft } from "lucide-react";

import { AgentLogo } from "@/components/km/agent-logo";
import { KM_FOCUS } from "@/components/km/parts";
import { isOnAccount } from "@/components/km/threads/account-models";
import {
  COMPOSER_CONTROL,
  ControlCaret,
} from "@/components/km/threads/composer";
import {
  MarkScope,
  PopoverSurface,
  SLIDE,
  spring,
  SWAP,
  useCalm,
} from "@/components/km/threads/composer-motion";
import { listMove } from "@/components/km/threads/list-keys";
import {
  type AgentCatalogEntry,
  logoIdOf,
  agentName,
  isWritableAgent,
  threadsBridge,
  type ThreadUsage,
} from "@/components/km/threads/model";
import {
  readRecentModels,
  type RecentModel,
  rememberModel,
} from "@/components/km/threads/recent-models";
import { cn } from "@/lib/utils";

/** A tab's name closing: 0.8x the open spring (SLIDE, 0.3s). */
const CLOSE = spring(0.24);
const CATALOG_KEY = ["km", "agent-catalog"] as const;

/** The agents on this computer and their models, read once per ten minutes. */
export function useAgentCatalog(): AgentCatalogEntry[] {
  const read = threadsBridge()?.agentCatalog;
  const { data } = useQuery({
    queryKey: CATALOG_KEY,
    queryFn: async () => (read ? (await read()).agents : []),
    enabled: Boolean(read),
    staleTime: 10 * 60_000,
  });
  return data ?? [];
}

/** "2.1.337 (Claude Code)" or "codex-cli 0.172.0" as just "2.1.337" / "0.172.0". */
export function versionNumber(version: string): string {
  return version.match(/\d+(?:\.[\w-]+)+/)?.[0] ?? version;
}

/** What the property says: the model's label, else the agent's default. */
export function modelLabel(
  entry: AgentCatalogEntry | undefined,
  model: string | null,
): string {
  if (model) return entry?.models.find((m) => m.id === model)?.label ?? model;
  const kept = entry?.defaultModel;
  if (kept) return entry?.models.find((m) => m.id === kept)?.label ?? kept;
  return "Default model";
}

/**
 * The agents that run one maker's models only, and how those models are named.
 * Cursor, OpenCode, Copilot and Antigravity run several makers', so any name may be theirs.
 */
const OWN_MODELS: Record<string, RegExp> = {
  claude: /claude|opus|sonnet|haiku|fable/i,
  codex: /gpt|codex|^o\d/i,
  gemini: /gemini/i,
};

/** True when `model` is plainly another single-maker agent's ("claude-sonnet-5-5" for Codex). */
function anotherAgentsModel(
  vendor: string | undefined,
  model: string,
): boolean {
  if (vendor === undefined || !(vendor in OWN_MODELS)) return false;
  return Object.entries(OWN_MODELS).some(
    ([other, named]) => other !== vendor && named.test(model),
  );
}

/**
 * The model a chat last ran on with this agent, as its agent named it
 * ("claude-fable-5-2"), as one of the agent's models in the list ("fable"),
 * else as named; null when the chat does not say. A chat switched from another
 * agent skips that agent's turns: sending Codex the Claude model the chat ran
 * on before the switch fails the run.
 */
export function ranOnModel(
  entry: AgentCatalogEntry | undefined,
  usage: ThreadUsage | null | undefined,
): string | null {
  const turns = usage?.turns ?? [];
  let named: string | null = null;
  for (let index = turns.length - 1; index >= 0 && !named; index -= 1) {
    const model = turns[index]?.model ?? null;
    if (!model || model.startsWith("<")) continue;
    if (!anotherAgentsModel(entry?.vendor, model)) named = model;
  }
  if (!named) return null;
  const models = entry?.models ?? [];
  if (models.some((m) => m.id === named)) return named;
  const lower = named.toLowerCase();
  const alias = models
    .filter((m) => lower.includes(m.id.toLowerCase()))
    .sort((a, b) => b.id.length - a.id.length)[0];
  return alias?.id ?? named;
}

/** Why an agent cannot be picked here, or null when it can. */
function whyNot(
  entry: AgentCatalogEntry,
  lockedTo: string | null,
): string | null {
  if (lockedTo && entry.vendor !== lockedTo) {
    return "Switching agents inside a chat comes later. Start a new chat for this one.";
  }
  if (!entry.installed) return `${entry.name} is not installed on this Mac.`;
  if (!isWritableAgent(entry.vendor)) {
    return `Writing to ${entry.name} from Harbor comes next.`;
  }
  return null;
}

/** One line of the list. `model` null is the agent's own default. */
interface ModelLine {
  key: string;
  model: string | null;
  label: string;
  note?: string;
  /** The account's plan cannot use it: drawn dimmed, after the rest. */
  offAccount?: boolean;
}

/** What a model the account cannot use says in the list. */
export const NOT_ON_PLAN = "Not on your plan";

/**
 * An agent's lines: its default, then its models, with the ones used last
 * pulled to the top (`recent`) while nothing is searched. Models the account
 * cannot use come last, never among the recent ones. A search reads the
 * label, the id and the note.
 */
export function pickRows(
  entry: AgentCatalogEntry,
  query: string,
  recents: readonly RecentModel[],
): { recent: ModelLine[]; rest: ModelLine[] } {
  const all: ModelLine[] = [
    {
      key: "default",
      model: null,
      label: "Default",
      note: entry.settingNotOnAccount
        ? `your setting, ${entry.settingNotOnAccount}, is not on this account`
        : entry.defaultModel
          ? `your setting, ${entry.defaultModel}`
          : `${entry.name} decides`,
    },
    ...entry.models.filter(isOnAccount).map(
      (m): ModelLine => ({
        key: `m:${m.id}`,
        model: m.id,
        label: m.label,
        note: m.note ?? (m.label === m.id ? undefined : m.id),
      }),
    ),
    ...entry.models
      .filter((m) => !isOnAccount(m))
      .map(
        (m): ModelLine => ({
          key: `m:${m.id}`,
          model: m.id,
          label: m.label,
          note: NOT_ON_PLAN,
          offAccount: true,
        }),
      ),
  ];
  const words = query.trim().toLowerCase();
  if (words) {
    return {
      recent: [],
      rest: all.filter(
        (line) =>
          line.model !== null &&
          `${line.label} ${line.model} ${line.note ?? ""}`
            .toLowerCase()
            .includes(words),
      ),
    };
  }
  const recent = recents
    .filter((r) => r.vendor === entry.vendor)
    .map((r) => all.find((line) => line.model === r.model))
    .filter(
      (line): line is ModelLine => line !== undefined && !line.offAccount,
    );
  // The default alone is already the list's first line.
  if (recent.length === 1 && recent[0]?.model === null) {
    return { recent: [], rest: all };
  }
  return { recent, rest: all.filter((line) => !recent.includes(line)) };
}

export function AgentModelPicker({
  vendor,
  model,
  onPick,
  lockedTo = null,
  disabled = false,
  trigger,
  usage = null,
}: {
  vendor: string;
  /** The model picked; null keeps the agent's own. */
  model: string | null;
  /**
   * The open chat's usage: with no model picked, the chat runs on the model it
   * last ran on (the agent resumes it so), which the box then names. Named by
   * the setting instead, a chat started on Fable said "Opus".
   */
  usage?: ThreadUsage | null;
  onPick: (vendor: string, model: string | null) => void;
  /** An open chat keeps its agent: only its models can be picked. */
  lockedTo?: string | null;
  disabled?: boolean;
  /**
   * A trigger of the caller's own (its class and what it shows), for a picker
   * folded into another control, as the second opinion's chevron is. Without
   * it the trigger is the box's: logo, model and caret.
   */
  trigger?: { className: string; children: React.ReactNode };
}): React.ReactElement {
  const catalog = useAgentCatalog();
  const queryClient = useQueryClient();
  const calm = useCalm();
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(vendor);
  const [query, setQuery] = useState("");
  const [lit, setLit] = useState(0);
  const [recents, setRecents] = useState<RecentModel[]>([]);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const retriedOpen = useRef(false);
  const current = catalog.find((entry) => entry.vendor === vendor);
  const running = model ?? ranOnModel(current, usage);
  const showing = catalog.find((entry) => entry.vendor === shown) ?? current;
  const blocked = showing ? whyNot(showing, lockedTo) : null;

  // If the picker is open and an installed agent has no models yet (e.g. cold-start
  // timeout), ask main once per open (main evicted its empty cache entry) rather than
  // staying stuck on "Default" for the 10-minute staleTime.
  useEffect(() => {
    if (!open) {
      retriedOpen.current = false;
      return;
    }
    if (
      !retriedOpen.current &&
      catalog.some((entry) => entry.installed && entry.models.length === 0)
    ) {
      retriedOpen.current = true;
      void queryClient.invalidateQueries({ queryKey: CATALOG_KEY });
    }
  }, [open, catalog, queryClient]);

  const groups = useMemo(
    () =>
      showing && !blocked
        ? pickRows(showing, query, recents)
        : { recent: [], rest: [] },
    [showing, blocked, query, recents],
  );
  const lines = useMemo(() => [...groups.recent, ...groups.rest], [groups]);
  const inUse = (line: ModelLine): boolean =>
    showing?.vendor === vendor && line.model === running;

  // A new agent or a new search lights the model in use, else the top line.
  useEffect(() => {
    const at = lines.findIndex(
      (line) => showing?.vendor === vendor && line.model === running,
    );
    setLit(at >= 0 && !query ? at : 0);
    // Only a new list moves the light, not a new pick from outside.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [lines]);

  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>(`[data-line="${lit}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [lit]);

  const use = (line: ModelLine | undefined): void => {
    if (!showing || blocked || !line) return;
    setRecents(rememberModel({ vendor: showing.vendor, model: line.model }));
    onPick(showing.vendor, line.model);
    setOpen(false);
  };

  const showAgent = (by: number): void => {
    if (catalog.length === 0) return;
    const at = catalog.findIndex((entry) => entry.vendor === shown);
    const next = catalog[(at + by + catalog.length) % catalog.length];
    if (!next) return;
    setShown(next.vendor);
    setQuery("");
  };

  const listId = `${shown}-models`;
  const lineId = (index: number): string => `${listId}-${index}`;

  const drawLine = (line: ModelLine, index: number): React.ReactElement => (
    <ModelRow
      key={`${index}-${line.key}`}
      id={lineId(index)}
      index={index}
      line={line}
      lit={index === lit}
      inUse={inUse(line)}
      onLight={setLit}
      onUse={() => use(line)}
    />
  );

  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setShown(vendor);
          setQuery("");
          setRecents(readRecentModels());
        }
      }}
    >
      <PopoverPrimitive.Trigger
        disabled={disabled}
        // The box's `/model` opens it (`composer.tsx`).
        data-composer-picker={trigger ? undefined : "model"}
        aria-label={`${agentName(vendor)}, ${modelLabel(current, running)}`}
        title={
          trigger
            ? `Asks ${agentName(vendor)}, ${modelLabel(current, running)}. Pick another`
            : "Pick the model (Cmd+/)"
        }
        className={trigger?.className ?? COMPOSER_CONTROL}
      >
        {trigger?.children ?? (
          <>
            <AgentLogo id={logoIdOf(vendor) ?? "claude"} size={14} />
            <span className="truncate">{modelLabel(current, running)}</span>
            <ControlCaret />
          </>
        )}
      </PopoverPrimitive.Trigger>
      <PopoverSurface
        open={open}
        side="bottom"
        className="flex h-[20.5rem] w-[26rem] flex-col overflow-hidden"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          search.current?.focus();
        }}
      >
        <MarkScope>
          <div
            role="tablist"
            aria-label="Agents"
            className="flex flex-none items-center gap-0.5 border-b border-border px-1.5 pb-1.5 pt-1.5"
          >
            {catalog.map((entry) => {
              const on = entry.vendor === showing?.vendor;
              const why = whyNot(entry, lockedTo);
              return (
                <button
                  key={entry.vendor}
                  type="button"
                  role="tab"
                  aria-selected={on}
                  aria-controls={listId}
                  tabIndex={-1}
                  aria-label={why ? `${entry.name}: ${why}` : entry.name}
                  title={why ?? entry.name}
                  onClick={() => {
                    setShown(entry.vendor);
                    setQuery("");
                    search.current?.focus();
                  }}
                  className={cn(
                    "group/agent relative flex h-8 flex-none select-none items-center rounded-lg px-2 outline-none transition-transform duration-press motion-safe:active:scale-[0.96]",
                    KM_FOCUS,
                  )}
                >
                  {/* Each tab has its own highlight, filling the tab, so it
                      grows with the opening name by construction. A shared
                      one that slid between tabs (layoutId) was measured once
                      at the switch while the tab kept widening: for the first
                      ~300ms it ran up to 90px wider than its tab and drew over
                      the neighbours' logos. Here the new one settles in
                      (opacity, scale 0.96 to 1) as the old one fades. */}
                  <AnimatePresence initial={false}>
                    {on && (
                      <motion.span
                        key="under"
                        aria-hidden
                        initial={{ opacity: 0, scale: 0.96 }}
                        animate={{ opacity: 1, scale: 1 }}
                        // The old one leaves quickly, as its name closes.
                        exit={{
                          opacity: 0,
                          transition: calm
                            ? { duration: 0 }
                            : { duration: 0.1 },
                        }}
                        transition={calm ? { duration: 0 } : SWAP}
                        className="absolute inset-0 rounded-lg bg-highlight"
                      />
                    )}
                  </AnimatePresence>
                  <span
                    aria-hidden
                    className="absolute inset-0 rounded-lg bg-text-primary/[0.05] opacity-0 transition-opacity duration-press group-hover/agent:opacity-100 group-aria-selected/agent:hidden"
                  />
                  <AgentLogo
                    id={logoIdOf(entry.vendor) ?? "claude"}
                    size={16}
                    className={cn(
                      "relative transition-opacity duration-fast",
                      why && !on && "opacity-35",
                    )}
                  />
                  {/* The name opens and closes in width on the same spring the
                      tabs slide on, so the strip grows as one piece instead of
                      jumping; its gap lives inside it so nothing pops at the
                      end. */}
                  <AnimatePresence initial={false}>
                    {on && (
                      <motion.span
                        key="name"
                        initial={{ width: 0, opacity: 0 }}
                        animate={{
                          width: "auto",
                          opacity: 1,
                          transition: calm
                            ? { duration: 0 }
                            : {
                                width: SLIDE,
                                opacity: { ...SWAP, delay: 0.05 },
                              },
                        }}
                        // The old name closes a little quicker than the new one
                        // opens (0.8x), so the old tab gives way first. Its text
                        // stays and is clipped by the closing box, fading only
                        // over the end of the close: a fade at the start left
                        // an empty gap after the logo for a few frames.
                        exit={{
                          width: 0,
                          opacity: 0,
                          transition: calm
                            ? { duration: 0 }
                            : {
                                width: CLOSE,
                                opacity: {
                                  duration: 0.14,
                                  delay: 0.08,
                                  ease: "easeIn",
                                },
                              },
                        }}
                        className="relative overflow-hidden whitespace-nowrap"
                      >
                        <span className="block ps-1.5 text-xs font-medium text-text-primary">
                          {entry.name}
                        </span>
                      </motion.span>
                    )}
                  </AnimatePresence>
                </button>
              );
            })}
          </div>
        </MarkScope>
        <div className="flex h-10 flex-none items-center px-3.5">
          <input
            ref={search}
            value={query}
            role="combobox"
            aria-expanded
            aria-controls={listId}
            aria-activedescendant={lines.length > 0 ? lineId(lit) : undefined}
            aria-autocomplete="list"
            aria-label="Search models"
            placeholder={
              showing ? `Find a ${showing.name} model` : "Find a model"
            }
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              const to = listMove(event.key, lit, lines.length, { query });
              if (to !== null) {
                event.preventDefault();
                setLit(to);
              } else if (event.key === "ArrowRight" && !query) {
                event.preventDefault();
                showAgent(1);
              } else if (event.key === "ArrowLeft" && !query) {
                event.preventDefault();
                showAgent(-1);
              } else if (event.key === "Enter") {
                event.preventDefault();
                use(lines[lit]);
              }
            }}
            className="min-w-0 flex-1 bg-transparent text-xs text-text-primary outline-none placeholder:text-text-tertiary"
          />
        </div>
        <div
          ref={list}
          id={listId}
          role="listbox"
          aria-label={`${showing?.name ?? "Agent"} models`}
          className="quiet-scrollbar min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5"
        >
          {!showing ? (
            <Quiet>Restart Harbor to see your agents here.</Quiet>
          ) : blocked ? (
            <div className="flex h-full flex-col items-start justify-center gap-1 px-2.5 pb-6">
              <p className="text-xs leading-5 text-text-secondary">{blocked}</p>
              {!showing.installed && !lockedTo && (
                <p className="text-xs text-text-tertiary">
                  Install it, then open this list again.
                </p>
              )}
            </div>
          ) : (
            <>
              {groups.recent.length > 0 && <Heading>Used lately</Heading>}
              {groups.recent.map((line, index) => drawLine(line, index))}
              {groups.recent.length > 0 && groups.rest.length > 0 && (
                <Heading>Everything else</Heading>
              )}
              {groups.rest.map((line, at) =>
                drawLine(line, groups.recent.length + at),
              )}
              {query && lines.length === 0 && (
                <Quiet>No {showing.name} model matches.</Quiet>
              )}
            </>
          )}
        </div>
        <div className="flex h-8 flex-none items-center gap-2 border-t border-border px-3.5 text-2xs text-text-tertiary">
          <span className="min-w-0 flex-1 truncate tabular-nums">
            {showing?.version
              ? `${showing.name} ${versionNumber(showing.version)}`
              : (showing?.name ?? "")}
          </span>
          {catalog.length > 1 && !lockedTo && (
            <span aria-hidden className="flex flex-none items-center gap-1">
              <ArrowLeft className="size-3" />
              <ArrowRight className="size-3" />
              agent
            </span>
          )}
          {lines.length > 0 && (
            <span aria-hidden className="flex flex-none items-center gap-1">
              <CornerDownLeft className="size-3" />
              use
            </span>
          )}
        </div>
      </PopoverSurface>
    </PopoverPrimitive.Root>
  );
}

function Quiet({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <p className="px-2.5 py-3 text-xs leading-4 text-text-tertiary">
      {children}
    </p>
  );
}

function Heading({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <p
      role="presentation"
      className="px-2.5 pb-1 pt-2 text-2xs font-medium text-text-tertiary"
    >
      {children}
    </p>
  );
}

/**
 * One model: a dot when it is the one in use, its name, and what it is for
 * set to the right.
 */
function ModelRow({
  id,
  index,
  line,
  lit,
  inUse,
  onLight,
  onUse,
}: {
  id: string;
  index: number;
  line: ModelLine;
  lit: boolean;
  inUse: boolean;
  onLight: (index: number) => void;
  onUse: () => void;
}): React.ReactElement {
  return (
    <div
      id={id}
      data-line={index}
      role="option"
      aria-selected={inUse}
      tabIndex={-1}
      onPointerMove={() => {
        if (!lit) onLight(index);
      }}
      // The search keeps the cursor while you pick with the pointer.
      onPointerDown={(event) => event.preventDefault()}
      onClick={onUse}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onUse();
        }
      }}
      className={cn(
        "flex h-[30px] cursor-default select-none items-center gap-2 rounded-md pl-2 pr-2.5 transition-transform duration-press motion-safe:active:scale-[0.99]",
        lit && "bg-text-primary/[0.06]",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 flex-none rounded-full",
          inUse ? "bg-text-primary" : "bg-transparent",
        )}
      />
      <span
        className={cn(
          "min-w-0 flex-none truncate text-xs",
          line.offAccount ? "text-text-tertiary" : "text-text-primary",
        )}
      >
        {line.label}
      </span>
      {line.note && (
        <span className="ml-auto min-w-0 truncate pl-3 text-right text-xs text-text-tertiary">
          {line.note}
        </span>
      )}
    </div>
  );
}
