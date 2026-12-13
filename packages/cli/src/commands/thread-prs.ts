/**
 * The pull requests a chat worked on, whatever folder or branch they came from: the
 * ones it opened, merged, checked or looked at with `gh pr`, and the pull request URLs
 * those `gh pr` calls printed (`gh pr create` prints the new one). Read on the pass over
 * the transcript's tool calls that finds the edited files (`thread.ts`), so it costs no
 * pass of its own.
 *
 * A numbered call's repo is the one it names (`-R/--repo`, a URL, `GH_REPO=`), else the
 * origin of the folder it ran in, else the chat's own repo (the folder may be a worktree
 * the agent has removed since). Only github.com pull requests are kept.
 */
import { gitTopLevel } from '../knowledge/discover.js';
import { originOnDisk } from '../knowledge/tree.js';

import { commandDirs } from './thread-working.js';

/** What the chat did to a pull request, in `gh pr`'s words. */
export type ThreadPrAction = 'opened' | 'viewed' | 'checked' | 'merged' | 'readied' | 'edited' | 'commented' | 'reviewed' | 'closed' | 'reopened';

/** A pull request the chat worked on. */
export interface ThreadPr {
  /** `owner/name` on GitHub. */
  readonly repo: string;
  readonly number: number;
  /** `https://github.com/<owner>/<name>/pull/<n>`. */
  readonly url: string;
  /** When the chat first and last touched it, ISO. */
  readonly firstAt: string;
  readonly lastAt: string;
  /** What it did, each once, in the order first done. */
  readonly did: readonly ThreadPrAction[];
}

/** Collects a chat's pull requests while a pass reads its tool calls and their results. */
export interface PrTracker {
  /** The chat's own folder, from a row that names it; the first one named is kept. */
  start(cwd: unknown): void;
  /** A shell command the agent ran (in `cwd` when the row says), under the call's id. */
  command(command: unknown, at: unknown, cwd?: unknown, callId?: unknown): void;
  /** What a call printed: read only for a call whose `gh pr` named no pull request. */
  result(callId: unknown, text: unknown, at: unknown): void;
  /** The chat's pull requests, the one it touched last first. */
  done(): ThreadPr[];
}

const VERBS: Readonly<Record<string, ThreadPrAction>> = {
  create: 'opened',
  new: 'opened',
  view: 'viewed',
  checks: 'checked',
  merge: 'merged',
  ready: 'readied',
  edit: 'edited',
  comment: 'commented',
  review: 'reviewed',
  close: 'closed',
  reopen: 'reopened',
};

/** Flags whose value could pass for a pull request number, per verb ('*' for all). */
const NUMBER_VALUED: Readonly<Record<string, ReadonlySet<string>>> = {
  '*': new Set(['-R', '--repo', '-i', '--interval', '-L', '--limit', '--milestone', '-t', '--title', '-b', '--body', '-F', '--body-file']),
  create: new Set(['-m', '-B', '--base', '-H', '--head', '-l', '--label', '-a', '--assignee', '-r', '--reviewer', '-p', '--project', '-T', '--template']),
  edit: new Set(['-m', '-B', '--base']),
};

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const PR_URL = /https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)\b/;

/** Pull requests kept per chat at most; past it, the ones touched longest ago go. */
const PRS_MAX = 50;
/** Calls waiting for their result at most. */
const PENDING_MAX = 200;

