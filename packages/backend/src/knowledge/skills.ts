/**
 * Skills as the Skills screen reads them, where a Claude Code skill's on/off
 * setting (`skillOverrides`) is written, and what the stored snapshot does
 * when a skill's folder is made, edited, moved or taken away. The skills card
 * in `checks.ts` and the Skills screen's switch share these, so both write
 * the same file for the same skill.
 */
import { createHash } from 'node:crypto';

import type {
  AgentId,
  Change,
  KnowledgeItem,
  KnowledgeSnapshot,
  SkillUse,
  SkillView,
} from './contract';
import { fileItemId } from './writes';

/**
 * The settings file a skill's override goes in, from its SKILL.md: the
 * user's `~/.claude/settings.json` (Claude Code reads `skillOverrides` there;
 * checked in a scratch home) or the project's `.claude/settings.local.json`,
 * which is personal and not committed. Null when the path is not a skills folder.
 */
export function settingsFileOf(skill: SkillUse): string | null {
  const at = skill.path.lastIndexOf('/.claude/skills/');
  if (at < 0) return null;
  const file =
    skill.source === 'user' ? 'settings.json' : 'settings.local.json';
  return `${skill.path.slice(0, at)}/.claude/${file}`;
}

/**
 * Why Harbor cannot turn this skill on or off, in words for the person; null
 * when it can. Only Claude Code has `skillOverrides`, it ignores them for a
 * plugin's skills (checked in a scratch home with every key form), and a
 * built-in skill ships with the agent.
 */
export function skillLocked(skill: SkillUse): string | null {
  if (skill.source === 'built-in') {
    return 'This skill is built into the agent, so it cannot be turned off.';
  }
  if (skill.agent !== 'claude') {
    return 'Harbor can turn skills on and off for Claude Code only.';
  }
  if (skill.source === 'plugin') {
    return "Claude Code turns a plugin's skills on and off with the plugin. Turn the plugin off in Claude Code.";
  }
  if (settingsFileOf(skill) === null) {
    return 'This skill is not in a .claude/skills folder, so Harbor does not know which settings file turns it off.';
  }
  return null;
}

/**
 * Every skill each agent lists, with its one-line description: from the
 * scan's item for it ("name: description"), else from the frontmatter of
 * its SKILL.md (a plugin's skill has no item). Built-in skills have no file,
 * so no description.
 */
export function skillViews(snapshot: KnowledgeSnapshot): SkillView[] {
  const texts = new Map(
    snapshot.items
      .filter((i) => i.source.kind === 'skill')
      .map((i) => [i.source.path, i.text])
  );
  const files = skillTexts(snapshot);
  return (snapshot.skills ?? []).map((skill) => {
    const text =
      files.get(skill.path) ??
      (skill.realPath ? files.get(skill.realPath) : undefined);
    return {
      ...skill,
      description:
        descriptionOf(skill.name, texts.get(skill.path)) ??
        fileDescriptionOf(files.get(skill.path)),
      readOnly: skillReadOnly(skill),
      folderLocked: skillFolderLocked(skill),
      ...(text === undefined ? {} : { version: versionOf(text) }),
    };
  });
}

/**
 * Which version of a SKILL.md this is: a short hash of its text, so copies
 * of one skill in several places can be told apart, or seen to be the same.
 */
