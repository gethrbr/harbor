// "Add a project" and "Connect", behind the bridge.
//
// A project is a repo that is either connected (Harbor is on there: `harbor bind`
// ran in it, so recall, learnings and guardrails work) or found (the scan sees it,
// Harbor is off). Both buttons run the CLI's own `harbor bind` in the project's
// folder, then scan again, so the scan reads the registry bind writes.
//
// The folder comes from the native picker or from the last scan, never from the
// page: the page names a project by its id, or asks for the picker.

import { homedir } from 'node:os';
import { basename, sep } from 'node:path';

import { repoOfCwd } from '../../cli/src/knowledge/discover.js';

import type { CheckReply, ConnectReply, HiddenProject, ListedProject, ProjectCheck, ProjectReply } from './bridge.js';

export interface ProjectDeps {
  /** The native folder picker: the folder chosen, or null on Cancel. */
  pickFolder(): Promise<string | null>;
  /**
   * Run `harbor bind` in this folder, with `--space <id>` when a Space is named;
   * throws with what went wrong, in plain words.
   */
  bind(folder: string, spaceId?: string): Promise<void>;
  /** Scan this Mac again and wait for it. */
  scan(): Promise<void>;
  /** The projects the last scan listed. */
  scanned(): readonly ListedProject[];
  /** The home folder, which is never a project. */
  home?: string;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A Space id the page may hand over: short and plain, never starting with `-`, so it can never read as a flag to the CLI. */
const SPACE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** The Space the page named, checked; `undefined` for none. Throws on anything that is not an id. */
function spaceOf(spaceId: unknown): string | undefined {
  if (spaceId === undefined || spaceId === null) return undefined;
  if (typeof spaceId === 'string' && SPACE_ID.test(spaceId)) return spaceId;
  throw new Error('That is not a Space Harbor knows. Reload the page and pick the Space again.');
}

/** Bind the repo at `root` (into `spaceId` when named), scan, and answer with the project the scan now lists. */
async function connectAt(root: string, deps: ProjectDeps, spaceId?: string): Promise<ConnectReply> {
  const name = basename(root);
  try {
    await deps.bind(root, spaceId);
  } catch (err) {
    return { ok: false, error: messageOf(err) };
  }
  try {
    await deps.scan();
  } catch (err) {
    return { ok: false, error: `Harbor is now on in ${name}, but the scan that lists it stopped: ${messageOf(err)}` };
  }
  const project = deps.scanned().find((each) => each.path === root);
  if (project === undefined) {
    return { ok: false, error: `Harbor is now on in ${name}, but the scan did not list it. It may be in a temporary folder Harbor skips.` };
  }
  return { ok: true, project };
}

/** Ask for a folder, connect the project it is in (into `spaceId` when named), and say which project it became. */
export async function addProject(deps: ProjectDeps, spaceId?: unknown): Promise<ConnectReply> {
  let space: string | undefined;
  try {
    space = spaceOf(spaceId);
  } catch (err) {
    return { ok: false, error: messageOf(err) };
  }
  const folder = await deps.pickFolder();
  if (folder === null) return { ok: false, cancelled: true };
  const root = repoOfCwd(folder);
  if (root === null) {
    return {
      ok: false,
      error: `${basename(folder) || folder} is not a project Harbor can connect: it is not tracked by git, or it is gone. Pick the folder you run git in.`,
    };
  }
  if (root === sep || root === (deps.home ?? homedir())) {
    return { ok: false, error: 'That is your home folder, not a project. Pick the folder of one project.' };
  }
  return connectAt(root, deps, space);
}

/**
 * Bind a project into a Space (`harbor bind --space <id>`): one the last scan listed, by
 * its id, or with `id` null the folder picked in the native picker. The Space is required.
 */
export async function bindProject(id: unknown, spaceId: unknown, deps: ProjectDeps): Promise<ConnectReply> {
  if (spaceId === undefined || spaceId === null) {
    return { ok: false, error: 'Pick the Space to bind this project into.' };
  }
  return id === null ? addProject(deps, spaceId) : connectProject(id, deps, spaceId);
}

/** Connect a project the last scan found, named by its id (into `spaceId` when named). */
export async function connectProject(id: unknown, deps: ProjectDeps, spaceId?: unknown): Promise<ConnectReply> {
  let space: string | undefined;
  try {
    space = spaceOf(spaceId);
  } catch (err) {
    return { ok: false, error: messageOf(err) };
  }
  const project = typeof id === 'string' ? deps.scanned().find((each) => each.id === id) : undefined;
  if (project === undefined) {
    return { ok: false, error: 'Harbor could not find this project in its last scan. Scan again, then try once more.' };
  }
  return connectAt(project.path, deps, space);
}

/** What hiding a project, and bringing one back, needs from the app. */
export interface HideDeps {
  /** Run `harbor projects hide <path> --yes`; throws with what went wrong, in plain words. */
  hide(path: string): Promise<void>;
  /** Run `harbor projects show <path>`; throws with what went wrong, in plain words. */
  show(path: string): Promise<void>;
  /** The hidden projects, as `harbor projects --json` lists them. */
  hidden(): Promise<HiddenProject[]>;
  /** Scan this Mac again and wait for it. */
  scan(): Promise<void>;
  /** The projects the last scan listed. */
  scanned(): readonly ListedProject[];
}

/** Scan after a change to the list; the change stands even when the scan stops. */
async function scanAfter(deps: HideDeps, done: string): Promise<ProjectReply> {
  try {
    await deps.scan();
  } catch (err) {
    return { ok: false, error: `${done}, but the scan that updates the counts stopped: ${messageOf(err)}` };
  }
  return { ok: true };
}

/** Take a project the last scan listed out of Harbor, by its id, then scan so every count drops it. */
export async function hideListedProject(id: unknown, deps: HideDeps): Promise<ProjectReply> {
  const project = typeof id === 'string' ? deps.scanned().find((each) => each.id === id) : undefined;
  if (project === undefined) {
    return { ok: false, error: 'Harbor could not find this project in its last scan. Scan again, then try once more.' };
  }
  try {
    await deps.hide(project.path);
  } catch (err) {
    return { ok: false, error: messageOf(err) };
  }
  return scanAfter(deps, `Harbor no longer shows ${project.name}`);
}

/** Bring a hidden project back, by the folder it was hidden under, then scan so it is listed again. */
export async function showHiddenProject(path: unknown, deps: HideDeps): Promise<ProjectReply> {
  let hidden: HiddenProject[];
  try {
    hidden = await deps.hidden();
  } catch (err) {
    return { ok: false, error: messageOf(err) };
  }
  // Only a folder on the hidden list: the page names one, it never hands the CLI a path of its own.
  const project = typeof path === 'string' ? hidden.find((each) => each.path === path) : undefined;
  if (project === undefined) {
    return { ok: false, error: 'This project is not hidden any more. Reload Settings to see the list as it is now.' };
  }
  try {
    await deps.show(project.path);
  } catch (err) {
    return { ok: false, error: messageOf(err) };
  }
  return scanAfter(deps, `Harbor shows ${project.name} again`);
}

/** What "Would this be stopped?" needs from the app. */
export interface CheckDeps {
  /** Run `harbor check --json` on the command in this folder; throws with what went wrong, in plain words. */
  check(folder: string, command: string): Promise<Omit<ProjectCheck, 'project'>>;
  /** The projects the last scan listed. */
  scanned(): readonly ListedProject[];
}

/** The longest command the box takes: far past any real one, short of a pasted file. */
const LONGEST_COMMAND = 4000;
/** How many projects are asked at once, so thirty projects do not start thirty processes. */
const AT_ONCE = 4;

/**
 * Ask which rule stops a command: in one listed project, named by its id, or in
 * every listed project when the page names none. The folders come from the last
 * scan, never from the page. Nothing runs the command.
 */
export async function checkCommand(command: unknown, id: unknown, deps: CheckDeps): Promise<CheckReply> {
  const asked = typeof command === 'string' ? command.trim() : '';
  if (asked === '') return { ok: false, error: 'Type the command to check first, like git push --force.' };
  if (asked.length > LONGEST_COMMAND) {
    return { ok: false, error: 'That command is too long to check. Check one command at a time.' };
  }
  const listed = deps.scanned();
  const projects = typeof id === 'string' ? listed.filter((each) => each.id === id) : id === null ? [...listed] : [];
  if (projects.length === 0) {
    return {
      ok: false,
      error:
        typeof id === 'string'
          ? 'Harbor could not find this project in its last scan. Scan again, then check once more.'
          : 'Harbor has no project to check this in yet. Scan this computer or add a project, then check again.',
    };
  }
  const answers: ProjectCheck[] = [];
  try {
    for (let start = 0; start < projects.length; start += AT_ONCE) {
      const batch = projects.slice(start, start + AT_ONCE);
      const checked = await Promise.all(batch.map((project) => deps.check(project.path, asked)));
      checked.forEach((check, index) => answers.push({ project: batch[index]!.name, ...check }));
    }
  } catch (err) {
    return { ok: false, error: messageOf(err) };
  }
  return { ok: true, projects: answers };
}