/** `owner/name` from what `-R`, `GH_REPO` or a URL gives: `o/n`, `github.com/o/n`, a remote URL. */
export function repoOf(raw: string): string | null {
  const text = raw.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  if (REPO.test(text)) return text;
  const match = /^(?:https?:\/\/|ssh:\/\/)?(?:[^@/]+@)?(?:www\.)?github\.com[:/]+([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/i.exec(text);
  return match ? `${match[1]}/${match[2]}` : null;
}

/** A command with the bodies of its here-documents taken out: they are text, not commands. */
function withoutHeredocs(command: string): string {
  return command.replace(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, '<<HEREDOC');
}

/** A command's simple commands, each as its words with the quotes taken off. */
export function shellCommands(command: string): string[][] {
  const text = withoutHeredocs(command);
  const out: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  const endWord = (): void => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length > 0) out.push(words);
    words = [];
  };
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at] ?? '';
    if (char === "'") {
      const close = text.indexOf("'", at + 1);
      const end = close < 0 ? text.length : close;
      word += text.slice(at + 1, end);
      inWord = true;
      at = end;
    } else if (char === '"') {
      let at2 = at + 1;
      while (at2 < text.length && text[at2] !== '"') {
        if (text[at2] === '\\' && at2 + 1 < text.length) at2 += 1;
        word += text[at2] ?? '';
        at2 += 1;
      }
      inWord = true;
      at = at2;
    } else if (char === '\\' && at + 1 < text.length) {
      if (text[at + 1] !== '\n') {
        word += text[at + 1] ?? '';
        inWord = true;
      }
      at += 1;
    } else if (char === ' ' || char === '\t') {
      endWord();
    } else if (char === '\n' || char === ';' || char === '|' || char === '&' || char === '(' || char === ')') {
      endCommand();
    } else {
      word += char;
      inWord = true;
    }
  }
  endCommand();
  return out;
}

/** One `gh pr <verb>` call: what it did, to which pull request (when it says), in which repo (when it says). */
export interface GhPrCall {
  readonly action: ThreadPrAction;
  readonly number: number | null;
  readonly repo: string | null;
}

/** The `gh pr` calls in a command. `gh pr list` and `status` are left out: listing is not working on one. */
export function ghPrCalls(command: string): GhPrCall[] {
  const out: GhPrCall[] = [];
  for (const words of shellCommands(command)) {
    const gh = words.findIndex((word, at) => (word === 'gh' || word.endsWith('/gh')) && words[at + 1] === 'pr');
    if (gh < 0) continue;
    const verb = words[gh + 2] ?? '';
    const action = VERBS[verb];
    if (action === undefined) continue;
    let repo: string | null = null;
    for (const word of words.slice(0, gh)) {
      if (word.startsWith('GH_REPO=')) repo = repoOf(word.slice('GH_REPO='.length));
    }
    const valued = (flag: string): boolean => NUMBER_VALUED['*']?.has(flag) === true || NUMBER_VALUED[verb]?.has(flag) === true;
    let number: number | null = null;
    const args = words.slice(gh + 3);
    for (let at = 0; at < args.length; at += 1) {
      const word = args[at] ?? '';
      const [flag, inline] = word.startsWith('-') && word.includes('=') ? [word.slice(0, word.indexOf('=')), word.slice(word.indexOf('=') + 1)] : [word, null];
      if (flag === '-R' || flag === '--repo') {
        const value = inline ?? args[at + 1] ?? '';
        repo = repoOf(value) ?? repo;
        if (inline === null) at += 1;
        continue;
      }
      if (word.startsWith('-')) {
        if (inline === null && valued(flag)) at += 1;
        continue;
      }
      if (number !== null) continue;
      const url = PR_URL.exec(word);
      if (url !== null && url.index === 0) {
        repo = `${url[1]}/${url[2]}`;
        number = Number(url[3]);
        continue;
      }
      const bare = /^#?(\d+)$/.exec(word);
      if (bare !== null) number = Number(bare[1]);
    }
    if (number !== null && (!Number.isSafeInteger(number) || number <= 0)) number = null;
    out.push({ action, number, repo });
  }
  return out;
}

interface Sighting {
  readonly number: number;
  /** Named by the call or its output; null to read off `dir`. */
  readonly repo: string | null;
  readonly dir: string | null;
  readonly at: string;
  readonly action: ThreadPrAction;
}

interface Pending {
  readonly actions: readonly ThreadPrAction[];
  readonly repo: string | null;
}

