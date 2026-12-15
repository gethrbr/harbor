// `harbor skills`: the app's Skills page in the terminal. List every skill
// your agents can use, read one, turn a Claude Code skill on or off, edit its
// SKILL.md, add one, move one between Everywhere and a project, or remove it.
//
// Each write is one `/knowledge/skills*` route, the same the page calls, then
// the app's three steps through the same code (`knowledge/item-write.ts`):
// Harbor decides, this Mac writes the files after showing the diff and
// asking, and the server records it in History. A plugin is turned on or off
// with `harbor plugins`.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';

import { signedInSession, type Session } from '../console-api.js';
import { ConsoleUsageError, count, plural } from '../console-format.js';
import type { Endpoints } from '../endpoints.js';
import { scannedFrom } from '../knowledge/apply/write-through.js';
import { AGENT_IDS, SKILL_NAME, type AgentId, type ItemWriteResponse, type SkillView } from '../knowledge/contract.js';
import { finishWrite, type WriteAsk, type WriteMac, type WriteResult } from '../knowledge/item-write.js';
import {
  createSkill,
  editSkill,
  listSkills,
  moveSkill,
  removeSkill,
  reportEdit,
  setSkill,
  skillFile,
  summary,
} from '../knowledge/items-api.js';
import { scanKnowledgeReport } from '../knowledge/scan.js';
import { printable, printableLines } from '../printable.js';
import type { SpacePromptIo } from '../space-choice.js';
import { takeWords } from './words.js';

export const SKILLS_ACTIONS = ['list', 'show', 'on', 'off', 'edit', 'new', 'move', 'rm'] as const;
export type SkillsAction = (typeof SKILLS_ACTIONS)[number];

export const SKILLS_USAGE = [
  'harbor skills [list [<agent>]]       every skill your agents can use, by where it applies',
  '                                     (--project <name>; --all lists plugin and built-in skills)',
  'harbor skills show <name>            one skill: where it is, who uses it, its SKILL.md',
  'harbor skills off <name>             turn a Claude Code skill off; on <name> turns it back on',
  'harbor skills edit <name> from <SKILL.md>       replace its SKILL.md with that file',
  'harbor skills new <name> from <SKILL.md> [--project <name>]   its description: line says when to use it',
  'harbor skills move <name> to everywhere|<project>',
  'harbor skills rm <name>              remove its folder (Undo brings it back)',
  '  Each change shows the files it writes and asks; --yes writes without asking.',
  '  A plugin goes on or off with harbor plugins.',
].join('\n');

const AGENT_NAME: Record<AgentId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};

/** What this command reads and writes, swapped by tests. */
export interface SkillsDeps extends WriteMac {
  readonly session: (endpoints: Endpoints) => Promise<Session>;
  readonly readText: (path: string) => Promise<string>;
}

export function systemSkillsDeps(): SkillsDeps {
  return {
    session: signedInSession,
    scan: async () => scannedFrom((await scanKnowledgeReport({})).snapshot),
    home: homedir(),
    show: (text) => process.stderr.write(`${printableLines(text)}\n`),
    readText: (path) => readFile(path, 'utf8'),
  };
}

export interface SkillsOptions extends WriteAsk {
  readonly endpoints: Endpoints;
  readonly action: SkillsAction;
  readonly args: readonly string[];
  readonly project?: string;
  readonly all?: boolean;
  readonly io?: SpacePromptIo;
  readonly deps?: SkillsDeps;
}

/** One skill as the list shows it: each SKILL.md once, whichever agents read it. */
export interface SkillRow {
  readonly name: string;
  readonly path: string;
  readonly agents: readonly AgentId[];
  readonly source: SkillView['source'];
  readonly plugin: string | null;
  readonly repoId: string | null;
  /** Claude Code's setting for it: `on`, `off` or `name only`. */
  readonly state: 'on' | 'off' | 'name only';
  readonly uses30: number | null;
  readonly description: string | null;
}

export interface SkillGroup {
  /** "everywhere", "project:<id>", "plugins", "built-in". */
  readonly key: string;
  readonly label: string;
  readonly skills: readonly SkillRow[];
}

