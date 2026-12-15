/**
 * Give and move, decided once for both doors (the app's page and
 * `harbor instructions give|move`): which file an agent reads, which copies
 * of a rule written twice go, and which folder rules would widen to their
 * whole project. `POST /knowledge/items/relocate` runs this, then the
 * ordinary write path (`planWrites`), as one History entry.
 *
 * The rules here were the page's (`giveTarget`, `relocate` and `widenThen`
 * in the knowledge screen); they moved here unchanged.
 */
import { AppError } from '@/middleware/error-handler';

import {
  AGENT_IDS,
  type AgentId,
  type ItemTarget,
  type KnowledgeItem,
  type KnowledgeSnapshot,
  type RelocateTo,
  type WidenQuestion,
} from './contract';
import { AGENT_LABEL, isMemory } from './labels';
import { fileName, normalizeRule, quote } from './text';
import { isAt, type ItemOp, targetName } from './writes';

/** A rules file: not Harbor, not a note, not a skill. */
function isFiles(item: KnowledgeItem): boolean {
  return (
    item.source.kind !== 'harbor' &&
    item.source.kind !== 'skill' &&
    !isMemory(item.source.kind)
  );
}

/** One rule as the list shows it: the same words in one project are one rule. */
export interface Rule {
  /** Its first place: Harbor's copy when there is one. */
  lead: KnowledgeItem;
  /** Every place it is written, Harbor's first. */
  places: KnowledgeItem[];
  /** Everyone who reads any of its places. */
  readers: Set<AgentId>;
}

function groupKey(item: KnowledgeItem): string {
  return isFiles(item) || item.source.kind === 'harbor'
    ? `${item.repoId ?? ''}\u0000${normalizeRule(item.text)}`
    : `\u0001${item.id}`;
}

/** A scan's items grouped by rule: `rulesOf` asks it for one rule at a time. */
export interface RuleGroups {
  keyOf: Map<KnowledgeItem, string>;
  groups: Map<string, KnowledgeItem[]>;
  byId: Map<string, KnowledgeItem>;
}

/**
 * Groups `items` by rule once. A caller that asks `rulesOf` about many rules
 * of one scan passes it in: regrouping every item on each ask made a
 * 4,000-rule scan quadratic. Built fresh per call, never cached, since an
 * edit may change an item's words in place.
 */
