// `harbor rules`: what agents get, the Knowledge page's rules and memories, in
// the terminal. List, search, add, edit, archive and restore.
//
// `rm` archives, it never deletes: an archived row stops reaching agents and
// `restore` brings it back, as the Knowledge page's Archive does.

import { listSpaces } from '../api.js';
import {
  addRule,
  archiveKnowledge,
  editKnowledge,
  listKnowledge,
  rescopeKnowledge,
  setKnowledgeStatus,
  signedInSession,
  type KnowledgeRow,
} from '../console-api.js';
import { capped, count, findById, findSpaceByName, LIST_LIMIT, oneLine, plural, shortId, spaceLabel } from '../console-format.js';
import type { Endpoints } from '../endpoints.js';
import { printable } from '../printable.js';

export const RULES_ACTIONS = ['list', 'search', 'add', 'edit', 'rm', 'restore', 'move'] as const;
export type RulesAction = (typeof RULES_ACTIONS)[number];

export interface RulesOptions {
  readonly endpoints: Endpoints;
  readonly action: RulesAction;
  /** The words after the action: search words, the new text, an id and its text. */
  readonly args: readonly string[];
  /** `--space`: where `add` puts the rule, or the one Space `list` shows. */
  readonly space?: string;
  /** `list --archived`. */
  readonly archived: boolean;
}

export interface RuleLine {
  readonly id: string;
  readonly shortId: string;
  readonly kind: 'rule' | 'memory';
  readonly space: string;
  readonly text: string;
}

export interface RulesResult {
  readonly action: RulesAction;
  readonly rows: readonly RuleLine[];
  /** What `add`, `edit`, `rm` and `restore` did, in a sentence. */
  readonly done: string | null;
  readonly archived: boolean;
  readonly query: string | null;
}

export class RulesUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RulesUsageError';
  }
}

export const RULES_USAGE = [
  'harbor rules                         list what agents get, newest 30 (--all for every one)',
  'harbor rules --archived              list what was archived',
  'harbor rules search <words>',
  'harbor rules add "<text>" [--space <Space>]',
  'harbor rules edit <id> "<new text>"',
  'harbor rules rm <id>                 archive it; agents stop getting it',
  'harbor rules restore <id>',
  'harbor rules move <id> [<id> ...] to <Space>|everywhere   the Spaces it reaches, as the Library\'s Change Space',
  'Rules in your agents\' files (CLAUDE.md, AGENTS.md): harbor instructions',
].join('\n');

export async function runRules(opts: RulesOptions): Promise<RulesResult> {
  const session = await signedInSession(opts.endpoints);
  const spaces = await listSpaces(session.apiUrl, session.token, session.workspaceId);
  const line = (row: KnowledgeRow): RuleLine => ({
    id: row.id,
    shortId: shortId(row.id),
    kind: row.kind,
    space: spaceLabel(row.spaceId, spaces),
    text: row.text,
  });
  const base = { action: opts.action, archived: opts.archived, query: null, done: null };
  const wantedSpace = opts.space === undefined ? null : findSpaceByName(spaces, opts.space);
  if (opts.space !== undefined && wantedSpace === null) {
    throw new RulesUsageError(
      `No Space named "${opts.space}". Your Spaces: ${spaces.map((p) => p.name).join(', ') || '(none)'}`
    );
  }

  switch (opts.action) {
    case 'list':
    case 'search': {
      const rows = await listKnowledge(session, opts.archived ? 'ARCHIVED' : 'ACTIVE');
      const words = opts.action === 'search' ? opts.args.join(' ').toLowerCase().split(/\s+/).filter(Boolean) : [];
      if (opts.action === 'search' && words.length === 0) throw new RulesUsageError('harbor rules search <words>');
      const shown = rows
        .filter((r) => wantedSpace === null || r.spaceId === wantedSpace.id)
        .filter((r) => words.every((w) => r.text.toLowerCase().includes(w)));
      return { ...base, rows: shown.map(line), query: words.length > 0 ? words.join(' ') : null };
    }
    case 'add': {
      const text = opts.args.join(' ').trim();
      if (text === '') throw new RulesUsageError('harbor rules add "<text>" [--space <Space>]');
      const row = await addRule(session, text, wantedSpace);
      const where = wantedSpace ? `Space "${wantedSpace.name}"` : 'all Spaces';
      return { ...base, rows: [line(row)], done: `Added ${shortId(row.id)} to ${where}. Agents get it from their next session.` };
    }
    case 'edit': {
      const [id, ...words] = opts.args;
      const text = words.join(' ').trim();
      if (!id || text === '') throw new RulesUsageError('harbor rules edit <id> "<new text>"');
      const row = findById(await listKnowledge(session, 'ACTIVE'), id, 'live rule', 'harbor rules');
      await editKnowledge(session, row, text);
      return { ...base, rows: [line({ ...row, text })], done: `Changed ${shortId(row.id)}.` };
    }
    case 'rm':
    case 'restore': {
      const [id] = opts.args;
      if (!id) throw new RulesUsageError(`harbor rules ${opts.action} <id>`);
      const from = opts.action === 'rm' ? 'ACTIVE' : 'ARCHIVED';
      const row = findById(
        await listKnowledge(session, from),
        id,
        opts.action === 'rm' ? 'live rule' : 'archived rule',
        opts.action === 'rm' ? 'harbor rules' : 'harbor rules --archived'
      );
      // Archive through the route the page's Archive uses; restore is the status it had.
      if (opts.action === 'rm') await archiveKnowledge(session, row);
      else await setKnowledgeStatus(session, row, 'ACTIVE');
      return {
        ...base,
        rows: [line(row)],
        done:
          opts.action === 'rm'
            ? `Archived ${shortId(row.id)}. Agents stop getting it. Undo: harbor rules restore ${shortId(row.id)}`
            : `Restored ${shortId(row.id)}. Agents get it again from their next session.`,
      };
    }
    case 'move': {
      const usage = 'harbor rules move <id> [<id> ...] to <Space>|everywhere';
      const at = opts.args.lastIndexOf('to');
      const ids = at === -1 ? [] : opts.args.slice(0, at);
      const where = at === -1 ? '' : opts.args.slice(at + 1).join(' ').trim();
      if (ids.length === 0 || where === '') throw new RulesUsageError(usage);
      const live = await listKnowledge(session, 'ACTIVE');
      const rows = [...new Map(ids.map((id) => findById(live, id, 'live rule', 'harbor rules')).map((r) => [r.id, r])).values()];
      const everywhere = ['everywhere', 'all', 'all spaces'].includes(where.toLowerCase());
      const space = everywhere ? null : findSpaceByName(spaces, where);
      if (!everywhere && space === null) {
        throw new RulesUsageError(`No Space named "${where}". Your Spaces: ${spaces.map((p) => p.name).join(', ') || '(none)'}, or everywhere`);
      }
      const { rescoped } = await rescopeKnowledge(session, rows, space);
      const named = space === null ? 'every Space' : `Space "${space.name}"`;
      const already = rows.length - rescoped;
      return {
        ...base,
        rows: rows.map((r) => line({ ...r, spaceId: space?.id ?? null })),
        done:
          rescoped === 0
            ? `Nothing to move: ${rows.length === 1 ? 'it already reaches' : 'they already reach'} ${named}.`
            : `Moved ${plural(rescoped, 'rule')} to ${named}.${already > 0 ? ` ${count(already)} already there.` : ''} Agents get it there from their next session.`,
      };
    }
  }
}

