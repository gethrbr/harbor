// `harbor instructions` and `harbor memory`: the app's Instructions and Memory
// pages in the terminal. List and search what your agents read, with who reads
// each rule and where it is written; add, edit and remove rules; move them, or
// give them to one agent or to every agent.
//
// Every write is one `/knowledge/items*` route, the same the page calls, then
// the app's three steps through the same code (`knowledge/item-write.ts`).
// Give and move go through `POST /items/relocate`, where the server decides
// which file an agent reads and which copies of a rule written twice go, so
// the page and this command write the same thing. Harbor's own rules keep
// their command, `harbor rules`; `list harbor` lists them here too.

import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

import { signedInSession, type Session } from '../console-api.js';
import { ConsoleUsageError, IdNotFoundError, oneLine, plural, shortId } from '../console-format.js';
import { askYes } from '../console-prompt.js';
import type { Endpoints } from '../endpoints.js';
import { scannedFrom } from '../knowledge/apply/write-through.js';
import {
  AGENT_IDS,
  ITEM_BULK_MAX,
  type AgentId,
  type ItemTarget,
  type ItemWriteResponse,
  type KnowledgeItemView,
  type RelocateTo,
} from '../knowledge/contract.js';
import { matchesSearch, mergeRules } from '../knowledge/merge.js';
import { finishWrite, type WriteAsk, type WriteMac, type WriteResult } from '../knowledge/item-write.js';
import {
  bulkItems,
  createItem,
  deleteItem,
  editItem,
  listItems,
  relocateItems,
  reportEdit,
  summary,
} from '../knowledge/items-api.js';
import { scanKnowledgeReport } from '../knowledge/scan.js';
import { printable, printableLines } from '../printable.js';
import type { SpacePromptIo } from '../space-choice.js';
import { inProject, resolveProject } from '../knowledge/project-filter.js';
import { projectOf } from './skills.js';
import { agoWords, inNoteKind, inOrder, listLens, olderThan } from './list-words.js';
import { takeWords } from './words.js';

/** The words `give <id> to ...` takes for every agent. */
const EVERYONE = ['everyone', 'every agent', 'all', 'all agents'];

export const INSTRUCTIONS_ACTIONS = ['list', 'search', 'add', 'edit', 'rm', 'move', 'give'] as const;
export type InstructionsAction = (typeof INSTRUCTIONS_ACTIONS)[number];

/** `instructions`: rules in files (Harbor's own with `list harbor`). `memory`: notes agents wrote themselves. */
export type KnowledgeKind = 'instructions' | 'memory';

export const INSTRUCTIONS_USAGE = [
  'harbor instructions [list [<agent>] [harbor]]     every rule in your agents\' rules files, by where',
  '                                     it applies (harbor: Harbor\'s own rules; --project <name|folder>, --all)',
  '                                     newest|oldest orders them; older 90d: not changed in 90 days',
  'harbor instructions search <words>   the rules with every word, in any order',
  'harbor instructions add "<text>"     a rule Harbor gives every agent (--project <name>), or one written',
  '                                     in a rules file: add "<text>" to <file> [under <heading>]',
  'harbor instructions edit <id> "<text>"            new words, everywhere the rule is written',
  'harbor instructions rm <id> [<id> ...]            remove rules from their files',
  'harbor instructions rm older 90d     remove every rule whose file has not changed in 90 days',
  'harbor instructions move <id> [...] to harbor|everywhere|<file>',
  'harbor instructions give <id> [...] to <agent>|everyone   the rule stays in its file and is added to a file',
  '                                     each of those agents reads (AGENTS.md, GEMINI.md...), made when missing',
  'harbor instructions shared          rules files that repeat each other, and rules in 3+ projects;',
  '                                     shared fix <n> import|everywhere makes the Graph page\'s fix',
  'harbor instructions who [--project <name>]   which agents get each rules file and skill, where they differ',
  '  Each change shows the files it writes and asks; --yes writes without asking.',
].join('\n');

