// `harbor review`: the Review page in the terminal.
//
// On a terminal it walks what is waiting, one item at a time, and each answer is
// sent as it is given, so stopping halfway keeps what was decided. With no
// terminal (an agent, a script) it lists, and `approve` / `dismiss` take ids.
//
// What waits is what the page's inbox lists: proposals, draft rules and memories,
// and edits agents made to how-tos that wait for a person. Each family is decided
// on the route the page uses (`inbox-batch.ts`), so the two doors never differ.
// `keep` and `confirm` are the page's stale queues; `edit` approves with new words.

import { createInterface } from 'node:readline/promises';

import { ApiError, listSpaces, type Space } from '../api.js';
import {
  approveDrafts,
  approveReviewItem,
  approveReviewItems,
  archiveKnowledge,
  decideHowToEdit,
  dismissReviewItems,
  editKnowledge,
  listHeldHowToEdits,
  listKnowledge,
  listQueues,
  listReviewItems,
  markReviewed,
  signedInSession,
  type HeldHowToEdit,
  type KnowledgeRow,
  type ReviewItem,
  type Session,
} from '../console-api.js';
import { age, capped, ConsoleUsageError, findById, oneLine, plural, shortId, spaceLabel } from '../console-format.js';
import type { Endpoints } from '../endpoints.js';
import { printable, printableLines } from '../printable.js';
import type { SpacePromptIo } from '../space-choice.js';

export type ReviewAction = 'walk' | 'list' | 'approve' | 'dismiss' | 'edit' | 'keep' | 'confirm';

export interface ReviewOptions {
  readonly endpoints: Endpoints;
  readonly action: ReviewAction;
  /** The ids `approve`, `dismiss`, `keep` and `confirm` act on; `edit` takes an id then its new words. */
  readonly ids: readonly string[];
  /** `approve --all`. */
  readonly all: boolean;
  readonly io?: SpacePromptIo;
}

/** One waiting item as the list prints it, and as `--json` returns it. */
export interface ReviewRow {
  readonly id: string;
  readonly shortId: string;
  readonly kind: string;
  readonly space: string;
  readonly text: string;
  readonly from: string;
}

export interface ReviewResult {
  readonly action: ReviewAction;
  /** What is still waiting when the command ends. */
  readonly waiting: readonly ReviewRow[];
  readonly approved: number;
  readonly dismissed: number;
  readonly skipped: number;
  /** One line per item the server refused, with its reason. */
  readonly failures: readonly string[];
  /** `keep` and `confirm`: what was done, or what waits, in words. */
  readonly done?: string;
}

/** One thing waiting, from whichever of the page's three lists it is on. */
type Waiting =
  | { readonly family: 'proposal'; readonly id: string; readonly item: ReviewItem }
  | { readonly family: 'draft'; readonly id: string; readonly row: KnowledgeRow }
  | { readonly family: 'how-to'; readonly id: string; readonly edit: HeldHowToEdit };

const KIND: Record<string, string> = {
  CONVENTION: 'Rule',
  FACT: 'Memory',
  PATTERN: 'Pattern',
  GOTCHA: 'Gotcha',
};

const SOURCE: Record<string, string> = {
  CHAT: 'from a session',
  MANUAL: 'added by hand',
  PR_REVIEW: 'from a PR review',
};

/** A held how-to edit's id: the how-to's, then its version, so its tail tells versions apart. */
const howToEditId = (edit: HeldHowToEdit): string => `${edit.howToId}v${edit.version}`;

/** What lands if it is approved: a rule's body or a memory's text. */
function itemText(item: ReviewItem): string {
  if (item.type === 'FACT' && item.fact) {
    return `${item.fact.name}: ${item.fact.content}`;
  }
  return item.body;
}

function toRow(waiting: Waiting, spaces: readonly Space[]): ReviewRow {
  const base = { id: waiting.id, shortId: shortId(waiting.id) };
  switch (waiting.family) {
    case 'proposal': {
      const { item } = waiting;
      const source = item.sourceType
        ? (SOURCE[item.sourceType] ?? `from ${item.sourceType.toLowerCase().replace(/_/g, ' ')}`)
        : '';
      return {
        ...base,
        kind: KIND[item.type] ?? item.type,
        space: spaceLabel(item.spaceId, spaces),
        text: itemText(item),
        from: [source, age(item.createdAt)].filter(Boolean).join(', '),
      };
    }
    case 'draft':
      return {
        ...base,
        kind: waiting.row.kind === 'rule' ? 'Draft rule' : 'Draft memory',
        space: spaceLabel(waiting.row.spaceId, spaces),
        text: waiting.row.text,
        from: ['a draft', age(waiting.row.createdAt)].filter(Boolean).join(', '),
      };
    case 'how-to': {
      const { edit } = waiting;
      const live = edit.liveVersion > 0 ? `, agents get version ${edit.liveVersion} until you decide` : ', not live yet';
      return {
        ...base,
        kind: 'How-to edit',
        space: printable(edit.spaceName),
        text: `${edit.title}: version ${edit.version}${live}`,
        from: ['an agent edit', age(edit.createdAt)].filter(Boolean).join(', '),
      };
    }
  }
}

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A list an older app does not have yet reads as empty, so review still works there. */
async function orNone<T>(read: Promise<T[]>): Promise<T[]> {
  try {
    return await read;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return [];
    throw err;
  }
}

