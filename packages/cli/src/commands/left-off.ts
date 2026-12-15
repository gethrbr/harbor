// `harbor threads --left-off [--cwd <dir>] [--json]`
//
// "Where you left off" in this folder's repo: the person's last chats there, any agent, as
// the prompt hook would brief a new chat's agent with them (`hooks/_left-off.mjs`). Harbor
// Code shows it as a card at the top of a new chat, with "Don't carry this". Local only: it
// reads this machine's handoff snapshots and sends nothing.

// @ts-expect-error - a plain `.mjs` hook module with no types, typed by the interfaces below.
// prettier-ignore
import * as untypedLeftOff from '../../hooks/_left-off.mjs';

import { effectiveOrigin } from '../origin.js';
import { handoffDir } from '../paths.js';
import { printable } from '../printable.js';
import { readSyncedConfig } from '../state.js';

/** One earlier chat, as the brief names it. */
export interface LeftOffChat {
  readonly vendor: string;
  readonly sessionId: string;
  /** When it was last seen (ISO). */
  readonly at: string;
  /** Its first ask, cut. */
  readonly title: string;
  /** The start of its last reply, plain text; its last ask when no reply was kept (`summaryFrom`). */
  readonly summary: string;
  /** `asks` for a chat whose agent hands the hooks no reply (`codex exec`). */
  readonly summaryFrom: 'reply' | 'asks';
  /** The agent's own plan, its last to-do list (at most 12 steps), or null when it kept none. */
  readonly plan: ReadonlyArray<{ readonly text: string; readonly done: boolean }> | null;
  /** The names of the files it changed, at most six, first touched first. */
  readonly files: readonly string[];
  /** How many plan steps are not done. */
  readonly open: number;
}

export interface LeftOffResult {
  /** The repo the chats were read for; `''` in a folder Harbor does not follow. */
  readonly originUrl: string;
  /** Newest first, at most three, none older than a week; sessions of one chat are one. */
  readonly chats: readonly LeftOffChat[];
  /**
   * The exact `<left_off>` text the agent gets with these chats, or null with none. Rules
   * learned since are added by the prompt hook when the message goes (the server names them).
   */
  readonly block: string | null;
}

interface LeftOffModule {
  leftOffChats(where: {
    originUrl: string;
    sessionId: string;
    exclude?: readonly string[];
    dir?: string;
    now?: number;
  }): LeftOffChat[];
  leftOffBlock(chats: readonly LeftOffChat[], learned: null, now?: number): string | null;
}

const leftOff = untypedLeftOff as LeftOffModule;

/**
 * The chats a new chat in `cwd` would be briefed with. `sessionId` and `exclude` leave chats
 * out (with every session of theirs): the chat being opened, the one open beside it. Read at
 * call time: `dir` defaults to the Harbor folder's `handoff`.
 */
export async function runLeftOff(opts: {
  readonly cwd: string;
  readonly sessionId?: string;
  readonly exclude?: readonly string[];
  readonly dir?: string;
  readonly now?: number;
}): Promise<LeftOffResult> {
  const config = await readSyncedConfig();
  const originUrl = effectiveOrigin(opts.cwd, config?.origins ?? []);
  // Only a repo the hooks would brief: one this machine follows.
  if (originUrl === '' || !(config?.origins ?? []).includes(originUrl)) {
    return { originUrl: '', chats: [], block: null };
  }
  const chats = leftOff.leftOffChats({
    originUrl,
    sessionId: opts.sessionId ?? '',
    exclude: opts.exclude ?? [],
    dir: opts.dir ?? handoffDir(),
    ...(opts.now === undefined ? {} : { now: opts.now }),
  });
  return { originUrl, chats, block: leftOff.leftOffBlock(chats, null, opts.now) };
}

export function renderLeftOff(result: LeftOffResult): string {
  if (result.chats.length === 0) return 'No chat in this repo in the last week that Harbor kept.';
  const lines = ['Where you left off here:'];
  for (const chat of result.chats) {
    lines.push(`  ${printable(chat.at)}  ${printable(chat.vendor)}: ${printable(chat.title)}`);
    lines.push(`      ${chat.summaryFrom === 'reply' ? '' : 'last ask: '}${printable(chat.summary)}`);
    const plan = chat.plan ?? [];
    if (plan.length > 0) {
      const next = plan.find((item) => !item.done);
      const done = plan.length - chat.open;
      lines.push(`      plan: ${done} of ${plan.length} done${next ? `; next: ${printable(next.text)}` : ''}`);
    }
    if (chat.files.length > 0) lines.push(`      files: ${chat.files.map((file) => printable(file)).join(', ')}`);
  }
  return lines.join('\n');
}