export type SkillsResult =
  | {
      readonly action: 'list';
      readonly counts: { readonly installed: number; readonly plugins: number; readonly pluginSkills: number; readonly builtIn: number };
      readonly groups: readonly SkillGroup[];
      readonly all: boolean;
    }
  | {
      readonly action: 'show';
      readonly skill: SkillRow;
      readonly where: string;
      readonly realPath: string | null;
      readonly locked: string | null;
      readonly text: string | null;
    }
  | ({ readonly action: Exclude<SkillsAction, 'list' | 'show'>; readonly skill: string } & WriteResult);

/** One skill, whichever agents read it: the file on disk past any link; a built-in is its agent's own. */
const keyOf = (s: SkillView): string => (s.source === 'built-in' ? `${s.agent}:${s.path}` : (s.realPath ?? s.path));

function rowsOf(skills: readonly SkillView[]): SkillRow[] {
  const byKey = new Map<string, SkillView[]>();
  for (const skill of skills) byKey.set(keyOf(skill), [...(byKey.get(keyOf(skill)) ?? []), skill]);
  return [...byKey.values()].map((same) => {
    const first = same[0]!;
    const claude = same.find((s) => s.agent === 'claude');
    const override = claude?.override ?? null;
    const measured = same.filter((s) => s.uses30 !== null);
    return {
      name: first.name,
      path: first.path,
      agents: AGENT_IDS.filter((id) => same.some((s) => s.agent === id)),
      source: first.source,
      plugin: first.plugin,
      repoId: first.repoId,
      state: override === 'off' ? 'off' : override === 'name-only' ? 'name only' : 'on',
      uses30: measured.length === 0 ? null : measured.reduce((sum, s) => sum + (s.uses30 ?? 0), 0),
      description: same.find((s) => s.description !== null)?.description ?? null,
    };
  });
}

/** Everywhere first, then each project by name, then plugins, then what ships with the agent. */
function groupsOf(rows: readonly SkillRow[], repoName: (id: string) => string): SkillGroup[] {
  const byName = (a: SkillRow, b: SkillRow): number => a.name.localeCompare(b.name);
  const of = (pick: (s: SkillRow) => boolean): SkillRow[] => rows.filter(pick).sort(byName);
  const projects = [...new Set(rows.flatMap((s) => (s.source === 'project' && s.repoId ? [s.repoId] : [])))].sort((a, b) =>
    repoName(a).localeCompare(repoName(b))
  );
  return [
    { key: 'everywhere', label: 'All projects', skills: of((s) => s.source === 'user' || (s.source === 'project' && !s.repoId)) },
    ...projects.map((id) => ({ key: `project:${id}`, label: repoName(id), skills: of((s) => s.source === 'project' && s.repoId === id) })),
    { key: 'plugins', label: 'From plugins', skills: of((s) => s.source === 'plugin') },
    { key: 'built-in', label: 'Built into the agent', skills: of((s) => s.source === 'built-in') },
  ].filter((g) => g.skills.length > 0);
}

function agentOf(wanted: string | undefined): AgentId | null {
  if (wanted === undefined) return null;
  const id = wanted.toLowerCase();
  if ((AGENT_IDS as readonly string[]).includes(id)) return id as AgentId;
  throw new ConsoleUsageError(`There is no agent "${wanted}". Use one of: ${AGENT_IDS.join(', ')}.`);
}

/** A project typed back: its id or its name; `everywhere` is no project. */
export function projectOf(repos: readonly { id: string; name: string }[], wanted: string): string | null {
  const said = wanted.trim().toLowerCase();
  if (said === 'everywhere' || said === 'all') return null;
  const repo = repos.find((r) => r.id.toLowerCase() === said) ?? repos.find((r) => r.name.toLowerCase() === said);
  if (repo !== undefined) return repo.id;
  const names = repos.map((r) => r.name).sort();
  throw new ConsoleUsageError(
    `Harbor's last scan has no project "${wanted}".${names.length > 0 ? ` It has: ${names.join(', ')}.` : ''} Or say everywhere.`
  );
}

