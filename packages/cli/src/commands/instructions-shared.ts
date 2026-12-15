// `harbor instructions shared` and `harbor instructions who`: the Graph page's
// copies pane and the Coverage page's grid, in the terminal.
//
// `shared` lists the CLAUDE.md files that repeat each other's lines and the
// rules written in three projects or more; `shared fix <n>` makes the same
// write the page's pane makes (`importWrite`, `everyProjectWrite`): the import
// line first and then the copies out, or the copies moved into Harbor for
// every project. `who` lists, per rules file and skill, which agents get it,
// keeping only the rows some agent misses.
//
// The sorting is the page's own, shared in knowledge/copies.ts and
// knowledge/reach.ts and pinned to the page by its parity test.

import { ConsoleUsageError, oneLine, plural } from '../console-format.js';
import type { Endpoints } from '../endpoints.js';
import { type AgentId, ITEM_BULK_MAX } from '../knowledge/contract.js';
import { importFixes, homePath, wideCopies, type ImportFix, type WideCopy } from '../knowledge/copies.js';
import { finishWrite, type WriteAsk, type WriteResult } from '../knowledge/item-write.js';
import {
  bulkItems,
  createItem,
  deleteItem,
  listItems,
  listSkills,
  relocateItems,
  reportEdit,
  summary,
} from '../knowledge/items-api.js';
import { resolveProject } from '../knowledge/project-filter.js';
import { differs, ruleFileRows, skillRowName, skillRows, HARBOR_ROW, type ReachRow } from '../knowledge/reach.js';
import { printable, printableLines } from '../printable.js';
import { systemInstructionsDeps, type InstructionsDeps } from './instructions.js';

export const SHARED_USAGE = [
  'harbor instructions shared                      rules files that repeat each other, and rules in 3+ projects',
  'harbor instructions shared fix <n> import       one CLAUDE.md reads the other; its copies of the lines go',
  'harbor instructions shared fix <n> everywhere   one rule in Harbor for every project, in place of its copies',
  'harbor instructions who [--project <name>]      which agents get each rules file and skill, where they differ',
].join('\n');

const AGENT_NAME: Record<AgentId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  gemini: 'Gemini',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};

/** One numbered entry of `shared`: an import between two files, or a rule in many projects. */
export type SharedEntry =
  | { readonly n: number; readonly fix: 'import'; readonly item: ImportFix }
  | { readonly n: number; readonly fix: 'everywhere'; readonly item: WideCopy };

export interface SharedOptions extends WriteAsk {
  readonly endpoints: Endpoints;
  /** `[]` lists; `['fix', '<n>', 'import'|'everywhere']` writes. */
  readonly args: readonly string[];
  readonly deps?: InstructionsDeps;
}

export type SharedResult =
  | { readonly action: 'shared'; readonly entries: readonly SharedEntry[]; readonly names: Readonly<Record<string, string>> }
  | ({ readonly action: 'shared-fix'; readonly entry: SharedEntry } & WriteResult);

/** Numbered as listed: the imports first, most shared lines first, then the rules in most projects. */
function entriesOf(fixes: readonly ImportFix[], wide: readonly WideCopy[]): SharedEntry[] {
  return [
    ...fixes.map((item, at): SharedEntry => ({ n: at + 1, fix: 'import', item })),
    ...wide.map((item, at): SharedEntry => ({ n: fixes.length + at + 1, fix: 'everywhere', item })),
  ];
}