/** A fresh tracker for one read of one chat. */
export function prTracker(): PrTracker {
  let startCwd: string | null = null;
  let sightings: Sighting[] = [];
  const pending = new Map<string, Pending>();
  const see = (sighting: Sighting): void => {
    sightings.push(sighting);
    if (sightings.length > PRS_MAX * 40) sightings = sightings.slice(-PRS_MAX * 20);
  };
  const timeOf = (at: unknown): string | null => (typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : null);
  return {
    start(cwd) {
      if (startCwd === null && typeof cwd === 'string' && cwd.startsWith('/')) startCwd = cwd;
    },
    command(command, at, cwd, callId) {
      const when = timeOf(at);
      if (typeof command !== 'string' || when === null || !command.includes('pr')) return;
      const calls = ghPrCalls(command);
      if (calls.length === 0) return;
      const from = typeof cwd === 'string' && cwd.startsWith('/') ? cwd : startCwd;
      const dir = commandDirs(command, from).find((each) => each.how === 'cd')?.dir ?? from;
      const unnumbered: ThreadPrAction[] = [];
      let unnumberedRepo: string | null = null;
      for (const call of calls) {
        if (call.number === null) {
          if (!unnumbered.includes(call.action)) unnumbered.push(call.action);
          unnumberedRepo ??= call.repo;
          continue;
        }
        see({ number: call.number, repo: call.repo, dir, at: when, action: call.action });
      }
      if (unnumbered.length > 0 && typeof callId === 'string' && callId !== '') {
        pending.set(callId, { actions: unnumbered, repo: unnumberedRepo });
        if (pending.size > PENDING_MAX) pending.delete(pending.keys().next().value ?? '');
      }
    },
    result(callId, text, at) {
      if (typeof callId !== 'string') return;
      const waiting = pending.get(callId);
      if (waiting === undefined) return;
      pending.delete(callId);
      const when = timeOf(at);
      if (typeof text !== 'string' || when === null) return;
      // The first pull request URL is the call's own: `gh pr create` ends with it, and
      // `gh pr view` prints it before the body (which may link to others).
      const url = PR_URL.exec(text);
      if (url === null) return;
      const repo = `${url[1]}/${url[2]}`;
      for (const action of waiting.actions) see({ number: Number(url[3]), repo, dir: null, at: when, action });
    },
    done() {
      if (sightings.length === 0) return [];
      const origins = new Map<string, string | null>();
      const repoIn = (dir: string | null): string | null => {
        if (dir === null) return null;
        let repo = origins.get(dir);
        if (repo === undefined) {
          const top = gitTopLevel(dir);
          const origin = top === null ? null : originOnDisk(top);
          repo = origin === null ? null : repoOf(origin);
          origins.set(dir, repo);
        }
        return repo;
      };
      const home = repoIn(startCwd);
      const byKey = new Map<string, { repo: string; number: number; firstAt: string; lastAt: string; did: ThreadPrAction[] }>();
      for (const sighting of sightings) {
        const repo = sighting.repo ?? repoIn(sighting.dir) ?? home;
        if (repo === null) continue;
        const key = `${repo.toLowerCase()}#${sighting.number}`;
        const known = byKey.get(key);
        if (known === undefined) {
          byKey.set(key, { repo, number: sighting.number, firstAt: sighting.at, lastAt: sighting.at, did: [sighting.action] });
          continue;
        }
        if (Date.parse(sighting.at) < Date.parse(known.firstAt)) known.firstAt = sighting.at;
        if (Date.parse(sighting.at) > Date.parse(known.lastAt)) known.lastAt = sighting.at;
        if (!known.did.includes(sighting.action)) known.did.push(sighting.action);
        // A repo the call or GitHub named beats one read off a folder.
        if (sighting.repo !== null) known.repo = sighting.repo;
      }
      return [...byKey.values()]
        .sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt) || b.number - a.number)
        .slice(0, PRS_MAX)
        .map((each) => ({ ...each, url: `https://github.com/${each.repo}/pull/${each.number}` }));
    },
  };
}