/** Everything waiting, in the page's order: proposals, drafts, then how-to edits. */
async function readWaiting(session: Session): Promise<Waiting[]> {
  const [items, drafts, edits] = await Promise.all([
    listReviewItems(session),
    orNone(listKnowledge(session, 'DRAFT')),
    orNone(listHeldHowToEdits(session)),
  ]);
  return [
    ...items.map((item): Waiting => ({ family: 'proposal', id: item.id, item })),
    ...(drafts ?? []).map((row): Waiting => ({ family: 'draft', id: row.id, row })),
    ...(edits ?? []).map((edit): Waiting => ({ family: 'how-to', id: howToEditId(edit), edit })),
  ];
}

export async function runReview(opts: ReviewOptions): Promise<ReviewResult> {
  const session = await signedInSession(opts.endpoints);
  const base = { action: opts.action, approved: 0, dismissed: 0, skipped: 0, failures: [] as string[] };
  if (opts.action === 'keep' || opts.action === 'confirm') {
    return { ...base, waiting: [], done: await keepOrConfirm(session, opts.action, opts.ids) };
  }
  const [waiting, spaces] = await Promise.all([
    readWaiting(session),
    listSpaces(session.apiUrl, session.token, session.workspaceId),
  ]);
  const rows = (list: readonly Waiting[]): ReviewRow[] => list.map((w) => toRow(w, spaces));

  if (opts.action === 'list' || waiting.length === 0) {
    return { ...base, waiting: rows(waiting) };
  }
  if (opts.action === 'walk') return walk(session, waiting, spaces, opts.io);
  if (opts.action === 'edit') return editThenApprove(session, waiting, spaces, opts.ids);

  const picked = opts.all
    ? waiting
    : [
        ...new Map(
          opts.ids.map((id) => findById(waiting, id, 'item waiting for review', 'harbor review --list')).map((w) => [w.id, w])
        ).values(),
      ];
  const outcome = opts.action === 'approve' ? await approveAll(session, picked) : await dismissAll(session, picked);
  // Which ones landed is the lists read again, not a guess from the counts.
  const after = new Set((await readWaiting(session)).map((w) => w.id));
  const left = waiting.filter((w) => after.has(w.id));
  return {
    ...base,
    ...(opts.action === 'approve' ? { approved: outcome.done } : { dismissed: outcome.done }),
    failures: outcome.failures,
    waiting: rows(left),
  };
}

interface BatchOutcome {
  readonly done: number;
  readonly failures: string[];
}

/** Approve a mixed pick, each family on its own route, as the page's batch does. */
async function approveAll(session: Session, picked: readonly Waiting[]): Promise<BatchOutcome> {
  const failures: string[] = [];
  let done = 0;
  const proposals = picked.flatMap((w) => (w.family === 'proposal' ? [w.item.id] : []));
  if (proposals.length > 0) {
    const result = await approveReviewItems(session, proposals);
    done += result.approved;
    if (result.failed > 0) failures.push(`${plural(result.failed, 'item')} not approved: ${result.firstError ?? 'the server refused'}`);
  }
  const drafts = picked.flatMap((w) => (w.family === 'draft' ? [w.row] : []));
  if (drafts.length > 0) {
    try {
      await approveDrafts(session, drafts);
      done += drafts.length;
    } catch (err) {
      failures.push(`${plural(drafts.length, 'draft')} not approved: ${reason(err)}`);
    }
  }
  for (const w of picked) {
    if (w.family !== 'how-to') continue;
    try {
      await decideHowToEdit(session, w.edit, 'approve');
      done += 1;
    } catch (err) {
      failures.push(`${shortId(w.id)}: ${reason(err)}`);
    }
  }
  return { done, failures };
}

