/**
 * Each project's own look, so a chat's project shows without reading: a
 * colour (one of eight, app.css `--project-*`) on the square that starts its
 * thread row, the chat header and Focus. Kept on this computer, like the
 * chats themselves.
 *
 * A project gets the colour fewest projects have when it is first seen
 * (`assignProjectColours`), so the first eight never share one; you can pick
 * another from Focus. Focus itself (the one project the list shows) is kept
 * here too, so it holds across restarts.
 */
import { useSyncExternalStore } from "react";

export const PROJECT_COLOURS = 8;

/** The square's fill for each colour (an SVG fill); literal so Tailwind keeps them. */
export const PROJECT_FILL: readonly string[] = [
  "fill-project-1",
  "fill-project-2",
  "fill-project-3",
  "fill-project-4",
  "fill-project-5",
  "fill-project-6",
  "fill-project-7",
  "fill-project-8",
];

/** The same colours as a background, for the colour picker's swatches. */
export const PROJECT_SWATCH: readonly string[] = [
  "bg-project-1",
  "bg-project-2",
  "bg-project-3",
  "bg-project-4",
  "bg-project-5",
  "bg-project-6",
  "bg-project-7",
  "bg-project-8",
];

/** The colours' names, for the picker and for screen readers. */
export const PROJECT_COLOUR_NAMES: readonly string[] = [
  "Blue",
  "Green",
  "Violet",
  "Rust",
  "Berry",
  "Teal",
  "Ochre",
  "Slate",
];

export const PROJECT_LOOKS_KEY = "harbor.projectLooks";

interface ProjectLooks {
  /** Each project's colour, 0 to 7, by its name in the list. */
  readonly colours: Readonly<Record<string, number>>;
  /** The project Focus keeps the list to; null shows them all. */
  readonly focus: string | null;
}

const EMPTY: ProjectLooks = { colours: {}, focus: null };

function isLooks(value: unknown): value is ProjectLooks {
  if (typeof value !== "object" || value === null) return false;
  const { colours, focus } = value as Record<string, unknown>;
  return (
    typeof colours === "object" &&
    colours !== null &&
    (focus === null || typeof focus === "string")
  );
}

function read(): ProjectLooks {
  try {
    const raw = window.localStorage.getItem(PROJECT_LOOKS_KEY);
    if (!raw) return EMPTY;
    const parsed: unknown = JSON.parse(raw);
    return isLooks(parsed) ? parsed : EMPTY;
  } catch {
    // No storage (a locked-down profile) or a broken value: no looks kept.
    return EMPTY;
  }
}

let current: ProjectLooks | null = null;
const listeners = new Set<() => void>();

function looks(): ProjectLooks {
  current ??= read();
  return current;
}

function write(next: ProjectLooks): void {
  current = next;
  try {
    window.localStorage.setItem(PROJECT_LOOKS_KEY, JSON.stringify(next));
  } catch {
    // Kept for this session only when storage refuses it.
  }
  for (const listener of listeners) listener();
}

function watch(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A stable colour for a project not given one yet (a first paint). */
function hashColour(project: string): number {
  let hash = 0;
  for (const char of project) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % PROJECT_COLOURS;
}

/** The project's colour, 0 to 7. */
export function projectColour(project: string): number {
  return looks().colours[project] ?? hashColour(project);
}

/**
 * Gives each project seen for the first time the colour fewest projects
 * have (the lowest such colour on a tie), in the order given, and keeps it.
 */
export function assignProjectColours(projects: readonly string[]): void {
  const state = looks();
  const missing = projects.filter((project) => !(project in state.colours));
  if (missing.length === 0) return;
  const colours: Record<string, number> = { ...state.colours };
  const uses = new Array<number>(PROJECT_COLOURS).fill(0);
  for (const colour of Object.values(colours)) {
    if (colour >= 0 && colour < PROJECT_COLOURS) uses[colour] += 1;
  }
  for (const project of missing) {
    const fewest = Math.min(...uses);
    const colour = uses.indexOf(fewest);
    colours[project] = colour;
    uses[colour] += 1;
  }
  write({ ...state, colours });
}

export function setProjectColour(project: string, colour: number): void {
  const state = looks();
  write({ ...state, colours: { ...state.colours, [project]: colour } });
}

/** The project Focus keeps the list to, or null. */
export function readFocus(): string | null {
  return looks().focus;
}

export function writeFocus(project: string | null): void {
  const state = looks();
  if (state.focus === project) return;
  write({ ...state, focus: project });
}

/** The project's colour, redrawn when it changes. */
export function useProjectColour(project: string): number {
  return useSyncExternalStore(
    watch,
    () => projectColour(project),
    () => hashColour(project),
  );
}

/** For tests: forget the cached looks so the next read is from storage. */
export function resetProjectLooksForTests(): void {
  current = null;
}

/**
 * Each project's own site icon (the desktop app's `projectIcon`, which finds
 * public/icon.svg and the like in its folder), read once per project and kept
 * for the session: a data URL, null when it has none, undefined while unread.
 */
const icons = new Map<string, string | null>();
const asked = new Set<string>();
const iconListeners = new Set<() => void>();

function watchIcons(listener: () => void): () => void {
  iconListeners.add(listener);
  return () => iconListeners.delete(listener);
}

type IconReader = (request: {
  cwd: string;
}) => Promise<
  { ok: true; dataUrl: string | null } | { ok: false; error: string }
>;

/** Reads the project's icon from one of its folders, once per project. */
export function askProjectIcon(
  project: string,
  cwd: string | null,
  read: IconReader | undefined,
): void {
  if (!cwd || !read || asked.has(project)) return;
  asked.add(project);
  const settle = (dataUrl: string | null): void => {
    icons.set(project, dataUrl);
    for (const listener of iconListeners) listener();
  };
  read({ cwd }).then(
    (reply) => settle(reply.ok ? reply.dataUrl : null),
    // No icon is fine: the square shows the project's letter instead.
    () => settle(null),
  );
}

/** The project's icon as a data URL; null when it has none or is unread. */
export function useProjectIcon(project: string): string | null {
  return useSyncExternalStore(
    watchIcons,
    () => icons.get(project) ?? null,
    () => null,
  );
}

/** For tests: forget the icons read so far. */
export function resetProjectIconsForTests(): void {
  icons.clear();
  asked.clear();
}