export function groupRules(items: readonly KnowledgeItem[]): RuleGroups {
  const keyOf = new Map<KnowledgeItem, string>();
  const groups = new Map<string, KnowledgeItem[]>();
  const byId = new Map<string, KnowledgeItem>();
  for (const item of items) {
    const key = groupKey(item);
    keyOf.set(item, key);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  return { keyOf, groups, byId };
}

/**
 * The rules the ids name, each once, with all of its places. A note an
 * agent wrote itself is only ever copied, into a rules file or into Harbor
 * (`notes`), and stays where its agent wrote it; a skill is a whole folder
 * and never moves here.
 */
export function rulesOf(
  items: readonly KnowledgeItem[],
  ids: readonly string[],
  notes = false,
  grouped: RuleGroups = groupRules(items)
): Rule[] {
  const { keyOf, groups, byId } = grouped;
  const rules = new Map<string, Rule>();
  for (const id of ids) {
    const item = byId.get(id);
    if (!item) {
      throw new AppError(
        'That rule is not in the last scan. Reload the list, then try again.',
        404
      );
    }
    if (
      item.source.kind === 'skill' ||
      (isMemory(item.source.kind) && !notes)
    ) {
      throw new AppError(
        `${quote(item.text, 40)} is ${item.source.kind === 'skill' ? 'a skill' : 'a note an agent wrote itself'}. Only rules in files and Harbor rules can be given or moved.`,
        400
      );
    }
    const key = keyOf.get(item) ?? groupKey(item);
    if (rules.has(key)) continue;
    const places = [...(groups.get(key) ?? [item])].sort(
      (a, b) =>
        Number(b.source.kind === 'harbor') - Number(a.source.kind === 'harbor')
    );
    rules.set(key, {
      lead: places[0] ?? item,
      places,
      readers: new Set(places.flatMap((p) => p.loadedBy)),
    });
  }
  return [...rules.values()];
}

/**
 * The folder a rules file covers when it is not the whole project: an agent
 * reads it only there (`onlyInFolder`), or it sits below another file of
 * the same name in the project. Null for a file that covers its project.
 */
export function folderOf(
  item: KnowledgeItem,
  items: readonly KnowledgeItem[]
): string | null {
  if (!isFiles(item)) return null;
  const dir = (path: string): string => path.slice(0, path.lastIndexOf('/'));
  const name = item.source.path.slice(item.source.path.lastIndexOf('/') + 1);
  const here = dir(item.source.path);
  const above = items
    .filter(
      (i) =>
        i.repoId === item.repoId &&
        i.source.path !== item.source.path &&
        i.source.path.endsWith(`/${name}`) &&
        here.startsWith(`${dir(i.source.path)}/`)
    )
    .map((i) => dir(i.source.path))
    .sort((a, b) => a.length - b.length)[0];
  if (above) return here.slice(above.length + 1);
  if ((item.onlyInFolder ?? []).length > 0) {
    return here.slice(here.lastIndexOf('/') + 1);
  }
  return null;
}

/** A project's rules files, busiest first, each with who reads it. */
function filesOf(
  items: readonly KnowledgeItem[],
  repoId: string | null
): { path: string; readers: Set<AgentId>; rules: number; label: string }[] {
  const byPath = new Map<
    string,
    { path: string; readers: Set<AgentId>; rules: number; label: string }
  >();
  for (const item of items) {
    if (item.repoId !== repoId || !isFiles(item)) continue;
    const file = byPath.get(item.source.path) ?? {
      path: item.source.path,
      readers: new Set<AgentId>(),
      rules: 0,
      label: fileName(item.source.path),
    };
    file.rules += 1;
    for (const id of item.loadedBy) file.readers.add(id);
    byPath.set(item.source.path, file);
  }
  const list = [...byPath.values()];
  // Two files of one name ("rules.mdc"): the folder tells them apart.
  for (const file of list) {
    if (list.some((o) => o !== file && o.label === file.label)) {
      file.label = file.path.split('/').slice(-2).join('/');
    }
  }
  return list.sort(
    (a, b) => b.rules - a.rules || a.label.localeCompare(b.label)
  );
}

/** What the scan knows about this Mac beyond its items: who is here, and the files they read. */
export type GiveWhere = Pick<
  KnowledgeSnapshot,
  'agents' | 'repos' | 'giveFiles'
>;

/** The name an agent reads at a project's root, for a scan from a CLI that sent no `giveFiles`. */
const ROOT_NAME: Record<AgentId, string> = {
  claude: 'CLAUDE.md',
  codex: 'AGENTS.md',
  cursor: 'AGENTS.md',
  copilot: 'AGENTS.md',
  gemini: 'GEMINI.md',
  opencode: 'AGENTS.md',
  antigravity: 'AGENTS.md',
};

/** The file `agent` reads in project `repoId` (null: every project), there yet or not. */
function giveFile(
  agent: AgentId,
  repoId: string | null,
  where: GiveWhere | undefined
): string | null {
  if (where?.giveFiles !== undefined) {
    return (
      where.giveFiles.find((g) => g.agent === agent && g.repoId === repoId)
        ?.path ?? null
    );
  }
  const repo = where?.repos.find((r) => r.id === repoId);
  return repo ? `${repo.path}/${ROOT_NAME[agent]}` : null;
}

/** Everyone who reads the file at `path`: from its rules, or from `giveFiles` when it holds none yet. */
function readersOf(
  path: string,
  items: readonly KnowledgeItem[],
  where: GiveWhere | undefined
): AgentId[] {
  const read = items
    .filter((i) => i.source.path === path)
    .flatMap((i) => i.loadedBy);
  const given = (where?.giveFiles ?? [])
    .filter((g) => g.path === path)
    .map((g) => g.agent);
  return [...new Set([...read, ...given])];
}

/**
 * Where a rule goes when one agent is given it: a rules file of its project
 * that agent reads and that covers the whole project, most rules first, so
 * the agents that knew it still do; with none, the file that agent reads
 * there, which Harbor makes (decided 2026-12-08: Give writes to a file the
 * agent reads, never to a copy kept out of sight). Null when the agent
 * keeps no such file (Cursor and Copilot, for every project).
 */
export function giveTarget(
  rule: Rule,
  agent: AgentId,
  items: readonly KnowledgeItem[],
  where?: GiveWhere
): ItemTarget | null {
  const written = new Set(rule.places.map((p) => p.source.path));
  const file = filesOf(items, rule.lead.repoId).find(
    (f) =>
      f.readers.has(agent) &&
      !written.has(f.path) &&
      folderOf(
        items.find((i) => i.source.path === f.path) ?? rule.lead,
        items
      ) === null
  );
  if (file) return { kind: 'file', path: file.path };
  const made = giveFile(agent, rule.lead.repoId, where);
  return made === null || written.has(made)
    ? null
    : { kind: 'file', path: made };
}

/** What giving one rule to each agent in `order` writes, and who has no file for it. */
export interface GiveToEach {
  ops: ItemOp[];
  /** Agents that keep no rules file here (Cursor and Copilot, for every project). */
  without: AgentId[];
  /** Copies taken out: every agent that read one reads a new copy in one file. */
  moved: KnowledgeItem[];
}

/**
 * One rule to every agent in `order` that does not read it yet: each line
 * goes into a file that agent reads, made when it is not there, and one
 * line in AGENTS.md reaches every agent that reads AGENTS.md. A folder's
 * file is read only there, so its agents get the rule for the whole project
 * too. Shared by "Give to every agent" and the "Only some agents get it" card.
 */
export function giveToEach(
  rule: Rule,
  text: string,
  order: readonly AgentId[],
  items: readonly KnowledgeItem[],
  where: GiveWhere | undefined
): GiveToEach {
  const reads = new Set(
    rule.places
      .filter((p) => folderOf(p, items) === null)
      .flatMap((p) => readersOf(p.source.path, items, where))
  );
  const writing = new Set<string>();
  const ops: ItemOp[] = [];
  const without: AgentId[] = [];
  for (const agent of order) {
    if (reads.has(agent)) continue;
    const target = giveTarget(rule, agent, items, where);
    if (target === null || target.kind !== 'file') {
      without.push(agent);
      continue;
    }
    reads.add(agent);
    // Another agent's file already gets the line in this give.
    if (writing.has(target.path)) continue;
    writing.add(target.path);
    ops.push({ kind: 'create', text, to: target });
    for (const reader of readersOf(target.path, items, where)) {
      reads.add(reader);
    }
  }
  // A copy whose every reader now reads the rule in one new file would be
  // read twice ("Written twice", Cursor's own rule after a give to CLAUDE.md):
  // it moves into the new copies instead.
  const made = [...writing].map((path) => readersOf(path, items, where));
  const moved = rule.places.filter(
    (place) =>
      isFiles(place) &&
      folderOf(place, items) === null &&
      place.loadedBy.length > 0 &&
      made.some((readers) =>
        place.loadedBy.every((agent) => readers.includes(agent))
      )
  );
  for (const item of moved) ops.push({ kind: 'delete', item });
  return { ops, without, moved };
}

/**
 * Rules to one place each. A rule written in two files moves one copy and
 * the other is removed, so it never lands twice; a copy already where it is
 * going stays and the rest are removed. `own-project` is Harbor in each
 * rule's own project.
 */
function relocateOps(
  rules: readonly Rule[],
  to: ItemTarget | 'own-project'
): ItemOp[] {
  const toHarbor = to === 'own-project' || to.kind === 'harbor';
  const ops: ItemOp[] = [];
  for (const rule of rules) {
    const places = rule.places.filter(
      (p) => isFiles(p) || p.source.kind === 'harbor'
    );
    const there = places.find((p) =>
      toHarbor ? p.source.kind === 'harbor' : p.source.path === to.path
    );
    const moved = there ? undefined : places.find(isFiles);
    if (moved) {
      const target: ItemTarget =
        to === 'own-project' ? { kind: 'harbor', repoId: moved.repoId } : to;
      if (!isAt(moved, target))
        ops.push({ kind: 'move', item: moved, to: target });
    }
    for (const place of places) {
      if (place !== there && place !== moved) {
        ops.push({ kind: 'delete', item: place });
      }
    }
  }
  return ops;
}

/** The folders that rules handed to Harbor would leave behind. */
function foldersOf(
  rules: readonly Rule[],
  items: readonly KnowledgeItem[]
): string[] {
  return [
    ...new Set(
      rules
        .flatMap((r) => r.places)
        .filter(isFiles)
        .map((p) => folderOf(p, items))
        .filter((f): f is string => f !== null)
    ),
  ];
}

export interface RelocatePlan {
  ops: ItemOp[];
  /** Where the rules went, each once: a file, or Harbor. */
  placed: ItemTarget[];
  /** Asked before anything is written; null when nothing widens. */
  widen: WidenQuestion | null;
  summary: string;
}

const rulesWord = (n: number): string => (n === 1 ? '1 rule' : `${n} rules`);

/** A note an agent wrote itself: copied, never moved. */
const isNote = (rule: Rule): boolean => isMemory(rule.lead.source.kind);

/**
 * Harbor already keeps a rule with the note's words in its project, so
 * every agent has it: giving the note again would write it twice. A copy
 * made before copies carried the note's words holds only its title.
 */
function inHarbor(
  rule: Rule,
  items: readonly KnowledgeItem[],
  said: (rule: Rule) => string
): boolean {
  const words = new Set([
    normalizeRule(said(rule)),
    normalizeRule(rule.lead.text),
  ]);
  return items.some(
    (i) =>
      i.source.kind === 'harbor' &&
      i.repoId === rule.lead.repoId &&
      words.has(normalizeRule(i.text))
  );
}

/**
 * What a note says, as one line: the words under its frontmatter. Its item
 * text is only its title (a heading, or the `description:` line, such as
 * "When deploys go out"), which as a rule tells an agent nothing. The title
 * when the scan kept no text for the file.
 */
export function noteWords(
  item: KnowledgeItem,
  files: KnowledgeSnapshot['files']
): string {
  const text = files?.find((f) => f.path === item.source.path)?.text;
  if (text === undefined) return item.text;
  const body = text
    .replace(/\r\n?/g, '\n')
    .replace(/^---\n[\s\S]*?\n---(?:\n|$)/, '')
    .split('\n')
    .filter((line) => !/^#{1,6}\s/.test(line.trim()))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return body === '' ? item.text : body;
}

/** A note's copy in Harbor, for its project ("Move to Learnings"): every agent gets it, the note stays. */
const harborCopy = (rule: Rule, text: string): ItemOp => ({
  kind: 'create',
  text,
  to: { kind: 'harbor', repoId: rule.lead.repoId },
});

/** "Cursor", "Cursor and Copilot", "A, B and C". */
function andList(names: readonly string[]): string {
  return names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** "AGENTS.md", "AGENTS.md and GEMINI.md": the files a give writes to. */
function fileList(ops: readonly ItemOp[]): string {
  return andList([
    ...new Set(
      ops.flatMap((op) =>
        op.kind === 'create' && op.to.kind === 'file'
          ? [fileName(op.to.path)]
          : []
      )
    ),
  ]);
}

/**
 * What giving or moving `ids` to `to` writes. `files` is the scan's file
 * text, where a note given away finds what it says (`noteWords`); `where`
 * holds the agents on this Mac and the files they read (`giveFiles`), where
 * a give lands when an agent reads no file of the project yet.
 */
export function planRelocate(
  items: readonly KnowledgeItem[],
  ids: readonly string[],
  to: RelocateTo,
  files: KnowledgeSnapshot['files'] = [],
  where?: GiveWhere
): RelocatePlan {
  // A rule's copy says its words; a note's says what the note says.
  const said = (rule: Rule): string =>
    isNote(rule) ? noteWords(rule.lead, files) : rule.lead.text;
  const rules = rulesOf(
    items,
    ids,
    to.kind === 'agent' ||
      to.kind === 'own-project' ||
      to.kind === 'every-agent'
  );
  const named = (list: readonly Rule[]): string => {
    const [only] = list;
    return list.length === 1 && only
      ? quote(only.lead.text, 40)
      : rulesWord(list.length);
  };
  let ops: ItemOp[] = [];
  let widening: Rule[] = [];
  let summary: string;
  /** Who reads a rule's places: all of them, or only those that cover its whole project. */
  const readBy = (rule: Rule, wholeProject: boolean): Set<AgentId> =>
    new Set(
      rule.places
        .filter((p) => !wholeProject || folderOf(p, items) === null)
        .flatMap((p) => readersOf(p.source.path, items, where))
    );
  if (to.kind === 'agent') {
    // A Harbor rule reaches every agent already; so does a file it reads.
    const missing = rules.filter(
      (r) =>
        r.lead.source.kind !== 'harbor' &&
        !readBy(r, false).has(to.agent) &&
        !(isNote(r) && inHarbor(r, items, said))
    );
    if (missing.length === 0) {
      throw new AppError(
        `${AGENT_LABEL[to.agent]} already reads ${rules.length === 1 ? 'that rule' : 'those rules'}.`,
        400
      );
    }
    // A give never takes a rule out of its file or a note away.
    for (const rule of missing) {
      const target = giveTarget(rule, to.agent, items, where);
      if (target === null) {
        throw new AppError(
          `${AGENT_LABEL[to.agent]} keeps no rules file for every project, so Harbor has nowhere to write ${quote(rule.lead.text, 40)} for it. Give it in a project instead.`,
          400
        );
      }
      if (!isNote(rule)) widening.push(rule);
      ops.push({ kind: 'create', text: said(rule), to: target });
    }
    summary = `Gave ${named(missing)} to ${AGENT_LABEL[to.agent]}: added to ${fileList(ops)}`;
  } else if (to.kind === 'every-agent') {
    // "Give to every agent": each rule stays where it is written and goes
    // into a file each other agent reads, made when it is not there. One
    // line in AGENTS.md reaches every agent that reads AGENTS.md.
    const here = where?.agents ?? [
      ...new Set(items.flatMap((i) => i.loadedBy)),
    ];
    const order = AGENT_IDS.filter((a) => here.includes(a));
    const without = new Set<AgentId>();
    for (const rule of rules) {
      const kept = rule.places.some((p) => p.source.kind === 'harbor');
      if (kept || (isNote(rule) && inHarbor(rule, items, said))) continue;
      const given = giveToEach(rule, said(rule), order, items, where);
      for (const agent of given.without) without.add(agent);
      ops.push(...given.ops);
      if (given.ops.length > 0 && !isNote(rule)) widening.push(rule);
    }
    const missed = andList([...without].map((a) => AGENT_LABEL[a]));
    const keeps = without.size === 1 ? 'keeps' : 'keep';
    if (ops.length === 0) {
      const them = rules.length === 1 ? 'that rule' : 'those rules';
      throw new AppError(
        without.size > 0
          ? `${missed} ${keeps} no rules file for every project, and every other agent already reads ${them}.`
          : `Every agent already reads ${them}.`,
        400
      );
    }
    summary = `Gave ${named(rules)} to every agent: added to ${fileList(ops)}`;
    if (without.size > 0) {
      summary += `. ${missed} ${keeps} no rules file for every project`;
    }
  } else {
    const where = to.kind === 'own-project' ? 'own-project' : to;
    const notes = rules.filter(isNote);
    const others = rules.filter((r) => !isNote(r));
    ops = [
      ...relocateOps(others, where),
      // A note given to every agent: a copy in Harbor, unless it has one.
      ...notes
        .filter((r) => !inHarbor(r, items, said))
        .map((r) => harborCopy(r, said(r))),
    ];
    if (to.kind !== 'file') widening = others;
    summary =
      to.kind === 'own-project'
        ? `Gave ${named(rules)} to every agent`
        : `Moved ${named(rules)} to ${targetName(to)}`;
  }
  if (ops.length === 0) {
    throw new AppError(
      `${rules.length === 1 ? 'That rule is' : 'Those rules are'} already there.`,
      400
    );
  }
  const folders = foldersOf(widening, items);
  const reach =
    to.kind === 'agent'
      ? `${AGENT_LABEL[to.agent]} will now`
      : 'Every agent will now';
  const widen: WidenQuestion | null =
    folders.length === 0
      ? null
      : {
          folders,
          message:
            widening.length === 1
              ? `This rule was only for ${folders.join(', ')}. ${reach} read it for the whole project.`
              : `Some of these rules were only for ${folders.join(', ')}. ${reach} read them for the whole project.`,
        };
  const placed = new Map<string, ItemTarget>();
  for (const op of ops) {
    if (op.kind === 'delete') continue;
    placed.set(JSON.stringify(op.to), op.to);
  }
  return { ops, placed: [...placed.values()], widen, summary };
}