/** Dismiss a mixed pick: proposals in bulk, a draft archived, a how-to edit rejected. */
async function dismissAll(session: Session, picked: readonly Waiting[]): Promise<BatchOutcome> {
  const failures: string[] = [];
  let done = 0;
  const proposals = picked.flatMap((w) => (w.family === 'proposal' ? [w.item.id] : []));
  if (proposals.length > 0) {
    const result = await dismissReviewItems(session, proposals);
    done += result.dismissed;
    if (result.failed > 0) failures.push(`${plural(result.failed, 'item')} not dismissed: ${result.firstError ?? 'the server refused'}`);
  }
  for (const w of picked) {
    if (w.family === 'proposal') continue;
    try {
      // A draft's dismiss is the archive its row's own Dismiss sends.
      if (w.family === 'draft') await archiveKnowledge(session, w.row);
      else await decideHowToEdit(session, w.edit, 'reject');
      done += 1;
    } catch (err) {
      failures.push(`${shortId(w.id)}: ${reason(err)}`);
    }
  }
  return { done, failures };
}

/** One answer in the walk: its failures turned into the error the walk reports. */
async function oneAnswer(run: Promise<BatchOutcome>): Promise<void> {
  const outcome = await run;
  const [first] = outcome.failures;
  if (first !== undefined) throw new Error(first);
}

/** Approve one waiting item with new words: a proposal's or a draft's. */
async function approveWithText(session: Session, waiting: Waiting, text: string): Promise<void> {
  if (waiting.family === 'proposal') {
    await approveReviewItem(session, waiting.item, text);
    return;
  }
  if (waiting.family === 'draft') {
    await editKnowledge(session, waiting.row, text);
    await approveDrafts(session, [waiting.row]);
    return;
  }
  throw new ConsoleUsageError('A how-to edit is approved or dismissed as it is. Read it first with: harbor howtos show <id>');
}

/** The walk's (a)pprove of one item: a proposal on its own Approve, as its row's button sends it. */
async function approveOne(session: Session, waiting: Waiting): Promise<void> {
  if (waiting.family === 'proposal') {
    await approveReviewItem(session, waiting.item);
    return;
  }
  await oneAnswer(approveAll(session, [waiting]));
}

/** `edit <id> "<text>"`: the walk's (e)dit, with no terminal. */
async function editThenApprove(
  session: Session,
  waiting: readonly Waiting[],
  spaces: readonly Space[],
  args: readonly string[]
): Promise<ReviewResult> {
  const [id, ...words] = args;
  const text = words.join(' ').trim();
  if (id === undefined || text === '') throw new ConsoleUsageError('harbor review edit <id> "<new text>"');
  const picked = findById(waiting, id, 'item waiting for review', 'harbor review --list');
  await approveWithText(session, picked, text);
  const left = waiting.filter((w) => w.id !== picked.id);
  return { action: 'edit', approved: 1, dismissed: 0, skipped: 0, failures: [], waiting: left.map((w) => toRow(w, spaces)) };
}

/** `keep <id>` (a rule no agent used) and `confirm <id>` (a rule to check again): `lastReviewedAt` now. */
async function keepOrConfirm(session: Session, action: 'keep' | 'confirm', ids: readonly string[]): Promise<string> {
  const queues = await listQueues(session);
  const lane = action === 'keep' ? queues.pruning : queues.verification;
  if (ids.length === 0) {
    if (lane.length === 0) {
      return action === 'keep' ? 'No unused rule is waiting to be kept or retired.' : 'No rule is waiting to be checked again.';
    }
    return [
      action === 'keep' ? `${plural(lane.length, 'rule')} no agent used lately:` : `${plural(lane.length, 'rule')} to check are still true:`,
      ...lane.slice(0, 30).map((r) => `  ${shortId(r.id)}  ${oneLine(r.title, 70)}`),
      action === 'keep'
        ? 'Keep one: harbor review keep <id>   Retire one: harbor rules rm <id>'
        : 'Still true: harbor review confirm <id>   Not any more: harbor rules rm <id>',
    ].join('\n');
  }
  const picked = ids.map((id) =>
    findById(lane, id, action === 'keep' ? 'unused rule' : 'rule to check', `harbor review ${action}`)
  );
  for (const row of picked) await markReviewed(session, row);
  const one = picked.length === 1;
  return action === 'keep'
    ? `Kept ${plural(picked.length, 'rule')}. ${one ? 'It stays, and stops' : 'They stay, and stop'} being suggested for retirement.`
    : `Confirmed ${plural(picked.length, 'rule')}. ${one ? 'It stays' : 'They stay'}, and the review clock restarts.`;
}