export async function runShared(opts: SharedOptions): Promise<SharedResult> {
  const deps = opts.deps ?? systemInstructionsDeps();
  const session = await deps.session(opts.endpoints);
  const [items, scan] = await Promise.all([listItems(session), summary(session)]);
  const names = new Map((scan.repos ?? []).map((r) => [r.id, r.name]));
  const entries = entriesOf(importFixes(items, names), wideCopies(items));
  const [verb, number, how] = opts.args;
  if (verb === undefined) return { action: 'shared', entries, names: Object.fromEntries(names) };
  if (verb !== 'fix' || number === undefined) throw new ConsoleUsageError(SHARED_USAGE);
  const entry = entries.find((e) => String(e.n) === number);
  if (entry === undefined) {
    throw new ConsoleUsageError(
      entries.length === 0
        ? 'No rules are written in more than one place. Nothing to fix.'
        : `There is no ${number} on the list. See it with: harbor instructions shared`
    );
  }
  if (how !== undefined && how !== entry.fix) {
    throw new ConsoleUsageError(
      entry.fix === 'import'
        ? `${entry.n} is two files that share lines; its fix is: harbor instructions shared fix ${entry.n} import`
        : `${entry.n} is a rule in ${entry.item.projects.length} projects; its fix is: harbor instructions shared fix ${entry.n} everywhere`
    );
  }
  // Both fixes change rules files, so the diff is shown and asked about first.
  if (!opts.yes && !opts.interactive) {
    throw new ConsoleUsageError(
      `This changes files on this computer, and there is no terminal to ask in. To go ahead: harbor instructions shared fix ${entry.n} ${entry.fix} --yes`
    );
  }
  const report = (id: string, body: { ok: boolean; error?: string }): Promise<{ historyId: string | null }> =>
    reportEdit(session, id, body);
  const finish = (answer: Parameters<typeof finishWrite>[0], done: string): Promise<WriteResult> =>
    finishWrite(answer, report, opts, deps, done);

  if (entry.fix === 'everywhere') {
    const copy = entry.item;
    const answer = await relocateItems(session, { ids: copy.rows.map((r) => r.id), to: { kind: 'harbor', repoId: null } });
    const result = await finish(answer, `"${oneLine(copy.text, 60)}" is one rule in Harbor now, for every project; its ${copy.rows.length} copies are out of their files.`);
    return { action: 'shared-fix', entry, ...result };
  }

  // The page's `importWrite`: the import first, so the importer never goes without the rules, then
  // its copies of the shared lines out. Two changes, as the page sends them; History keeps both.
  const fix = entry.item;
  if (fix.shared.length > ITEM_BULK_MAX) {
    throw new ConsoleUsageError(`These files share ${fix.shared.length} lines, more than one change can take out (${ITEM_BULK_MAX}). Fix it in the app's Graph page.`);
  }
  const added = await finish(
    await createItem(session, { text: fix.line, target: { kind: 'file', path: fix.importer } }),
    `${homePath(fix.importer)} reads ${homePath(fix.keeper)} now.`
  );
  if (added.outcome !== 'done') return { action: 'shared-fix', entry, ...added };
  const ids = fix.shared.map((r) => r.id);
  const removedText = `Took its ${plural(ids.length, 'copied line')} out.`;
  const removed =
    ids.length === 1
      ? await finish(await deleteItem(session, ids[0]!), removedText)
      : await finish(await bulkItems(session, { ids, action: 'delete' }), removedText);
  const undo = [removed.historyId, added.historyId]
    .filter((id): id is string => id !== null)
    .map((id) => `harbor history undo ${id.slice(-6)}`)
    .join(', then ');
  const first = added.message.split(' Undo it:')[0] ?? added.message;
  const second = removed.message.split(' Undo it:')[0] ?? removed.message;
  return {
    action: 'shared-fix',
    entry,
    outcome: removed.outcome,
    historyId: removed.historyId ?? added.historyId,
    wrote: [...new Set([...added.wrote, ...removed.wrote])],
    message:
      removed.outcome === 'done'
        ? `${first} ${second}${undo === '' ? '' : ` Undo both: ${undo}`}`
        : `${first} The copies were not taken out: ${second}`,
  };
}

export function renderShared(result: SharedResult): string {
  if (result.action === 'shared-fix') return printable(result.message);
  if (result.entries.length === 0) return 'No rules are written in more than one place.';
  // Paths, place names and rule lines come from the person's files: each is
  // flattened to one line where it is used, so a newline in one cannot add a line.
  const name = (id: string): string => (id === 'everywhere' ? 'All projects' : printable(result.names[id] ?? id));
  const path = (file: string): string => printable(homePath(file));
  const lines: string[] = [];
  const imports = result.entries.filter((e) => e.fix === 'import');
  const wide = result.entries.filter((e) => e.fix === 'everywhere');
  if (imports.length > 0) {
    lines.push('Rules files that repeat each other:');
    for (const e of imports) {
      if (e.fix !== 'import') continue;
      const f = e.item;
      lines.push(
        `  ${e.n}. ${path(f.importer)} (${name(f.importerPlace)}) repeats ${plural(f.shared.length, 'line')} of ${path(f.keeper)} (${name(f.keeperPlace)})`,
        `     Fix: it drops them and reads the other with "${printable(f.line)}"${f.gained > 0 ? `, gaining ${plural(f.gained, 'line')} it did not have` : ''}.`,
        ...(f.losers.length > 0
          ? [`     ${f.losers.map((a) => AGENT_NAME[a]).join(', ')} ${f.losers.length === 1 ? 'reads' : 'read'} this file but not its imports, so would lose those lines.`]
          : [])
      );
    }
  }
  if (wide.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push('Rules written in 3 projects or more:');
    for (const e of wide) {
      if (e.fix !== 'everywhere') continue;
      lines.push(`  ${e.n}. "${oneLine(e.item.text, 70)}" in ${e.item.projects.map(name).join(', ')}`);
    }
  }
  lines.push(
    '',
    'Fix one:  harbor instructions shared fix <n> import       (two files)',
    '          harbor instructions shared fix <n> everywhere   (one rule for every project)'
  );
  return printableLines(lines.join('\n'));
}

