// The text of the confirm sheet: every file first, then the diff.
//
// The list of files is never cut, so nothing can be approved unseen. Only the
// diff below it is cut to fit the sheet; when it is, the sheet offers "Show
// the full diff", which opens the whole of it in a read-only window.

import { join } from 'node:path';

import { createTwoFilesPatch } from 'diff';

import type { PlannedWrite } from './apply.js';
import { folderLine, type PlannedFolder } from './skill-folders.js';
import { settingLine, type PlannedSetting } from './skill-settings.js';
import { visible, visibleLine } from './visible.js';

/** A native sheet scrolls badly past this; the rest of the diff is summed up in one line. */
const MAX_DIFF_CHARS = 6000;

export interface ConfirmText {
  /** The sheet's detail: the file list, then the diff, cut if long. */
  readonly detail: string;
  /** The file list, then the whole diff. */
  readonly full: string;
  /** True when `detail` holds only part of the diff. */
  readonly cut: boolean;
}

/** A path as the sheet shows it: `~` for the home folder, every control or bidi character written out. */
function shortPath(path: string, home: string): string {
  return visible(home !== '' && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path);
}

/** Every file the step writes or deletes, one per line. */
function fileList(plan: readonly PlannedWrite[], home: string): string {
  const changed = plan.filter((write) => write.change.type === 'file-edit');
  const deleted = plan.filter((write) => write.change.type === 'file-delete');
  const created = plan.filter((write) => write.change.type === 'file-create');
  const section = (title: string, writes: readonly PlannedWrite[]): string[] =>
    writes.length === 0 ? [] : [title, ...writes.map((write) => `  ${shortPath(write.path, home)}`)];
  return [...section('Will make:', created), ...section('Will change:', changed), ...section('Will delete:', deleted)].join(
    '\n'
  );
}

/**
 * The line for files git cannot put back (the global files, memory notes,
 * Claude Code settings): Harbor's own copy is the way back. Null when every
 * file is in git.
 */
function outsideGitNote(plan: readonly PlannedWrite[], settings: readonly PlannedSetting[], home: string): string | null {
  const outside = [...new Set([...plan.filter((write) => !write.inGit).map((write) => write.path), ...settings.map((s) => s.path)])];
  const total = new Set([...plan.map((write) => write.path), ...settings.map((s) => s.path)]).size;
  if (outside.length === 0) return null;
  if (total === 1) return 'This file is not in git. Harbor keeps a copy so you can undo.';
  if (outside.length === total) return 'These files are not in git. Harbor keeps a copy of each so you can undo.';
  return `Not in git: ${outside.map((path) => shortPath(path, home)).join(', ')}. Harbor keeps a copy of each so you can undo.`;
}

/** One block per file: a unified diff for an edit, one line for a delete. */
function diffBlocks(plan: readonly PlannedWrite[], home: string): string {
  return plan
    .map((write) => {
      const name = shortPath(write.path, home);
      if (write.change.type === 'file-delete') {
        const lines = write.current.split('\n').length;
        return `Delete ${name} (${lines} line${lines === 1 ? '' : 's'}).`;
      }
      const patch =
        write.change.type === 'file-create'
          ? createTwoFilesPatch('/dev/null', name, '', write.change.text, '', '', { context: 2 })
          : createTwoFilesPatch(name, name, write.current, write.change.after, '', '', { context: 2 });
      // Drop the "Index:" and "===" header lines; keep ---, +++ and the hunks.
      // Each line shows its control and bidi characters written out, so a rule cannot
      // fake a line of the diff or reverse what it says.
      return patch
        .split('\n')
        .filter((line) => !line.startsWith('Index:') && !/^=+$/.test(line))
        .map(visibleLine)
        .join('\n')
        .trimEnd();
    })
    .join('\n\n');
}

/** A new skill's SKILL.md, shown whole as added lines. */
function newSkillBlocks(folders: readonly PlannedFolder[], home: string): string {
  return folders
    .flatMap((folder) => {
      if (folder.change.type !== 'skill-create') return [];
      const name = shortPath(join(folder.dir, 'SKILL.md'), home);
      const patch = createTwoFilesPatch('/dev/null', name, '', folder.change.text, '', '', { context: 2 });
      return [
        patch
          .split('\n')
          .filter((line) => !line.startsWith('Index:') && !/^=+$/.test(line))
          .map(visibleLine)
          .join('\n')
          .trimEnd(),
      ];
    })
    .join('\n\n');
}

export function describeWrites(
  plan: readonly PlannedWrite[],
  home: string,
  settings: readonly PlannedSetting[] = [],
  folders: readonly PlannedFolder[] = []
): ConfirmText {
  // Settings and skill folders are said in plain words and, like the file list, never cut.
  const words = [...folders.map((folder) => folderLine(folder, home)), ...settings.map((setting) => settingLine(setting, home))];
  const note = outsideGitNote(plan, settings, home);
  const files = [...words, ...(plan.length > 0 ? [fileList(plan, home)] : []), ...(note === null ? [] : ['', note])].join('\n');
  const diff = [diffBlocks(plan, home), newSkillBlocks(folders, home)].filter((block) => block !== '').join('\n\n');
  if (diff === '') return { detail: files, full: files, cut: false };
  const full = `${files}\n\n${diff}`;
  if (diff.length <= MAX_DIFF_CHARS) return { detail: full, full, cut: false };
  const head = diff.slice(0, MAX_DIFF_CHARS);
  const hidden = diff.slice(MAX_DIFF_CHARS).split('\n').length;
  const detail = `${files}\n\n${head.slice(0, head.lastIndexOf('\n'))}\n... and ${hidden} more lines. Choose Show the full diff to read them.`;
  return { detail, full, cut: true };
}

/** One skill folder change, asked in its own words. */
function folderQuestion(folder: PlannedFolder): string {
  switch (folder.change.type) {
    case 'skill-create':
      return 'Add this skill?';
    case 'skill-remove':
      return 'Remove this skill?';
    case 'skill-move':
      return 'Move this skill?';
  }
}

/** The sheet's question, one line. */
export function confirmQuestion(
  plan: readonly PlannedWrite[],
  settings: readonly PlannedSetting[] = [],
  folders: readonly PlannedFolder[] = []
): string {
  const total = plan.length + settings.length + folders.length;
  if (folders.length > 0) return total === 1 ? folderQuestion(folders[0]!) : `Make these ${total} changes?`;
  if (plan.length === 0) return settings.length === 1 ? 'Change this setting?' : `Change these ${settings.length} settings?`;
  if (settings.length > 0) return `Make these ${plan.length + settings.length} changes?`;
  if (plan.length === 1) {
    const only = plan[0]!;
    if (only.change.type === 'file-create') return 'Make this file?';
    return only.change.type === 'file-delete' ? 'Delete this file?' : 'Change this file?';
  }
  return `Change these ${plan.length} files?`;
}