/** One item at a time; each answer is sent before the next item shows. */
async function walk(
  session: Session,
  items: readonly Waiting[],
  spaces: readonly Space[],
  io: SpacePromptIo = { input: process.stdin, output: process.stdout }
): Promise<ReviewResult> {
  const rl = createInterface({ input: io.input, output: io.output, terminal: io.terminal });
  const say = (line: string): void => {
    io.output.write(`${line}\n`);
  };
  // Ctrl+C and Ctrl+D both mean stop here: what was already answered stays sent.
  const closed = new Promise<null>((resolve) => rl.once('close', () => resolve(null)));
  rl.once('SIGINT', () => rl.close());
  const ask = (q: string): Promise<string | null> => Promise.race([rl.question(q), closed]);
  const rowsOf = (list: readonly Waiting[]): ReviewRow[] => list.map((w) => toRow(w, spaces));

  let approved = 0;
  let dismissed = 0;
  let skipped = 0;
  const failures: string[] = [];
  const left: Waiting[] = [];
  say(`${plural(items.length, 'item')} waiting for review.`);
  try {
    for (const [index, item] of items.entries()) {
      const row = toRow(item, spaces);
      const editable = item.family !== 'how-to';
      say('');
      say(`[${index + 1}/${items.length}] ${row.kind}  ·  ${row.space === 'all Spaces' ? 'all Spaces' : `Space "${row.space}"`}  ·  ${row.from}  ·  id ${row.shortId}`);
      for (const line of printableLines(row.text).split('\n')) say(`  ${line}`);
      let answered = false;
      while (!answered) {
        const answer = await ask(
          editable ? '  (a)pprove  (e)dit  (d)ismiss  (s)kip  (q)uit > ' : '  (a)pprove  (d)ismiss  (s)kip  (q)uit > '
        );
        const key = answer?.trim().toLowerCase().charAt(0) ?? 'q';
        if (key === 'q') {
          left.push(...items.slice(index));
          return { action: 'walk', waiting: rowsOf(left), approved, dismissed, skipped, failures };
        }
        try {
          if (key === 'a') {
            await approveOne(session, item);
            approved += 1;
            say(item.family === 'how-to' ? '  Approved. Agents get this version from now on.' : '  Approved. Agents get it from their next session.');
          } else if (key === 'e' && editable) {
            const text = (await ask('  New text (Enter keeps it as it is): '))?.trim();
            if (text === undefined) continue;
            if (text === '') await approveOne(session, item);
            else await approveWithText(session, item, text);
            approved += 1;
            say('  Approved with your text. Agents get it from their next session.');
          } else if (key === 'd') {
            await oneAnswer(dismissAll(session, [item]));
            dismissed += 1;
            say('  Dismissed.');
          } else if (key === 's' || key === '') {
            skipped += 1;
            left.push(item);
          } else {
            say(editable ? '  Type a, e, d, s or q.' : '  Type a, d, s or q.');
            continue;
          }
        } catch (err) {
          failures.push(`${row.shortId}: ${reason(err)}`);
          say(`  Not sent: ${reason(err)}. It stays waiting.`);
          left.push(item);
        }
        answered = true;
      }
    }
  } finally {
    rl.close();
  }
  return { action: 'walk', waiting: rowsOf(left), approved, dismissed, skipped, failures };
}

export function renderReview(result: ReviewResult, options: { readonly all?: boolean } = {}): string {
  if (result.done !== undefined) return printableLines(result.done);
  const lines: string[] = [];
  if (result.action === 'list') {
    if (result.waiting.length === 0) return 'Nothing is waiting for review.';
    lines.push(`${plural(result.waiting.length, 'item')} waiting for review.`, '');
    const { shown, more } = capped(result.waiting, options.all === true, 'Work through them: harbor review');
    const kindWidth = Math.max(...shown.map((r) => r.kind.length));
    const spaceWidth = Math.min(16, Math.max(...shown.map((r) => r.space.length)));
    for (const r of shown) {
      lines.push(`  ${r.shortId}  ${r.kind.padEnd(kindWidth)}  ${oneLine(r.space, 16).padEnd(spaceWidth)}  ${oneLine(r.text, 60)}`);
    }
    if (more !== null) lines.push(more);
    lines.push(
      '',
      'Approve:  harbor review approve <id> [<id> ...]   or   harbor review approve --all',
      'Dismiss:  harbor review dismiss <id> [<id> ...]',
      'One at a time, with edits:  harbor review   (in a terminal)'
    );
    return lines.join('\n');
  }
  const touched = result.approved + result.dismissed + result.skipped + result.failures.length;
  if (touched === 0 && result.waiting.length === 0) return 'Nothing is waiting for review.';
  const parts = [
    result.approved > 0 ? `${result.approved} approved` : null,
    result.dismissed > 0 ? `${result.dismissed} dismissed` : null,
    result.skipped > 0 ? `${result.skipped} skipped` : null,
  ].filter(Boolean);
  lines.push(parts.length > 0 ? `Done: ${parts.join(', ')}.` : 'Nothing was changed.');
  for (const failure of result.failures) lines.push(`  ✗ ${printable(failure)}`);
  if (result.waiting.length > 0) {
    lines.push(`${plural(result.waiting.length, 'item')} still waiting: harbor review`);
  }
  return lines.join('\n');
}