// ----- who -----

export interface WhoOptions {
  readonly endpoints: Endpoints;
  readonly project?: string;
  /** Every row, not only the ones some agent misses. */
  readonly all?: boolean;
  readonly deps?: InstructionsDeps;
}

export interface WhoResult {
  readonly action: 'who';
  readonly agents: readonly AgentId[];
  /** The project picked, by name; null for every place. */
  readonly place: string | null;
  readonly rules: readonly ReachRow[];
  readonly skills: readonly ReachRow[];
  /** How many rows matched before only the differing ones were kept. */
  readonly same: number;
  readonly all: boolean;
}

export async function runWho(opts: WhoOptions): Promise<WhoResult> {
  const deps = opts.deps ?? systemInstructionsDeps();
  const session = await deps.session(opts.endpoints);
  const [items, skills, scan] = await Promise.all([listItems(session), listSkills(session), summary(session)]);
  const agents = scan.agents ?? [];
  const repos = scan.repos ?? [];
  const place = opts.project === undefined ? null : resolveProject(repos, opts.project, { cwd: deps.cwd, items });
  const allRules = ruleFileRows(items, agents, place);
  const allSkills = skillRows(skills, agents, place);
  const keep = (row: ReachRow): boolean => opts.all === true || differs(row, agents);
  const rules = allRules.filter(keep);
  const skillList = allSkills.filter(keep);
  return {
    action: 'who',
    agents,
    place: place === null ? null : (repos.find((r) => r.id === place)?.name ?? place),
    rules,
    skills: skillList,
    same: allRules.length + allSkills.length - rules.length - skillList.length,
    all: opts.all === true,
  };
}

export function renderWho(result: WhoResult, home: string): string {
  if (result.agents.length === 0) return 'Harbor has not seen an agent on this Mac yet. Scan it: harbor knowledge --send';
  const where = result.place === null ? '' : ` in ${printable(result.place)}`;
  if (result.rules.length + result.skills.length === 0) {
    return `Every agent gets the same rules files and skills${where}.`;
  }
  const heads = result.agents.map((a) => AGENT_NAME[a]);
  const label = (row: ReachRow, skill: boolean): string => {
    if (skill) return skillRowName(row.key);
    if (row.key === HARBOR_ROW) return "Harbor's own rules";
    return row.key.startsWith(`${home}/`) ? `~/${row.key.slice(home.length + 1)}` : row.key;
  };
  const rowsOf = (list: readonly ReachRow[], skill: boolean): string[][] =>
    list.map((row) => [
      `${label(row, skill)} (${row.count})`,
      ...result.agents.map((a) => (row.readers.includes(a) ? 'gets it' : 'misses')),
    ]);
  const table = [...rowsOf(result.rules, false), ...rowsOf(result.skills, true)];
  const width = Math.min(60, Math.max(10, ...table.map((r) => r[0]!.length)));
  const cols = heads.map((h, at) => Math.max(h.length, ...table.map((r) => r[at + 1]!.length)));
  const line = (cells: readonly string[]): string =>
    `  ${oneLine(cells[0]!, width).padEnd(width)}  ${cells.slice(1).map((c, at) => c.padEnd(cols[at]!)).join('  ')}`.trimEnd();
  const out = [`Who gets what${where}${result.all ? '' : ', only where agents differ'}:`, '', line(['', ...heads])];
  if (result.rules.length > 0) out.push(...rowsOf(result.rules, false).map(line));
  if (result.skills.length > 0) {
    out.push('', '  Skills');
    out.push(...rowsOf(result.skills, true).map(line));
  }
  if (result.same > 0) out.push('', `${plural(result.same, 'more row')} every agent gets. See them too: --all`);
  out.push('Give a rule to an agent that misses it: harbor instructions give <id> to <agent>');
  return printableLines(out.join('\n'));
}
