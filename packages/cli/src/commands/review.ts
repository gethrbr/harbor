// `harbor review`: the Review page in the terminal.
//
// On a terminal it walks what is waiting, one item at a time, and each answer is
// sent as it is given, so stopping halfway keeps what was decided. With no
// terminal (an agent, a script) it lists, and `approve` / `dismiss` take ids.

import { createInterface } from 'node:readline/promises';

import { listSpaces, type Space } from '../api.js';
import {
  approveReviewItem,
  approveReviewItems,
  dismissReviewItem,
  listReviewItems,
  signedInSession,
  type ReviewItem,
  type Session,
} from '../console-api.js';
import { age, capped, findById, oneLine, plural, shortId, spaceLabel } from '../console-format.js';
import type { Endpoints } from '../endpoints.js';
import { printable, printableLines } from '../printable.js';
import type { SpacePromptIo } from '../space-choice.js';

export type ReviewAction = 'walk' | 'list' | 'approve' | 'dismiss';

export interface ReviewOptions {
  readonly endpoints: Endpoints;
  readonly action: ReviewAction;
  /** The ids `approve` and `dismiss` act on. */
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
}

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

/** What lands if it is approved: a rule's body or a memory's text. */
function itemText(item: ReviewItem): string {
  if (item.type === 'FACT' && item.fact) {
    return `${item.fact.name}: ${item.fact.content}`;
  }
  return item.body;
}

function toRow(item: ReviewItem, spaces: readonly Space[]): ReviewRow {
  const source = item.sourceType ? (SOURCE[item.sourceType] ?? `from ${item.sourceType.toLowerCase().replace(/_/g, ' ')}`) : '';
  return {
    id: item.id,
    shortId: shortId(item.id),
    kind: KIND[item.type] ?? item.type,
    space: spaceLabel(item.spaceId, spaces),
    text: itemText(item),
    from: [source, age(item.createdAt)].filter(Boolean).join(', '),
  };
}

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function runReview(opts: ReviewOptions): Promise<ReviewResult> {
  const session = await signedInSession(opts.endpoints);
  const [items, spaces] = await Promise.all([
    listReviewItems(session),
    listSpaces(session.apiUrl, session.token, session.workspaceId),
  ]);
  const base = { action: opts.action, approved: 0, dismissed: 0, skipped: 0, failures: [] as string[] };

  if (opts.action === 'list' || items.length === 0) {
    return { ...base, waiting: items.map((i) => toRow(i, spaces)) };
  }
  if (opts.action === 'walk') return walk(session, items, spaces, opts.io);

  const picked = opts.all
    ? items
    : opts.ids.map((id) => findById(items, id, 'item waiting for review', 'harbor review --list'));
  const done = new Set<string>();
  const failures: string[] = [];
  if (opts.action === 'approve') {
    const result = await approveReviewItems(session, picked.map((i) => i.id));
    if (result.failed > 0) failures.push(`${plural(result.failed, 'item')} not approved: ${result.firstError ?? 'the server refused'}`);
    // Which ones landed is the list read again, not a guess from the counts.
    const after = new Set((await listReviewItems(session)).map((i) => i.id));
    const left = items.filter((i) => after.has(i.id));
    return { ...base, approved: result.approved, failures, waiting: left.map((i) => toRow(i, spaces)) };
  }
  for (const item of picked) {
    try {
      await dismissReviewItem(session, item.id);
      done.add(item.id);
    } catch (err) {
      failures.push(`${shortId(item.id)}: ${reason(err)}`);
    }
  }
  const left = items.filter((i) => !done.has(i.id));
  return { ...base, dismissed: done.size, failures, waiting: left.map((i) => toRow(i, spaces)) };
}

/** One item at a time; each answer is sent before the next item shows. */
async function walk(
  session: Session,
  items: readonly ReviewItem[],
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

  let approved = 0;
  let dismissed = 0;
  let skipped = 0;
  const failures: string[] = [];
  const left: ReviewItem[] = [];
  say(`${plural(items.length, 'item')} waiting for review.`);
  try {
    for (const [index, item] of items.entries()) {
      const row = toRow(item, spaces);
      say('');
      say(`[${index + 1}/${items.length}] ${row.kind}  ·  ${row.space === 'all Spaces' ? 'all Spaces' : `Space "${row.space}"`}  ·  ${row.from}  ·  id ${row.shortId}`);
      for (const line of printableLines(row.text).split('\n')) say(`  ${line}`);
      let answered = false;
      while (!answered) {
        const answer = await ask('  (a)pprove  (e)dit  (d)ismiss  (s)kip  (q)uit > ');
        const key = answer?.trim().toLowerCase().charAt(0) ?? 'q';
        if (key === 'q') {
          left.push(...items.slice(index));
          return { action: 'walk', waiting: left.map((i) => toRow(i, spaces)), approved, dismissed, skipped, failures };
        }
        try {
          if (key === 'a') {
            await approveReviewItem(session, item);
            approved += 1;
            say('  Approved. Agents get it from their next session.');
          } else if (key === 'e') {
            const text = (await ask('  New text (Enter keeps it as it is): '))?.trim();
            if (text === undefined) continue;
            await approveReviewItem(session, item, text === '' ? undefined : text);
            approved += 1;
            say('  Approved with your text. Agents get it from their next session.');
          } else if (key === 'd') {
            await dismissReviewItem(session, item.id);
            dismissed += 1;
            say('  Dismissed.');
          } else if (key === 's' || key === '') {
            skipped += 1;
            left.push(item);
          } else {
            say('  Type a, e, d, s or q.');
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
  return { action: 'walk', waiting: left.map((i) => toRow(i, spaces)), approved, dismissed, skipped, failures };
}

export function renderReview(result: ReviewResult, options: { readonly all?: boolean } = {}): string {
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
