// One write on the item and skill routes, the app's three steps from a
// terminal: the backend decides and makes Harbor's own side, this Mac writes
// the files through the shared applier after showing the diff and asking, and
// `/items/edits/:editId/applied` hears how it went, so it lands in History
// with its Undo (or Harbor takes its side back). `harbor skills` and
// `harbor instructions` / `harbor memory` all write through here.

import { isLocalChange } from './apply/apply.js';
import type { Change } from './apply/changes.js';
import { terminalConfirm } from './apply/terminal-confirm.js';
import { writeChanges, type ScannedMac } from './apply/write-through.js';
import type { ItemWriteResponse } from './contract.js';
import { shortId } from '../console-format.js';
import type { SpacePromptIo } from '../space-choice.js';

/** How the person answers the y/N: `--yes`, a terminal, or neither. */
export interface WriteAsk {
  readonly yes: boolean;
  readonly interactive: boolean;
  readonly io?: SpacePromptIo;
}

/** This Mac's side of a write, swapped by tests. */
export interface WriteMac {
  /** Reads this Mac (nothing is sent) for the files Harbor may change. */
  readonly scan: () => Promise<ScannedMac>;
  readonly home: string;
  /** Where the diff goes before the question. */
  readonly show: (text: string) => void;
}

/** How a write went. `done`: in History. `cancelled` / `failed`: nothing changed. */
export interface WriteResult {
  readonly outcome: 'done' | 'cancelled' | 'failed';
  readonly historyId: string | null;
  /** Every file this Mac changed. */
  readonly wrote: readonly string[];
  readonly message: string;
}

/** A reason as one sentence, whatever its own punctuation. */
function asSentence(reason: string): string {
  const text = reason.trim().replace(/[.!?\s]+$/, '');
  return text === '' ? '' : `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

/**
 * Finish a write the server answered: with no `editId` it is already in
 * History; otherwise write the file side here and report it, so the server
 * records it or takes its own side back. `done` is the first sentence of the
 * success message ("Removed the rule.").
 */
export async function finishWrite(
  answer: ItemWriteResponse,
  report: (editId: string, body: { ok: boolean; error?: string }) => Promise<{ historyId: string | null }>,
  ask: WriteAsk,
  mac: WriteMac,
  done: string
): Promise<WriteResult> {
  const undoLine = (historyId: string | null): string =>
    historyId === null ? '' : ` Undo it: harbor history undo ${shortId(historyId)}`;
  if (answer.editId === null) {
    return { outcome: 'done', historyId: answer.historyId, wrote: [], message: `${done}${undoLine(answer.historyId)}` };
  }
  const changes = answer.changes as readonly Change[];
  const scanned = changes.some(isLocalChange) ? await mac.scan() : { files: new Set<string>() };
  const outcome = await writeChanges(changes, terminalConfirm({ ...ask, home: mac.home, show: mac.show }), scanned, mac.home);
  const applied = await report(answer.editId, outcome.error === undefined ? { ok: outcome.ok } : { ok: outcome.ok, error: outcome.error });
  if (outcome.ok) {
    const wrote = changes.filter(isLocalChange).map((change) => change.path);
    return { outcome: 'done', historyId: applied.historyId, wrote, message: `${done}${undoLine(applied.historyId)}` };
  }
  if (outcome.cancelled) {
    return { outcome: 'cancelled', historyId: null, wrote: [], message: 'Nothing was changed: you said no.' };
  }
  const again = outcome.stale
    ? 'Read this computer again (harbor knowledge --send), then run the same command.'
    : 'Nothing else changed; try again.';
  return {
    outcome: 'failed',
    historyId: null,
    wrote: [],
    message: `The files were not changed. ${asSentence(outcome.error ?? '')} ${again}`.replace(/\s+/g, ' ').trim(),
  };
}