export function versionOf(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

/**
 * The `description` in a SKILL.md's frontmatter, on one line, a folded
 * (`>`) or literal (`|`) block joined; null when it has none.
 */
function fileDescriptionOf(text: string | undefined): string | null {
  if (text === undefined) return null;
  let value = frontmatterOf(text).description;
  if (/^[>|][-+]?$/.test(value)) {
    const lines = text.trimStart().split('\n');
    const at = lines.findIndex((l) => /^description:/.test(l));
    const block: string[] = [];
    for (const line of lines.slice(at + 1)) {
      if (!/^\s+\S/.test(line)) break;
      block.push(line.trim());
    }
    value = block.join(' ');
  }
  const line = value.replace(/\s+/g, ' ').trim();
  return line === '' ? null : line;
}

function descriptionOf(name: string, text: string | undefined): string | null {
  if (text === undefined) return null;
  const prefix = `${name}:`;
  const rest = text.startsWith(prefix) ? text.slice(prefix.length) : text;
  const trimmed = rest.trim();
  return trimmed === '' || trimmed === name ? null : trimmed;
}

/**
 * The stored snapshot follows a skill setting the app wrote (or put back), so
 * the switch shows it and the next change starts from what is on disk. Until
 * the next scan reads the file again, this is the only record of it.
 */
export function setSkillOverrides(
  snapshot: KnowledgeSnapshot,
  changes: readonly Change[]
): boolean {
  let moved = false;
  for (const change of changes) {
    if (change.type !== 'skill-setting') continue;
    for (const skill of snapshot.skills ?? []) {
      if (
        skill.agent === 'claude' &&
        skill.name === change.skill &&
        settingsFileOf(skill) === change.path
      ) {
        skill.override = change.value;
        moved = true;
      }
    }
  }
  return moved;
}

// ===== A skill's folder =====

/** Where a skill's folder sits: `<base>/.claude/skills/<name>/SKILL.md`. */
export interface SkillFolder {
  /** The home folder, or the project, the skills folder is in. */
  base: string;
  /** The folder's name. */
  name: string;
}

const SKILLS_DIR = '/.claude/skills/';

/** The folder form of a Claude Code skill's path, or null for any other path. */
export function skillFolderOf(path: string): SkillFolder | null {
  const at = path.lastIndexOf(SKILLS_DIR);
  if (at <= 0) return null;
  const rest = path.slice(at + SKILLS_DIR.length).split('/');
  const [name, file] = rest;
  if (
    rest.length !== 2 ||
    !name ||
    name.startsWith('.') ||
    file !== 'SKILL.md'
  ) {
    return null;
  }
  return { base: path.slice(0, at), name };
}

/** `<base>/.claude/skills/<name>/SKILL.md`. */
export function skillPathIn(base: string, name: string): string {
  return `${base}${SKILLS_DIR}${name}/SKILL.md`;
}

/**
 * Why Harbor cannot edit, move or remove this skill, in words for the
 * person; null when it can. The Skills screen shows the same words.
 */
export function skillReadOnly(skill: SkillUse): string | null {
  if (skill.source === 'built-in') {
    return 'This skill is built into the agent and has no file to change.';
  }
  if (skill.source === 'plugin') {
    return 'This skill comes with a plugin, which puts it back on every update. Change it in the plugin instead.';
  }
  if (skill.agent !== 'claude') {
    return 'Harbor can change Claude Code skills only, for now. Open the file to change it.';
  }
  if (skillFolderOf(skill.path) === null) {
    return 'This skill is not in its own folder under .claude/skills, so Harbor leaves it as it is. Open the file to change it.';
  }
  return null;
}

/**
 * Why Harbor will not move or remove this skill's folder, in words for the
 * person; null when it can. A skill reached through a link (`realPath`) is
 * shared: Harbor edits its SKILL.md where it really is, but moving the
 * folder would move or break the link, and the tool that made the link
 * (often `npx skills`) is the one to take it away.
 */
export function skillFolderLocked(skill: SkillUse): string | null {
  const readOnly = skillReadOnly(skill);
  if (readOnly !== null) return readOnly;
  if (skill.realPath === undefined) return null;
  const shared = skill.realPath.replace(/\/SKILL\.md$/, '');
  return `This skill is a link to ${shared}, which other agents can read too. Harbor saves edits to that file, but will not move or remove the link. Remove it with the tool that added it, such as npx skills.`;
}

/** The file a SKILL.md edit writes: the real one when the skill is reached through a link. */
export function skillEditPath(skill: SkillUse): string {
  return skill.realPath ?? skill.path;
}

/**
 * The home folder on this Mac, from what the scan saw there: a skill of
 * yours, or your global CLAUDE.md. Null when the scan saw neither.
 */
export function homeOf(snapshot: KnowledgeSnapshot): string | null {
  for (const skill of snapshot.skills ?? []) {
    if (skill.agent !== 'claude' || skill.source !== 'user') continue;
    const folder = skillFolderOf(skill.path);
    if (folder) return folder.base;
  }
  const suffix = '/.claude/CLAUDE.md';
  const global = snapshot.items.find(
    (i) =>
      i.source.kind === 'global-claude-md' && i.source.path.endsWith(suffix)
  );
  return global ? global.source.path.slice(0, -suffix.length) : null;
}

/** The whole SKILL.md of each skill the scan read, by path. */
export function skillTexts(snapshot: KnowledgeSnapshot): Map<string, string> {
  return new Map((snapshot.skillFiles ?? []).map((f) => [f.path, f.text]));
}

/**
 * A description as one line of YAML that Claude Code and the scanner both
 * read back as written: plain when it can be, else in single quotes (which
 * need no escapes but for a quote of their own), else in double quotes.
 */
function yamlLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  const plain = /^[A-Za-z0-9(]/.test(line) && !/: |\s#|:$|["'`]$/.test(line);
  if (plain) return line;
  return line.includes("'") ? JSON.stringify(line) : `'${line}'`;
}

/** A new SKILL.md: the frontmatter Claude Code reads, then the body. */
export function skillText(
  name: string,
  description: string,
  body: string
): string {
  const rest = body.trim();
  const head = `---\nname: ${name}\ndescription: ${yamlLine(description)}\n---\n`;
  return rest === '' ? head : `${head}\n${rest}\n`;
}

/**
 * One frontmatter value as YAML reads it, the same way as the CLI's
 * `readFrontmatter`. A double-quoted value has its escapes read (`yamlLine`
 * writes `"it's \"x\""` for a description holding both quotes); a single-quoted
 * one turns `''` back into `'`. Anything else has its outer quotes dropped.
 */
function unquoted(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // A YAML escape JSON lacks (`\x41`): read it as before, quotes dropped.
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value.replace(/^["']|["']$/g, '');
}

/**
 * The name and description in a SKILL.md's frontmatter, read the way the
 * scanner reads them: one line each, quoted values unquoted.
 */
export function frontmatterOf(text: string): {
  name: string;
  description: string;
} {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('---')) return { name: '', description: '' };
  const end = trimmed.indexOf('\n---', 3);
  const block = end === -1 ? trimmed : trimmed.slice(0, end);
  const scalar = (key: string): string =>
    unquoted(new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(block)?.[1] ?? '');
  return { name: scalar('name'), description: scalar('description') };
}

/** The project whose skills folder holds `path`; null for Everywhere. */
function repoOfSkill(snapshot: KnowledgeSnapshot, path: string): string | null {
  const folder = skillFolderOf(path);
  if (!folder) return null;
  return snapshot.repos.find((r) => r.path === folder.base)?.id ?? null;
}

/** The skill item a scan would make from this SKILL.md. */
function skillItem(
  snapshot: KnowledgeSnapshot,
  path: string,
  text: string,
  like: KnowledgeItem | undefined
): { item: KnowledgeItem; name: string; description: string } {
  const folder = skillFolderOf(path);
  const front = frontmatterOf(text);
  const name = front.name || folder?.name || 'skill';
  const line = (
    front.description === '' ? name : `${name}: ${front.description}`
  )
    .trim()
    .replace(/\s+/g, ' ');
  const loadedBy: AgentId[] = snapshot.agents.includes('claude')
    ? ['claude']
    : [];
  return {
    name,
    description: front.description,
    item: {
      ...(like ?? { loadedBy, heading: null }),
      id: fileItemId(path, line),
      text: line,
      source: { kind: 'skill', path, line: null },
      repoId: repoOfSkill(snapshot, path),
      writtenAt: new Date().toISOString(),
    },
  };
}

/** About what a skill's row in the agent's skill list costs. */
function rowTokens(name: string, description: string): number {
  return Math.ceil((name.length + description.length + 4) / 4);
}

/**
 * The stored snapshot after the app made, edited, moved or took away skill
 * folders, so the Skills screen shows it before the next scan reads them.
 * Returns whether anything changed.
 */
export function afterSkillWrite(
  snapshot: KnowledgeSnapshot,
  changes: readonly Change[]
): boolean {
  let moved = false;
  const files = new Map(
    (snapshot.skillFiles ?? []).map((f) => [f.path, { ...f }])
  );
  const skills = snapshot.skills ?? [];
  const write = (path: string, text: string): void => {
    files.set(path, { path, text });
    const old = snapshot.items.find(
      (i) => i.source.kind === 'skill' && i.source.path === path
    );
    const { item, name, description } = skillItem(snapshot, path, text, old);
    snapshot.items = old
      ? snapshot.items.map((i) => (i === old ? item : i))
      : [...snapshot.items, item];
    const row = skills.find((s) => s.agent === 'claude' && s.path === path);
    if (row) {
      row.name = name;
      row.tokens = rowTokens(name, description);
      return;
    }
    const repoId = repoOfSkill(snapshot, path);
    const measured = skills.some(
      (s) => s.agent === 'claude' && s.uses30 !== null
    );
    skills.push({
      agent: 'claude',
      name,
      source: repoId === null ? 'user' : 'project',
      path,
      plugin: null,
      repoId,
      tokens: rowTokens(name, description),
      uses30: measured ? 0 : null,
      override: null,
    });
  };
  for (const change of changes) {
    if (change.type === 'file-edit') {
      // The file edited may be read through links: every row that reads it gets the new text.
      const readers = skills.filter(
        (s) =>
          (s.path === change.path || s.realPath === change.path) &&
          files.has(s.path)
      );
      for (const row of readers) {
        if (row.agent === 'claude') write(row.path, change.after);
        else files.set(row.path, { path: row.path, text: change.after });
      }
      // A SKILL.md no row lists (yet): as before, its own text only.
      if (readers.length === 0 && files.has(change.path)) {
        write(change.path, change.after);
      }
      moved ||= readers.length > 0 || files.has(change.path);
    } else if (change.type === 'skill-create') {
      write(change.path, change.text);
      moved = true;
    } else if (change.type === 'skill-remove') {
      files.delete(change.path);
      snapshot.items = snapshot.items.filter(
        (i) => !(i.source.kind === 'skill' && i.source.path === change.path)
      );
      const left = skills.filter(
        (s) => !(s.agent === 'claude' && s.path === change.path)
      );
      skills.splice(0, skills.length, ...left);
      moved = true;
    } else if (change.type === 'skill-move') {
      const text = files.get(change.path)?.text;
      files.delete(change.path);
      if (text !== undefined) files.set(change.to, { path: change.to, text });
      const repoId = repoOfSkill(snapshot, change.to);
      snapshot.items = snapshot.items.map((i) =>
        i.source.kind === 'skill' && i.source.path === change.path
          ? {
              ...i,
              id: fileItemId(change.to, i.text),
              source: { ...i.source, path: change.to },
              repoId,
            }
          : i
      );
      for (const row of skills) {
        if (row.agent !== 'claude' || row.path !== change.path) continue;
        row.path = change.to;
        row.repoId = repoId;
        row.source = repoId === null ? 'user' : 'project';
        // A skill's setting lives in its place's settings file: a new place starts with none.
        row.override = null;
      }
      moved = true;
    }
  }
  snapshot.skills = skills;
  snapshot.skillFiles = [...files.values()];
  return moved;
}