/**
 * The skill a name means: its name as listed, or its SKILL.md path. `--project`
 * picks between two of one name. Claude Code's row first, since it is the one
 * Harbor can change.
 */
function pickSkill(skills: readonly SkillView[], wanted: string | undefined, repoId: string | null | undefined, usage: string): SkillView {
  if (wanted === undefined || wanted.trim() === '') throw new ConsoleUsageError(usage);
  const said = wanted.trim();
  let found = skills.filter((s) => s.path === said || s.realPath === said || s.name === said);
  if (found.length === 0) found = skills.filter((s) => s.name.toLowerCase() === said.toLowerCase());
  if (repoId !== undefined) found = found.filter((s) => s.repoId === repoId);
  if (found.length === 0) throw new ConsoleUsageError(`There is no skill "${said}". See them all: harbor skills`);
  const files = [...new Set(found.map(keyOf))];
  if (files.length > 1) {
    const places = found
      .filter((s, i) => found.findIndex((o) => keyOf(o) === keyOf(s)) === i)
      .map((s) => `  ${printable(s.path)}`);
    throw new ConsoleUsageError(
      [`There are ${files.length} skills named "${said}". Say which one with --project <name> (or everywhere), or give its path:`, ...places].join('\n')
    );
  }
  return found.find((s) => s.agent === 'claude') ?? found[0]!;
}

function whereOf(skill: SkillView, repoName: (id: string) => string): string {
  switch (skill.source) {
    case 'user':
      return 'All projects';
    case 'project':
      return skill.repoId ? `Only in ${repoName(skill.repoId)}` : 'One project';
    case 'plugin':
      return `From the plugin ${(skill.plugin ?? '').split('@')[0]}`.trim();
    case 'built-in':
      return `Built into ${AGENT_NAME[skill.agent]}`;
  }
}