/** `--all`: print every row, not the newest {@link LIST_LIMIT}. */
export interface RenderListOptions {
  readonly all?: boolean;
}

/** "General 900, shop 304", biggest first, when the list spans Spaces. */
function perSpace(rows: readonly RuleLine[]): string | null {
  const bySpace = new Map<string, number>();
  for (const r of rows) bySpace.set(r.space, (bySpace.get(r.space) ?? 0) + 1);
  if (bySpace.size < 2) return null;
  return [...bySpace]
    .sort((a, b) => b[1] - a[1])
    .map(([space, n]) => `${oneLine(space, 16)} ${count(n)}`)
    .join(', ');
}

export function renderRules(result: RulesResult, options: RenderListOptions = {}): string {
  if (result.done !== null) {
    const row = result.rows[0];
    // Names in it are the server's or typed, so it is printed clean.
    return row ? `${printable(result.done)}\n  ${oneLine(row.text)}` : printable(result.done);
  }
  if (result.rows.length === 0) {
    if (result.query !== null) return `Nothing matches "${printable(result.query)}".`;
    return result.archived ? 'Nothing is archived.' : 'No rules yet. Add one: harbor rules add "<text>"';
  }
  const rules = result.rows.filter((r) => r.kind === 'rule').length;
  const memories = result.rows.length - rules;
  const counts = [rules > 0 ? plural(rules, 'rule') : null, memories > 0 ? plural(memories, 'memory', 'memories') : null]
    .filter(Boolean)
    .join(' and ');
  const head = result.query !== null ? `${counts} match "${printable(result.query)}".` : `${counts} ${result.archived ? 'archived' : 'live'}.`;
  const spaces = perSpace(result.rows);
  const { shown, more } = capped(
    result.rows,
    options.all === true,
    result.query !== null ? 'Add words to narrow it' : 'Narrow it: harbor rules search <words>, or --space <Space>'
  );
  const spaceWidth = Math.min(16, Math.max(...shown.map((r) => r.space.length)));
  const lines = shown.map(
    (r) => `  ${r.shortId}  ${oneLine(r.space, 16).padEnd(spaceWidth)}  ${r.kind === 'memory' ? '(memory) ' : ''}${oneLine(r.text, 64)}`
  );
  return [
    spaces === null ? head : `${head}  ${spaces}.`,
    ...(more === null ? [] : [`Newest ${LIST_LIMIT} first.`]),
    '',
    ...lines,
    ...(more === null ? [] : [more]),
    '',
    'Change one:  harbor rules edit <id> "<text>"   Archive:  harbor rules rm <id>',
  ].join('\n');
}
