// `harbor howtos`: the How-tos page in the terminal. List, read one with its
// versions, revert to a version, archive.
//
// `revert` is non-destructive: the server copies the chosen version into a
// new live one, so the version it displaces can be restored the same way.

import { listSpaces } from '../api.js';
import { archiveHowTo, getHowTo, listHowTos, revertHowTo, signedInSession, type HowToDetail } from '../console-api.js';
import { age, capped, ConsoleUsageError, findById, oneLine, plural, shortId, spaceLabel } from '../console-format.js';
import { confirmed } from '../console-prompt.js';
import type { Endpoints } from '../endpoints.js';
import { printable, printableLines } from '../printable.js';
import type { SpacePromptIo } from '../space-choice.js';

export const HOWTOS_ACTIONS = ['list', 'show', 'revert', 'archive'] as const;
export type HowTosAction = (typeof HOWTOS_ACTIONS)[number];

export const HOWTOS_USAGE = [
  'harbor howtos                        list them, newest change first',
  'harbor howtos show <id>              read one, with its versions',
  'harbor howtos revert <id> <version>  put an earlier version back',
  'harbor howtos archive <id>           agents stop getting it',
].join('\n');

export interface HowTosOptions {
  readonly endpoints: Endpoints;
  readonly action: HowTosAction;
  readonly args: readonly string[];
  readonly interactive: boolean;
  readonly yes: boolean;
  readonly io?: SpacePromptIo;
}

export interface HowToLine {
  readonly id: string;
  readonly shortId: string;
  readonly title: string;
  readonly space: string;
  readonly version: number;
  readonly opened: number;
  readonly waiting: boolean;
  readonly heldEdits: number;
  readonly changed: string;
}

export interface HowTosResult {
  readonly action: HowTosAction;
  readonly rows: readonly HowToLine[];
  /** `show`: the page itself. */
  readonly page: (HowToDetail & { readonly space: string }) | null;
  readonly done: string | null;
}

export async function runHowTos(opts: HowTosOptions): Promise<HowTosResult> {
  const session = await signedInSession(opts.endpoints);
  const [rows, spaces] = await Promise.all([
    listHowTos(session),
    listSpaces(session.apiUrl, session.token, session.workspaceId),
  ]);
  const base = { action: opts.action, rows: [], page: null, done: null };
  const pick = (id: string | undefined, usage: string) => {
    if (!id) throw new ConsoleUsageError(usage);
    return findById(rows, id, 'how-to', 'harbor howtos');
  };

  switch (opts.action) {
    case 'list':
      return {
        ...base,
        rows: [...rows]
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .map((h) => ({
            id: h.id,
            shortId: shortId(h.id),
            title: h.title,
            space: spaceLabel(h.spaceId, spaces),
            version: h.version,
            opened: h.openCount,
            waiting: h.status === 'PENDING',
            heldEdits: h.heldCount,
            changed: age(h.updatedAt),
          })),
      };
    case 'show': {
      const row = pick(opts.args[0], 'harbor howtos show <id>');
      const page = await getHowTo(session, row.id);
      return { ...base, page: { ...page, space: spaceLabel(page.spaceId, spaces) } };
    }
    case 'revert': {
      const usage = 'harbor howtos revert <id> <version>';
      const row = pick(opts.args[0], usage);
      const version = Number((opts.args[1] ?? '').replace(/^v/i, ''));
      if (!Number.isInteger(version) || version < 1) throw new ConsoleUsageError(usage);
      const page = await revertHowTo(session, row.id, version);
      return {
        ...base,
        done: `Put version ${version} of "${row.title}" back, as version ${page.version}. Agents get it from their next session.`,
      };
    }
    case 'archive': {
      const row = pick(opts.args[0], 'harbor howtos archive <id>');
      const go = await confirmed(
        opts,
        `Archive "${printable(row.title)}"? Agents stop getting it, and there is no command to bring it back.`,
        `harbor howtos archive ${shortId(row.id)}`
      );
      if (!go) return { ...base, done: `Kept "${row.title}".` };
      await archiveHowTo(session, row.id);
      return { ...base, done: `Archived "${row.title}". Agents stop getting it.` };
    }
  }
}

export function renderHowTos(result: HowTosResult, options: { readonly all?: boolean } = {}): string {
  if (result.done !== null) return printable(result.done);
  if (result.page !== null) return renderPage(result.page);
  if (result.rows.length === 0) return 'No how-tos yet. Agents save one when a job takes real work to figure out.';
  const { shown, more } = capped(result.rows, options.all === true, 'Read one: harbor howtos show <id>');
  const spaceWidth = Math.min(16, Math.max(...shown.map((r) => r.space.length)));
  const lines = shown.map((r) => {
    const notes = [r.waiting ? 'waiting for review' : null, r.heldEdits > 0 ? `${plural(r.heldEdits, 'edit')} waiting` : null]
      .filter(Boolean)
      .join(', ');
    return `  ${r.shortId}  ${oneLine(r.space, 16).padEnd(spaceWidth)}  v${String(r.version).padEnd(3)} ${oneLine(r.title, 56)}${notes ? `  (${notes})` : ''}`;
  });
  return [
    `${plural(result.rows.length, 'how-to')}.`,
    '',
    ...lines,
    ...(more === null ? [] : [more]),
    '',
    'Read one:  harbor howtos show <id>',
  ].join('\n');
}

function renderPage(page: HowToDetail & { readonly space: string }): string {
  const versions = page.revisions.map((r) => {
    const who = r.authorKind === 'AGENT' ? 'an agent' : (r.author?.name ?? 'a person');
    const state = r.version === page.version ? 'live' : r.status === 'LIVE' ? '' : r.status.toLowerCase();
    const note = [state, r.revertOf !== null ? `puts back v${r.revertOf}` : null].filter(Boolean).join(', ');
    return `  v${r.version}  ${age(r.createdAt)}  by ${oneLine(who, 40)}${note ? `  (${note})` : ''}`;
  });
  return [
    printable(page.title),
    `${page.space === 'all Spaces' ? 'All Spaces' : `Space "${page.space}"`}  ·  version ${page.version}  ·  opened ${plural(page.openCount, 'time')}`,
    page.whenToUse ? `When: ${printable(page.whenToUse)}` : null,
    '',
    printableLines(page.body),
    '',
    'Versions:',
    ...versions,
    '',
    `Put one back:  harbor howtos revert ${shortId(page.id)} <version>`,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');
}