/** A SKILL.md given as a file: its frontmatter's description, and the text under it. */
function splitSkillFile(text: string): { description: string | null; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { description: null, body: text };
  const line = /^description:\s*(.+)$/m.exec(match[1] ?? '');
  const description = line?.[1]?.trim().replace(/^["']|["']$/g, '') ?? null;
  return { description: description === '' ? null : description, body: text.slice(match[0].length) };
}

export async function runSkills(opts: SkillsOptions): Promise<SkillsResult> {
  const deps = opts.deps ?? systemSkillsDeps();
  if (opts.action === 'new') return runNewSkill(opts, deps);
  const session = await deps.session(opts.endpoints);
  const [skills, scan] = await Promise.all([listSkills(session), summary(session)]);
  const repos = scan.repos ?? [];
  const repoName = (id: string): string => repos.find((r) => r.id === id)?.name ?? id;
  const repoId = opts.project === undefined ? undefined : projectOf(repos, opts.project);

  if (opts.action === 'list') {
    if (opts.args.length > 1) throw new ConsoleUsageError(SKILLS_USAGE);
    const agent = agentOf(opts.args[0]);
    const shown = skills.filter(
      (s) => (agent === null || s.agent === agent) && (repoId === undefined || s.repoId === null || s.repoId === repoId)
    );
    const rows = rowsOf(shown);
    const installed = rows.filter((r) => r.source === 'user' || r.source === 'project');
    const pluginRows = rows.filter((r) => r.source === 'plugin');
    return {
      action: 'list',
      counts: {
        // By name, as the page counts: one skill in four projects is one skill.
        installed: new Set(installed.map((r) => r.name)).size,
        plugins: new Set(pluginRows.map((r) => r.plugin)).size,
        pluginSkills: pluginRows.length,
        builtIn: rows.filter((r) => r.source === 'built-in').length,
      },
      groups: groupsOf(rows, repoName),
      all: opts.all === true,
    };
  }

  const usage = SKILLS_USAGE;
  const skill = pickSkill(skills, opts.args[0], repoId, usage);
  const row = rowsOf(skills.filter((s) => keyOf(s) === keyOf(skill)))[0]!;

  if (opts.action === 'show') {
    const text = skill.source === 'built-in' ? null : (await skillFile(session, skill.path)).text;
    return {
      action: 'show',
      skill: row,
      where: whereOf(skill, repoName),
      realPath: skill.realPath ?? null,
      locked: skill.readOnly ?? skill.folderLocked ?? null,
      text,
    };
  }

  // Every write below changes files on this Mac: asked before Harbor decides anything.
  const line = `harbor skills ${opts.action} ${opts.args[0] ?? ''}`.trim();
  const { said } = takeWords(opts.args, ['from', 'to']);
  if (!opts.yes && !opts.interactive) {
    throw new ConsoleUsageError(`This changes files on this computer, and there is no terminal to ask in. To go ahead: ${line} --yes`);
  }
  const named = skill.name;
  const write = async (send: () => Promise<ItemWriteResponse>, done: string): Promise<SkillsResult> => ({
    action: opts.action as Exclude<SkillsAction, 'list' | 'show' | 'new'>,
    skill: named,
    ...(await finishWrite(await send(), (id, body) => reportEdit(session, id, body), opts, deps, done)),
  });

  switch (opts.action) {
    case 'on':
    case 'off': {
      const on = opts.action === 'on';
      if (row.state === (on ? 'on' : 'off')) {
        return { action: opts.action, skill: named, outcome: 'done', historyId: null, wrote: [], message: `${named} is already ${opts.action}.` };
      }
      return write(
        () => setSkill(session, { path: skill.path, on }),
        on ? `Turned ${named} on: Claude Code lists it again.` : `Turned ${named} off: Claude Code no longer lists it.`
      );
    }
    case 'edit': {
      const file = said.get('from');
      if (!file) throw new ConsoleUsageError(`Give the new SKILL.md as a file: ${line} from <path>`);
      const text = await deps.readText(file);
      if (text.trim() === '') throw new ConsoleUsageError(`${file} is empty. Give the whole new SKILL.md.`);
      // `path`, as the page sends it: the server writes a linked skill's real file itself
      // (`skillEditPath`), and `path` names one skill where a shared `realPath` can name several.
      return write(() => editSkill(session, { path: skill.path, text }), `Saved ${named}'s SKILL.md.`);
    }
    case 'move': {
      const place = said.get('to');
      if (!place) throw new ConsoleUsageError(`Say where it goes: ${line} to everywhere|<project>`);
      const to = projectOf(repos, place);
      return write(
        () => moveSkill(session, { path: skill.path, repoId: to }),
        `Moved ${named} to ${to === null ? 'All projects' : repoName(to)}.`
      );
    }
    case 'rm':
      return write(() => removeSkill(session, { path: skill.path }), `Removed ${named}. Its folder is kept for Undo.`);
  }
}

/** `harbor skills new`: there is no skill to look up yet. */
async function runNewSkill(opts: SkillsOptions, deps: SkillsDeps): Promise<SkillsResult> {
  const name = (opts.args[0] ?? '').trim();
  const line = `harbor skills new ${name || '<name>'}`;
  const file = takeWords(opts.args, ['from']).said.get('from');
  if (name !== '' && (name.length > 64 || !SKILL_NAME.test(name))) {
    throw new ConsoleUsageError(`"${name}" is not a skill name. Use lowercase letters, digits and single hyphens, like release-notes.`);
  }
  if (name === '' || !file) throw new ConsoleUsageError(`${line} from <SKILL.md> [--project <name>]`);
  const given = splitSkillFile(await deps.readText(file));
  const description = (given.description ?? '').trim();
  if (description === '') {
    throw new ConsoleUsageError(`Say when an agent should use it: start ${file} with a description: line between --- lines.`);
  }
  if (!opts.yes && !opts.interactive) {
    throw new ConsoleUsageError(`This changes files on this computer, and there is no terminal to ask in. To go ahead: ${line} --yes`);
  }
  const session = await deps.session(opts.endpoints);
  const repos = (await summary(session)).repos ?? [];
  const repoId = opts.project === undefined ? null : projectOf(repos, opts.project);
  const where = repoId === null ? 'All projects' : (repos.find((r) => r.id === repoId)?.name ?? repoId);
  const answer = await createSkill(session, { name, description, body: given.body, repoId });
  return {
    action: 'new',
    skill: name,
    ...(await finishWrite(answer, (id, body) => reportEdit(session, id, body), opts, deps, `Added the skill ${name} to ${where}.`)),
  };
}

function usesWord(uses30: number | null): string {
  if (uses30 === null) return 'not measured';
  if (uses30 === 0) return 'unused';
  return plural(uses30, 'use');
}

function renderRow(row: SkillRow, width: number): string {
  const who = row.agents.map((a) => AGENT_NAME[a]).join(', ');
  const state = row.state === 'on' ? '' : `  ${row.state}`;
  return `  ${printable(row.name).padEnd(width)}  ${who}  ${usesWord(row.uses30)}${state}`;
}

export function renderSkills(result: SkillsResult): string {
  switch (result.action) {
    case 'list': {
      const { counts, groups } = result;
      if (groups.length === 0) return 'Harbor found no skills. Scan this computer first: harbor knowledge --send';
      const head = [
        `${plural(counts.installed, 'skill')} you installed`,
        counts.plugins > 0 ? `${plural(counts.plugins, 'plugin')} (${plural(counts.pluginSkills, 'skill')} inside)` : null,
        counts.builtIn > 0 ? `${count(counts.builtIn)} built in` : null,
      ]
        .filter((part): part is string => part !== null)
        .join(' · ');
      const lines = [head];
      for (const group of groups) {
        lines.push('', group.label);
        if (!result.all && group.key === 'plugins') {
          const byPlugin = new Map<string, SkillRow[]>();
          for (const row of group.skills) byPlugin.set(row.plugin ?? '', [...(byPlugin.get(row.plugin ?? '') ?? []), row]);
          for (const [plugin, rows] of byPlugin) {
            const on = rows.some((r) => r.state !== 'off');
            lines.push(`  ${printable(plugin.split('@')[0] ?? plugin)} (${plural(rows.length, 'skill')})${on ? '' : '  off'}`);
          }
          continue;
        }
        if (!result.all && group.key === 'built-in') {
          const agents = [...new Set(group.skills.flatMap((r) => r.agents))].map((a) => AGENT_NAME[a]);
          lines.push(`  ${plural(group.skills.length, 'skill')} that ship with ${agents.join(', ')}`);
          continue;
        }
        const width = Math.min(32, Math.max(...group.skills.map((r) => printable(r.name).length)));
        for (const row of group.skills) lines.push(renderRow(row, width));
      }
      lines.push('', 'See one: harbor skills show <name>   Plugin and built-in skills: --all   Plugins on or off: harbor plugins');
      return lines.join('\n');
    }
    case 'show': {
      const { skill } = result;
      return [
        printable(skill.name),
        ...(skill.description === null ? [] : [printable(skill.description)]),
        '',
        `Where:  ${printable(result.where)}`,
        `Used by: ${skill.agents.map((a) => AGENT_NAME[a]).join(', ')}  (${usesWord(skill.uses30)} in 30 days)`,
        `Claude Code: ${skill.state}`,
        `File:   ${printable(skill.path)}`,
        ...(result.realPath === null ? [] : [`        a link to ${printable(result.realPath)}`]),
        ...(result.locked === null ? [] : ['', printable(result.locked)]),
        ...(result.text === null ? [] : ['', '----- SKILL.md -----', printableLines(result.text.trimEnd())]),
      ].join('\n');
    }
    default: {
      const files = result.wrote.map((path) => `  ${printable(path)}`);
      return [printable(result.message), ...(files.length === 0 ? [] : ['Changed:', ...files])].join('\n');
    }
  }
}

export function skillsExitCode(result: SkillsResult): number {
  return 'outcome' in result && result.outcome === 'failed' ? 1 : 0;
}