export const MEMORY_USAGE = [
  'harbor memory [list [<agent>]]       the notes your agents wrote themselves (--project <name>, --all)',
  '                                     corrections|project|references|about|other: one kind;',
  '                                     newest|oldest orders them; older 90d: not changed in 90 days',
  'harbor memory search <words>         the notes with every word, in any order',
  'harbor memory edit <id> "<text>"     new words for a note',
  'harbor memory rm <id> [<id> ...]     delete notes',
  'harbor memory rm older 90d [<kind>]  delete every note not changed in 90 days',
  'harbor memory give <id> to <agent>   copy a note into a rules file that agent reads, made when missing',
  'harbor memory give <id> to everyone  copy it into a rules file each other agent reads; the note stays',
  '  Each change shows the files it writes and asks; --yes writes without asking.',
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
export interface InstructionsDeps extends WriteMac {
  readonly session: (endpoints: Endpoints) => Promise<Session>;
  readonly cwd: string;
}

export function systemInstructionsDeps(): InstructionsDeps {
  return {
    session: signedInSession,
    scan: async () => scannedFrom((await scanKnowledgeReport({})).snapshot),
    home: homedir(),
    show: (text) => process.stderr.write(`${printableLines(text)}\n`),
    cwd: process.cwd(),
  };
}

export interface InstructionsOptions extends WriteAsk {
  readonly endpoints: Endpoints;
  readonly kind: KnowledgeKind;
  readonly action: InstructionsAction;
  readonly args: readonly string[];
  readonly project?: string;
  readonly all?: boolean;
  readonly io?: SpacePromptIo;
  readonly deps?: InstructionsDeps;
}

/** One rule as the list shows it: the same words in one project are one rule, read by all who read any copy. */
export interface RuleRow {
  readonly id: string;
  readonly text: string;
  readonly repoId: string | null;
  readonly kind: KnowledgeItemView['source']['kind'];
  /** Every place it is written: its files first, Harbor's copy last. */
  readonly places: readonly { readonly id: string; readonly path: string; readonly line: number | null }[];
  /** Who reads it; every agent when Harbor keeps it too. */
  readonly readers: readonly AgentId[] | 'every agent';
  /** When its file last changed; null for a Harbor rule. */
  readonly writtenAt: string | null;
  /** A Claude memory note's kind. */
  readonly memoryType?: KnowledgeItemView['memoryType'];
}

export interface RuleGroup {
  /** "everywhere" or the project's id. */
  readonly key: string;
  readonly label: string;
  readonly rules: readonly RuleRow[];
}

export type InstructionsResult =
  | {
      readonly action: 'list' | 'search';
      readonly kind: KnowledgeKind;
      readonly total: number;
      readonly groups: readonly RuleGroup[];
      readonly all: boolean;
      readonly home: string;
      /** The clock the ages are read against. */
      readonly now: string;
    }
  | ({
      readonly action: Exclude<InstructionsAction, 'list' | 'search'>;
      readonly kind: KnowledgeKind;
      /** Set when Harbor asked first and the answer was no. */
      readonly kept?: true;
    } & WriteResult & { readonly home: string });

const isNote = (item: KnowledgeItemView): boolean =>
  item.source.kind === 'claude-memory' || item.source.kind === 'codex-memory';
const isFiles = (item: KnowledgeItemView): boolean =>
  item.source.kind !== 'harbor' && item.source.kind !== 'skill' && !isNote(item);

/** The rules of one list, merged by the page's own `mergeRules` (shared in knowledge/merge.ts). */
function rulesOf(items: readonly KnowledgeItemView[], agents: readonly AgentId[]): RuleRow[] {
  const merged = mergeRules(items);
  return merged.rules.map((rule) => {
    const group = merged.places.get(rule.id) ?? [rule];
    // A file line leads: a rule written in a file is a file rule, with a Harbor rule of
    // the same words as one more place (the page's Rules files, `tabKind`).
    const places = [...group].sort((a, b) => Number(a.source.kind === 'harbor') - Number(b.source.kind === 'harbor'));
    const lead = places[0]!;
    return {
      id: lead.id,
      text: lead.text,
      writtenAt: lead.writtenAt,
      ...(lead.memoryType === undefined ? {} : { memoryType: lead.memoryType }),
      repoId: lead.repoId,
      kind: lead.source.kind,
      places: places.map((p) => ({ id: p.id, path: p.source.path, line: p.source.line })),
      readers:
        places.some((p) => p.source.kind === 'harbor')
          ? 'every agent'
          : (agents.length > 0 ? agents : AGENT_IDS).filter((id) => places.some((p) => p.loadedBy.includes(id))),
    };
  });
}

/** Whether an item is read in to build this list's rows; `inTab` then picks the rows. */
function inKind(item: KnowledgeItemView, kind: KnowledgeKind): boolean {
  if (kind === 'memory') return isNote(item);
  return isFiles(item) || item.source.kind === 'harbor';
}

/**
 * A row on this list, as the page's tabs split them (decided 2026-12-08): `list harbor`
 * is Learnings, what Harbor alone keeps; the rest are Rules files, a rule written in a
 * file even when Harbor also keeps the same words.
 */
function inTab(rule: RuleRow, kind: KnowledgeKind, harbor: boolean): boolean {
  if (kind === 'memory') return true;
  return harbor === (rule.kind === 'harbor');
}

/** Every word in the rule, its subject, its file or its project, in any order and any case: the page's own search. */
function matches(item: KnowledgeItemView, words: readonly string[]): boolean {
  return matchesSearch(item, words.join(' '));
}

function agentOf(wanted: string | undefined): AgentId | null {
  if (wanted === undefined) return null;
  const id = wanted.toLowerCase();
  if ((AGENT_IDS as readonly string[]).includes(id)) return id as AgentId;
  throw new ConsoleUsageError(`There is no agent "${wanted}". Use one of: ${AGENT_IDS.join(', ')}.`);
}

/** A rule typed back: any of its places' ids, whole or the last 4+ characters. */
function pickRule(rules: readonly RuleRow[], wanted: string, list: string): RuleRow {
  const said = wanted.trim().toLowerCase();
  const exact = rules.find((r) => r.places.some((p) => p.id.toLowerCase() === said));
  if (exact) return exact;
  const found = said.length >= 4 ? rules.filter((r) => r.places.some((p) => p.id.toLowerCase().endsWith(said))) : [];
  if (found.length === 1) return found[0]!;
  throw new IdNotFoundError(wanted, 'rule', list);
}

/** A rules file typed back: its path (absolute, or from here), or the end of one the scan read. */
function fileOf(items: readonly KnowledgeItemView[], wanted: string, cwd: string): string {
  const files = [...new Set(items.filter(isFiles).map((i) => i.source.path))];
  const full = isAbsolute(wanted) ? wanted : resolve(cwd, wanted);
  if (files.includes(full)) return full;
  const ending = files.filter((f) => f.endsWith(`/${wanted.replace(/^\.?\//, '')}`));
  if (ending.length === 1) return ending[0]!;
  throw new ConsoleUsageError(
    ending.length > 1
      ? `Several rules files end with ${wanted}: ${ending.join(', ')}. Give the whole path.`
      : `${wanted} is not a rules file Harbor's last scan read. Give the path of one (harbor instructions lists them), or scan again: harbor knowledge --send`
  );
}

/**
 * `list --project <name|path>`: `everywhere` is the rules for every project
 * (as before), a folder is the project it holds, else its name or id.
 */
function listProject(
  repos: readonly { id: string; name: string }[],
  wanted: string,
  items: readonly KnowledgeItemView[],
  cwd: string
): string | null {
  const said = wanted.trim().toLowerCase();
  if (said === 'everywhere' || said === 'all') return null;
  return resolveProject(repos, wanted, { cwd, items });
}

export async function runInstructions(opts: InstructionsOptions): Promise<InstructionsResult> {
  const deps = opts.deps ?? systemInstructionsDeps();
  const session = await deps.session(opts.endpoints);
  const [items, scan] = await Promise.all([listItems(session), summary(session)]);
  const repos = scan.repos ?? [];
  const repoName = (id: string): string => repos.find((r) => r.id === id)?.name ?? id;
  const listLine = `harbor ${opts.kind}`;
  // `list codex harbor`: an agent, and Harbor's own rules, said in words.
  // `list oldest`, `list older 90d`, `list corrections`, `rm older 90d`: the page's lenses, said in words.
  const now = new Date();
  const lens = listLens(
    opts.action === 'list' || (opts.action === 'rm' && opts.args[0]?.toLowerCase() === 'older') ? opts.args : [],
    opts.kind === 'memory'
  );
  const listWords = lens.rest;
  const harbor = opts.kind === 'instructions' && listWords.includes('harbor');
  const agentWords = opts.action === 'rm' ? [] : listWords.filter((w) => !(harbor && w === 'harbor'));
  if (agentWords.length > 1) throw new ConsoleUsageError(opts.kind === 'memory' ? MEMORY_USAGE : INSTRUCTIONS_USAGE);
  const kindItems = items.filter((i) => inKind(i, opts.kind));
  const rowsOf = (list: readonly KnowledgeItemView[]): RuleRow[] =>
    rulesOf(list, scan.agents ?? []).filter((r) => inTab(r, opts.kind, harbor));

  if (opts.action === 'list' || opts.action === 'search') {
    const words =
      opts.action === 'search' ? opts.args.join(' ').toLowerCase().split(/\s+/).filter(Boolean) : [];
    if (opts.action === 'search' && words.length === 0) throw new ConsoleUsageError(`${listLine} search <words>`);
    const agent = agentOf(agentWords[0]);
    const repoId = opts.project === undefined ? undefined : listProject(repos, opts.project, items, deps.cwd);
    // A rule is in a project as the app's picker counts it (`inProject`): its
    // lead place is written there, or a file there imports it.
    const lead = new Map(items.map((i) => [i.id, i]));
    const rules = inOrder(rowsOf(kindItems), lens.order)
      .filter((r) => lens.olderDays === null || olderThan(r, lens.olderDays, now))
      .filter((r) => inNoteKind(r, lens.kind))
      .filter((r) =>
        repoId === undefined ||
        (repoId === null ? r.repoId === null : inProject(lead.get(r.id) ?? { repoId: r.repoId }, repoId))
      )
      .filter((r) => agent === null || r.readers === 'every agent' || r.readers.includes(agent))
      .filter((r) => words.length === 0 || kindItems.some((i) => r.places.some((p) => p.id === i.id) && matches(i, words)));
    const projects = [...new Set(rules.flatMap((r) => (r.repoId === null ? [] : [r.repoId])))].sort((a, b) =>
      repoName(a).localeCompare(repoName(b))
    );
    const groups: RuleGroup[] = [
      { key: 'everywhere', label: 'All projects', rules: rules.filter((r) => r.repoId === null) },
      ...projects.map((id) => ({ key: id, label: repoName(id), rules: rules.filter((r) => r.repoId === id) })),
    ].filter((g) => g.rules.length > 0);
    return { action: opts.action, kind: opts.kind, total: rules.length, groups, all: opts.all === true, home: deps.home, now: now.toISOString() };
  }

  const rules = rulesOf(items.filter((i) => i.source.kind !== 'skill'), scan.agents ?? []);
  const line = `${listLine} ${opts.action} ${opts.args.join(' ')}`.trim();
  // `add "<text>" to <file> under <heading>`, `move <id> to <place>`, `give <id> to <agent>`.
  const keywords = opts.action === 'add' ? ['to', 'under'] : opts.action === 'move' || opts.action === 'give' ? ['to'] : [];
  const { rest, said } = takeWords(opts.args, keywords);
  const say = { kind: opts.kind, home: deps.home } as const;
  const finish = async (answer: ItemWriteResponse, done: string): Promise<WriteResult> =>
    finishWrite(answer, (id, body) => reportEdit(session, id, body), opts, deps, done);
  /** Asked before Harbor decides anything, so its side is never made with no one to say yes. */
  const askable = (touchesFiles: boolean): void => {
    if (touchesFiles && !opts.yes && !opts.interactive) {
      throw new ConsoleUsageError(`This changes files on this computer, and there is no terminal to ask in. To go ahead: ${line} --yes`);
    }
  };
  const picked = (): RuleRow[] => {
    const ids = opts.action === 'edit' ? rest.slice(0, 1) : rest;
    if (ids.length === 0) throw new ConsoleUsageError(opts.kind === 'memory' ? MEMORY_USAGE : INSTRUCTIONS_USAGE);
    return [...new Map(ids.map((id) => pickRule(rules, id, listLine)).map((r) => [r.id, r])).values()];
  };
  const inFile = (list: readonly RuleRow[]): boolean => list.some((r) => r.kind !== 'harbor');

  switch (opts.action) {
    case 'add': {
      if (opts.kind === 'memory') {
        throw new ConsoleUsageError('Notes are what agents save themselves. Add a rule instead: harbor instructions add "<text>"');
      }
      const text = rest.join(' ').trim();
      const file = said.get('to');
      const section = said.get('under');
      if (text === '' || file === '' || section === '' || (section !== undefined && file === undefined)) {
        throw new ConsoleUsageError('harbor instructions add "<text>" [--project <name>], or add "<text>" to <file> [under <heading>]');
      }
      const target: ItemTarget =
        file !== undefined
          ? { kind: 'file', path: fileOf(items, file, deps.cwd), ...(section === undefined ? {} : { section }) }
          : { kind: 'harbor', repoId: opts.project === undefined ? null : projectOf(repos, opts.project) };
      askable(target.kind === 'file');
      const where =
        target.kind === 'file' ? target.path : target.repoId === null ? 'Harbor, for every project' : `Harbor, for ${repoName(target.repoId)}`;
      return { action: 'add', ...say, ...(await finish(await createItem(session, { text, target }), `Added it to ${where}.`)) };
    }
    case 'edit': {
      const [rule] = picked();
      const text = rest.slice(1).join(' ').trim();
      if (rule === undefined || text === '') throw new ConsoleUsageError(`${listLine} edit <id> "<new text>"`);
      askable(inFile([rule]));
      // Every place it is written gets the new words in one change, one History row and one
      // Undo, as the page saves them (`saveItemText`: the first place, the rest as `alsoIds`).
      const [first, ...others] = rule.places;
      if (first === undefined) throw new ConsoleUsageError(`${listLine} edit <id> "<new text>"`);
      const alsoIds = others.map((place) => place.id);
      return { action: 'edit', ...say, ...(await finish(await editItem(session, first.id, text, alsoIds), 'Changed the words.')) };
    }
    case 'rm': {
      const noun = opts.kind === 'memory' ? 'note' : 'rule';
      let list: RuleRow[];
      if (lens.olderDays !== null) {
        // `rm older 90d`: the app's "Not changed in 90 days" filter, every row, as Pick all then Remove.
        if (lens.rest.length > 0) throw new ConsoleUsageError(`${listLine} rm older <days>d${opts.kind === 'memory' ? ' [<kind>]' : ''}`);
        const repoId = opts.project === undefined ? undefined : projectOf(repos, opts.project);
        const days = lens.olderDays;
        list = rowsOf(kindItems)
          .filter((r) => r.kind !== 'harbor' && olderThan(r, days, now))
          .filter((r) => inNoteKind(r, lens.kind))
          .filter((r) => repoId === undefined || r.repoId === repoId);
        if (list.length === 0) {
          return { action: 'rm', ...say, outcome: 'done', historyId: null, wrote: [], message: `No ${noun} is older than ${days} days.` };
        }
        deps.show(
          [
            `${plural(list.length, noun)} not changed in ${days} days:`,
            ...list.slice(0, 10).map((r) => `  ${shortId(r.id)}  ${oneLine(r.text, 80)}`),
            ...(list.length > 10 ? [`  ... and ${list.length - 10} more`] : []),
          ].join('\n')
        );
      } else {
        list = picked();
      }
      askable(inFile(list));
      // `rm` removes a rule from its files, as it always has: a Harbor rule of the same
      // words, merged into the row as one more place, is kept. Only a rule Harbor alone
      // keeps (a Learning) removes Harbor's rule.
      const harborIds = new Set(items.filter((i) => i.source.kind === 'harbor').map((i) => i.id));
      const ids = list.flatMap((r) =>
        r.kind === 'harbor' ? r.places.map((p) => p.id) : r.places.filter((p) => !harborIds.has(p.id)).map((p) => p.id)
      );
      const verb = noun === 'note' ? 'Deleted' : 'Removed';
      const done = list.length === 1 ? `${verb} "${oneLine(list[0]!.text, 60)}".` : `${verb} ${plural(list.length, noun)}.`;
      if (ids.length === 1) return { action: 'rm', ...say, ...(await finish(await deleteItem(session, ids[0]!), done)) };
      // The server takes at most ITEM_BULK_MAX places a request. Like the page, more go in parts,
      // one History entry each, so a part that is done keeps its Undo when a later one fails.
      const parts: string[][] = [];
      for (let at = 0; at < ids.length; at += ITEM_BULK_MAX) parts.push(ids.slice(at, at + ITEM_BULK_MAX));
      if (parts.length === 1) return { action: 'rm', ...say, ...(await finish(await bulkItems(session, { ids, action: 'delete' }), done)) };
      const wrote: string[] = [];
      const historyIds: string[] = [];
      let placesDone = 0;
      for (const part of parts) {
        const result = await finish(await bulkItems(session, { ids: part, action: 'delete' }), done);
        wrote.push(...result.wrote);
        if (result.historyId !== null) historyIds.push(result.historyId);
        if (result.outcome !== 'done') {
          const kept =
            placesDone === 0
              ? ''
              : ` The first ${placesDone} of ${ids.length} were ${verb.toLowerCase()}; undo them with: ${historyIds.map((id) => `harbor history undo ${shortId(id)}`).join(', then ')}.`;
          return { action: 'rm', ...say, ...result, wrote, message: `${result.message}${kept}` };
        }
        placesDone += part.length;
      }
      const undo = historyIds.map((id) => `harbor history undo ${shortId(id)}`).join(', then ');
      return {
        action: 'rm',
        ...say,
        outcome: 'done',
        historyId: historyIds[historyIds.length - 1] ?? null,
        wrote,
        message: `${done} It took ${parts.length} changes of at most ${ITEM_BULK_MAX}.${undo === '' ? '' : ` Undo them: ${undo}`}`,
      };
    }
    case 'move':
    case 'give': {
      const list = picked();
      const place = said.get('to') ?? '';
      const named = place.toLowerCase();
      let to: RelocateTo;
      if (opts.action === 'give') {
        if (place === '') throw new ConsoleUsageError(`Say who gets it: ${line} to <agent>, or to everyone`);
        const agent = EVERYONE.includes(named) ? null : agentOf(place);
        // To everyone: each rule stays where it is written and is added to a
        // file each other agent reads, made when it is not there.
        to = agent === null ? { kind: 'every-agent' } : { kind: 'agent', agent };
      } else {
        if (place === '') throw new ConsoleUsageError(`Say where they go: ${line} to harbor|everywhere|<file>`);
        to =
          named === 'harbor'
            ? { kind: 'own-project' }
            : named === 'everywhere'
              ? { kind: 'harbor', repoId: null }
              : { kind: 'file', path: fileOf(items, place, deps.cwd) };
      }
      if (opts.kind === 'memory' && to.kind !== 'agent' && to.kind !== 'every-agent') {
        throw new ConsoleUsageError('A note stays where its agent wrote it. Give it instead: harbor memory give <id> to <agent>|everyone');
      }
      // A give always writes the files the agents read.
      askable(inFile(list) || to.kind === 'file' || to.kind === 'agent' || to.kind === 'every-agent');
      const ids = list.map((r) => r.id);
      let answer = await relocateItems(session, { ids, to });
      if (answer.widen !== null) {
        // A folder's rule would reach its whole project: nothing is written until the person says so.
        deps.show(answer.widen.message);
        const yes = opts.yes || (await askYes('Go ahead?', opts.io));
        if (!yes) {
          return { action: opts.action, ...say, kept: true, outcome: 'cancelled', historyId: null, wrote: [], message: 'Nothing was changed: the rules stay in their folders.' };
        }
        answer = await relocateItems(session, { ids, to, widen: true });
      }
      const placed = answer.placed.map((p) => (p.kind === 'harbor' ? 'Harbor' : p.path));
      const done =
        to.kind === 'every-agent'
          ? `${answer.summary || 'Done'}. ${list.length === 1 ? 'It stays where it is written too' : 'They stay where they are written too'}.`
          : `${answer.summary || 'Done'}.${placed.length > 0 ? ` It is now in ${[...new Set(placed)].join(', ')}.` : ''}`;
      return { action: opts.action, ...say, ...(await finish(answer, done)) };
    }
  }
}

/** A path as the app shows it: `~` for the home folder. */
function shortPath(path: string, home: string): string {
  return home !== '' && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function renderRule(rule: RuleRow, home: string, now: Date): string {
  const [first, ...more] = rule.places;
  const where =
    rule.kind === 'harbor'
      ? 'Harbor'
      : `${shortPath(first?.path ?? '', home)}${first?.line == null ? '' : `:${first.line}`}`;
  const also = more.length === 0 ? '' : ` and ${plural(more.length, 'more place')}`;
  const who = rule.readers === 'every agent' ? 'every agent' : rule.readers.map((a) => AGENT_NAME[a]).join(', ') || 'no agent yet';
  const age = rule.writtenAt === null ? '' : ` · changed ${agoWords(rule.writtenAt, now)}`;
  return [`  ${shortId(rule.id)}  ${oneLine(rule.text, 90)}`, `          ${printable(where)}${also} · read by ${who}${age}`].join('\n');
}

export function renderInstructions(result: InstructionsResult): string {
  if ('outcome' in result) {
    const files = result.wrote.map((path) => `  ${printable(shortPath(path, result.home))}`);
    return [printable(result.message), ...(files.length === 0 ? [] : ['Changed:', ...files])].join('\n');
  }
  const noun = result.kind === 'memory' ? 'note' : 'rule';
  if (result.total === 0) {
    return result.action === 'search'
      ? `No ${noun} has those words.`
      : `Harbor found no ${noun}s here. Scan this computer first: harbor knowledge --send`;
  }
  const lines = [`${plural(result.total, noun)}${result.action === 'search' ? ' match' : ''}.`];
  let shown = 0;
  for (const group of result.groups) {
    lines.push('', group.label);
    for (const rule of group.rules) {
      if (!result.all && shown >= 30) break;
      lines.push(renderRule(rule, result.home, new Date(result.now)));
      shown += 1;
    }
  }
  if (shown < result.total) {
    lines.push('', `  ... and ${result.total - shown} more. Narrow it: harbor ${result.kind} list <agent>, or --project <name>. Every one: --all`);
  }
  lines.push('', `Change one by its id: harbor ${result.kind} edit <id> "<text>", rm <id>, ${result.kind === 'memory' ? 'give <id> to <agent>' : 'move <id> to <place>, give <id> to <agent>'}`);
  return lines.join('\n');
}

export function instructionsExitCode(result: InstructionsResult): number {
  return 'outcome' in result && result.outcome === 'failed' ? 1 : 0;
}
