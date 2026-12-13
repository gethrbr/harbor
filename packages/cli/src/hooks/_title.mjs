// A chat's title, from the person's own asks, with no model: the Threads list, Cmd+K, the
// left-off card and the hook's `<left_off>` text all name a chat by this one rule.
//
// The title is the chat's first substantive ask: a reply ("yes", "ok yalla lets continue",
// "think so", "כן", "יאללה"), a greeting, a slash command, a Harbor command or a pasted
// handoff is skipped. An ask counts with 4 or more meaningful words, or 2 with a question
// mark or an opening verb ("fix the login bug"). It is then made a title: markdown, links,
// paths and code out (a file's name kept), filler ("ok so", "please", "can u", "i want you
// to") off the front, the first letter capital, cut at a word near 48 characters, no stop at
// the end. With no such ask the chat is "<agent> chat in <repo>".
//
// The transcript head is also read here (`transcriptHead`): a snapshot keeps only a session's
// last asks, so its first asks come from the agent's own transcript. Node built-ins only;
// nothing here throws.

import { closeSync, openSync, readSync } from 'node:fs';

/** About how long a title is: cut at the last word that fits. */
export const TITLE_MAX = 48;
/** How much of a transcript's head is read for its first asks and `derived-from` lines. */
const HEAD_BYTES = 128 * 1024;
/** The first asks kept from a transcript head. */
const HEAD_ASKS = 8;

/** Words that only answer, agree, greet or carry on: a message of only these is no title. */
const REPLY_WORDS = new Set(
  [
    'yes', 'yeah', 'yep', 'yup', 'ya', 'yea', 'ok', 'okay', 'k', 'kk', 'sure', 'fine', 'right', 'no', 'nope', 'nah',
    'go', 'goo', 'gooo', 'continue', 'cont', 'proceed', 'next', 'again', 'more', 'resume', 'carry', 'keep', 'going',
    'yalla', 'yala', 'lets', "let's", 'let', 'think', 'so', 'sounds', 'good', 'great', 'cool', 'nice', 'perfect',
    'awesome', 'amazing', 'wow', 'love', 'sexy', 'beautiful', 'lgtm', 'thanks', 'thank', 'thx', 'ty', 'agreed',
    'agree', 'approve', 'approved', 'done', 'hi', 'hey', 'hello', 'yo', 'sup', 'morning', 'please', 'pls', 'plz',
    'do', 'it', 'that', 'this', 'them', 'all', 'both', 'one', 'two', 'three', 'first', 'second', 'the', 'rest',
    'same', 'also', 'too', 'and', 'then', 'now', 'just', 'go ahead', 'ahead', 'on', 'with', 'what', 'about', 'you',
    'u', 'we', 'i', 'me', 'is', 'are', 'a', 'an', 'to', 'of', 'for', 'merge', 'push', 'ship', 'fix', 'fixed',
    'כן', 'לא', 'יאללה', 'יאלה', 'אוקיי', 'אוקי', 'אוק', 'סבבה', 'טוב', 'יופי', 'אחלה', 'מעולה', 'בסדר', 'תמשיך',
    'המשך', 'קדימה', 'תודה', 'היי', 'הי', 'שלום', 'נו', 'וואו', 'מדהים', 'בדיוק', 'נכון', 'תעשה', 'את', 'זה',
    'הכל', 'כל', 'גם', 'עכשיו', 'אז', 'ו', 'בבקשה', 'רגע', 'מגניב', 'מושלם', 'אש',
  ].map((w) => w.toLowerCase())
);

/** Words that carry no subject: not counted as meaningful. */
const STOP_WORDS = new Set([
  ...REPLY_WORDS,
  'be', 'can', 'could', 'would', 'should', 'will', 'my', 'our', 'your', 'its', "it's", 'in', 'at', 'by', 'or',
  'but', 'if', 'as', 'from', 'into', 'there', 'here', 'they', 'he', 'she', 'his', 'her', 'was', 'were', 'been',
  'have', 'has', 'had', 'did', 'does', 'want', 'need', 'like', 'some', 'any', 'how', 'why', 'when', 'where',
  'which', 'who', 'not', 'dont', "don't", 'im', "i'm", 'us', 'btw', 'really', 'very', 'thing', 'things',
  'של', 'על', 'עם', 'אני', 'אתה', 'אנחנו', 'מה', 'איך', 'למה', 'זאת', 'הזה', 'הזאת', 'יש', 'אין', 'רק', 'עוד',
]);

/** Verbs a request opens with: two meaningful words after one are enough. */
const OPENING_VERBS = new Set([
  'add', 'audit', 'build', 'change', 'check', 'clean', 'compare', 'create', 'debug', 'delete', 'deploy', 'design',
  'draft', 'explain', 'find', 'fix', 'generate', 'help', 'implement', 'improve', 'investigate', 'list', 'look',
  'make', 'migrate', 'move', 'open', 'plan', 'post', 'refactor', 'remove', 'rename', 'research', 'review', 'rewrite',
  'run', 'search', 'send', 'set', 'setup', 'show', 'split', 'start', 'summarize', 'test', 'update', 'upgrade',
  'write', 'ship', 'merge', 'push', 'publish', 'release', 'rebase', 'commit', 'install', 'upload', 'translate',
  'port', 'copy', 'clone', 'analyze', 'analyse', 'prepare', 'organize', 'format', 'polish', 'mock', 'sketch',
  'measure', 'benchmark', 'profile', 'simplify', 'tighten', 'put', 'get', 'give', 'tell', 'read', 'go',
  'why', 'how', 'what', 'where', 'which', 'can', 'should', 'is', 'are', 'does', 'do',
  'תבנה', 'תוסיף', 'תתקן', 'תמצא', 'תבדוק', 'תכתוב', 'תסביר', 'תעדכן', 'תמחק', 'תעביר', 'תחשוב', 'תראה', 'תכין',
]);

/** Filler a title does not start with, longest first. */
const LEADING_FILLER = [
  'i want you to', 'i need you to', 'i need us to', 'i want us to', 'i would like you to', 'i would like to',
  'can you please', 'could you please', 'can u please', 'can you', 'could you', 'can u', 'would you', 'will you',
  'please', 'pls', 'plz', 'ok so', 'okay so', 'ok and', 'ok', 'okay', 'so', 'and', 'also', 'btw', 'by the way',
  'yalla', 'yala', 'hey', 'hi', 'now', 'alright', 'great', 'cool', 'nice', 'sure', 'yes', 'yeah', 'one last thing',
  'one more thing', 'quick one', 'i want to', 'i need to', 'we need to', 'lets', "let's", 'let us', 'i think',
  'but', 'well', 'just', 'then',
  'יאללה', 'אוקיי', 'אז', 'בבקשה', 'תקשיב', 'רגע',
];

/** A pasted shell command: code, not an ask. */
const SHELL_LINE = /^\s*(?:\$\s*)?(?:npm|npx|pnpm|yarn|bun|git|gh|cd|node|brew|curl|wget|docker|ls|cat|sudo|python3?|pip3?|bash|sh)\s+\S|&&|\|\s*(?:grep|jq|head|tail)\b/;
/** Words a title does not end on after a cut ("what are the script names in the"). */
const DANGLING = new Set([
  'the', 'a', 'an', 'to', 'of', 'in', 'on', 'at', 'for', 'from', 'by', 'with', 'and', 'or', 'but', 'so', 'its',
  "it's", 'my', 'our', 'your', 'their', 'is', 'are', 'was', 'i', 'we', 'you', 'u', 'if', 'that', 'as', 'than',
  'של', 'על', 'עם', 'את', 'ו', 'או', 'אם', 'כי', 'זה', 'אני',
]);

/** A Harbor command typed as a message ("handoff", "handoff pick <id>"). */
const HARBOR_COMMAND = /^\s*handoff(?:\s+pick\b.*)?\s*$/i;
/** Text Harbor or a host wrote, never the person: a carried chat, a continuation summary, a caveat. */
const NOT_THE_PERSON =
  /^\s*(?:<|\[Request interrupted|This session is being continued|Caveat:|Harbor moved this chat|This chat carries on from)/i;

/** The words the person typed after a `<carried_chat>` fence, or the text itself. */
function ownWords(text) {
  const close = text.indexOf('</carried_chat>');
  if (text.trimStart().startsWith('<carried_chat>')) return close === -1 ? '' : text.slice(close + '</carried_chat>'.length);
  return text;
}

/**
 * An ask made plain: code blocks out, inline code and paths to their file's name, links and
 * image marks out, markdown marks off, one line.
 */
export function plainAsk(text) {
  if (typeof text !== 'string') return '';
  return ownWords(text)
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/\[Image #\d+\]/gi, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\bhttps?:\/\/\S+/gi, ' ')
    .replace(/\bwww\.\S+/gi, ' ')
    .replace(/`([^`]*)`/g, (_, code) => fileNameOf(code) ?? code)
    .replace(/(?:~|\.{1,2})?(?:\/[\w.@+-]+){2,}\/?/g, (path) => fileNameOf(path) ?? ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*(?:[-*+•>]|\d{1,3}[.)])\s+/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/[*_~]{1,2}(\S[^*_~]*?)[*_~]{1,2}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A path's file name when it names a file (`src/app.tsx` is `app.tsx`), else null. */
function fileNameOf(text) {
  const last = String(text).trim().split(/[\\/]/).filter(Boolean).pop() ?? '';
  return /^[\w@+-][\w.@+-]*\.[A-Za-z][\w]{0,7}$/.test(last) ? last : null;
}

/** The words of a plain ask, lower case, without marks. */
function wordsOf(plain) {
  return plain
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}']+$/gu, ''))
    .filter((w) => w !== '');
}

/** Why an ask is no title, or null when it is one. For tests and for reading the rule. */
export function skipReason(text) {
  if (typeof text !== 'string') return 'empty';
  const raw = ownWords(text).trim();
  if (raw === '') return 'empty';
  if (raw.startsWith('/')) return 'slash command';
  if (HARBOR_COMMAND.test(raw)) return 'Harbor command';
  if (NOT_THE_PERSON.test(raw)) return 'not the person';
  if (SHELL_LINE.test(raw)) return 'code';
  const plain = plainAsk(raw);
  const words = wordsOf(plain);
  if (words.length === 0) return 'empty';
  if (words.every((w) => REPLY_WORDS.has(w))) return 'reply';
  const meaningful = words.filter((w) => !STOP_WORDS.has(w));
  if (meaningful.length >= 4) return null;
  // A request: a verb first (after filler) and a subject ("fix the cart"); a question needs two.
  const opening = wordsOf(withoutFiller(plain))[0] ?? '';
  if (OPENING_VERBS.has(opening) && meaningful.filter((w) => w !== opening).length >= 1) return null;
  if (/\?/.test(plain) && meaningful.length >= 2) return null;
  return 'too short';
}

/** Whether an ask can name a chat. */
export function isSubstantive(text) {
  return skipReason(text) === null;
}

/** Filler off the front, again until none is left. */
function withoutFiller(text) {
  let rest = text.trim();
  for (let round = 0; round < 6; round += 1) {
    const lower = rest.toLowerCase();
    const filler = LEADING_FILLER.find((f) => lower === f || new RegExp(`^${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\s,.!:;-])`, 'u').test(lower));
    if (filler === undefined) break;
    rest = rest.slice(filler.length).replace(/^[\s,.!:;-]+/u, '');
  }
  return rest;
}

/** An ask made a title: plain, filler off, capital first, cut at a word near {@link TITLE_MAX}. */
export function cleanTitle(text, max = TITLE_MAX) {
  let title = withoutFiller(plainAsk(text))
    .replace(/(^|\s)(?:please|pls|plz|בבקשה)(?=[\s,.!?]|$)/giu, '$1')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?;:])/g, '$1')
    .trim();
  // One sentence is enough: the rest of a long ask is detail.
  const first = /^(.{12,}?[.!?])\s/u.exec(title);
  if (first) title = first[1];
  if (title.length > max) {
    const cut = title.slice(0, max + 1);
    const space = cut.lastIndexOf(' ');
    title = space > max / 2 ? cut.slice(0, space) : title.slice(0, max);
  }
  const words = title.replace(/[\s.,;:!?…'"`([{-]+$/u, '').split(' ');
  // A cut leaves no dangling "the", "in", "and" at the end.
  while (words.length > 2 && DANGLING.has(words[words.length - 1].toLowerCase().replace(/[^\p{L}']/gu, ''))) words.pop();
  title = words.join(' ').replace(/[\s.,;:!?…'"`([{-]+$/u, '');
  return title.charAt(0).toLocaleUpperCase() + title.slice(1);
}

/** "Claude Code chat in harbor": a chat with no ask that names it. */
export function fallbackTitle(agent, repo) {
  const who = typeof agent === 'string' && agent !== '' ? agent : 'Agent';
  return typeof repo === 'string' && repo !== '' ? `${who} chat in ${repo}` : `${who} chat`;
}

/**
 * A chat's title from its asks, oldest first (every session of it, the original's first):
 * the first substantive one, cleaned; else {@link fallbackTitle}.
 */
export function chatTitle(asks, { agent = '', repo = '' } = {}) {
  for (const ask of Array.isArray(asks) ? asks : []) {
    if (!isSubstantive(ask)) continue;
    const title = cleanTitle(ask);
    if (title !== '') return title;
  }
  return fallbackTitle(agent, repo);
}

/** The text of a typed message in a transcript row (Claude Code or Codex), or ''. */
function typedText(row) {
  if (row?.type === 'user' && row.isMeta !== true) {
    const content = row.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      // A tool result is the agent's, not the person's.
      if (content.some((part) => part?.type === 'tool_result')) return '';
      return content.map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')).join(' ');
    }
    return '';
  }
  // Codex rollouts: the person's message as an event.
  if (row?.type === 'event_msg' && row.payload?.type === 'user_message' && typeof row.payload.message === 'string') {
    return row.payload.message;
  }
  return '';
}

/**
 * What a transcript's head says: the sessions it was made from (Claude Code's `derived-from`
 * lines, each with how: `compact`, `clear`, `resume`, `subprocess`, ...) and the person's first
 * asks, in order. Empty when it cannot be read.
 *
 * @returns {{ derived: Array<{ id: string, via: string }>, asks: string[] }}
 */
export function transcriptHead(transcriptPath) {
  const none = { derived: [], asks: [] };
  if (typeof transcriptPath !== 'string' || transcriptPath === '') return none;
  let text = '';
  try {
    const fd = openSync(transcriptPath, 'r');
    try {
      const buffer = Buffer.alloc(HEAD_BYTES);
      const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
      text = buffer.subarray(0, read).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return none;
  }
  const derived = [];
  const asks = [];
  for (const line of text.split('\n')) {
    const isDerived = line.includes('"derived-from"');
    const mayAsk = asks.length < HEAD_ASKS && (line.includes('"user"') || line.includes('"user_message"'));
    if (!isDerived && !mayAsk) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (mayAsk) {
      const typed = typedText(row).trim();
      if (typed !== '' && !NOT_THE_PERSON.test(typed)) asks.push(typed);
    }
    if (row?.type !== 'derived-from' || !Array.isArray(row.sessions)) continue;
    for (const from of row.sessions) {
      if (typeof from?.id === 'string' && from.id !== '' && from.id !== row.sessionId) {
        derived.push({ id: from.id, via: typeof from.via === 'string' ? from.via : '' });
      }
    }
  }
  return { derived, asks };
}

/** How Claude Code made a session that is the same chat as the one it names (not `subprocess`). */
export const SAME_CHAT = new Set(['compact', 'resume', 'continue', 'clear', 'fork']);

/**
 * The person's own asks inside a `<carried_chat>` fence, in order: "Me (first message): ..." and
 * each "Me: ..." line of the chat it carried. Empty for any other text.
 */
export function carriedAsks(text) {
  if (typeof text !== 'string' || !text.trimStart().startsWith('<carried_chat>')) return [];
  const close = text.indexOf('</carried_chat>');
  const inside = close === -1 ? text : text.slice(0, close);
  const asks = [];
  let current = null;
  for (const line of inside.split('\n')) {
    const me = /^Me(?: \(first message\))?:\s*(.*)$/.exec(line);
    if (me) {
      if (current !== null) asks.push(current);
      current = me[1];
      continue;
    }
    // A message runs on until a blank line or the next speaker ("Claude Code: ...").
    if (current === null) continue;
    if (line.trim() === '' || /^[\p{L}][\p{L} .-]{0,30}:\s/u.test(line) || line.startsWith('<')) {
      asks.push(current);
      current = null;
      continue;
    }
    current = `${current}\n${line}`;
  }
  if (current !== null) asks.push(current);
  return asks.map((t) => t.replace(/…$/u, '').trim()).filter((t) => t !== '');
}

/** The first ask a `<carried_chat>` fence names ("Me (first message): ..."), or null when none. */
export function carriedFirstAsk(text) {
  if (typeof text !== 'string' || !text.trimStart().startsWith('<carried_chat>')) return null;
  const first = /Me \(first message\):\s*([^\n]+)/.exec(text);
  return first ? first[1].trim() : '';
}

/**
 * Snapshots (`_handoff.mjs`) as sessions with what titles them: the asks, oldest first (the
 * kept first ask, the transcript's first asks, the snapshot's last asks), how the session
 * opened, the sessions it was made from, and the ask a carried chat names. Plus `chatOf`:
 * the sessions of one chat share an id (see {@link linkSessions}).
 *
 * @param {Array<Record<string, unknown>>} snaps
 */
export function chatSessions(snaps) {
  const sessions = [];
  for (const snap of snaps) {
    if (snap === null || typeof snap !== 'object' || typeof snap.sessionId !== 'string') continue;
    const at = Date.parse(snap.at);
    const prompts = Array.isArray(snap.prompts)
      ? snap.prompts.map((p) => (typeof p?.text === 'string' ? p.text : '')).filter((t) => t !== '')
      : [];
    const top = transcriptHead(snap.transcriptPath);
    const kept = typeof snap.title === 'string' && snap.title !== '' ? snap.title : '';
    const asks = [];
    // A carried chat's own words come after the chat it carried: the carried asks go first.
    const carried = [kept, ...prompts].flatMap(carriedAsks);
    for (const ask of [...carried, kept, ...top.asks, ...prompts]) if (ask !== '' && !asks.includes(ask)) asks.push(ask);
    const opened = kept || top.asks[0] || prompts[0] || '';
    const carriedFrom = [kept, ...prompts].map(carriedFirstAsk).find((ask) => ask !== null) ?? null;
    sessions.push({ id: snap.sessionId, at: Number.isFinite(at) ? at : 0, snap, prompts, asks, opened, derived: top.derived, carriedFrom });
  }
  const { chatOf, link } = linkSessions(sessions);
  return { sessions, chatOf, link };
}

/**
 * The title of a chat from its sessions: their asks, the oldest session's first, so a chat
 * that was switched, forked or resumed keeps the original's title.
 */
export function titleOfSessions(members, { agent = '', repo = '' } = {}) {
  const ordered = [...members].sort((a, b) => a.at - b.at);
  return chatTitle(
    ordered.flatMap((m) => m.asks),
    { agent, repo }
  );
}

/**
 * The sessions of one chat, as a root per session id: Claude Code's same-chat `derived-from`
 * links, and a chat Harbor Code carried to another agent, matched to the one session that
 * opened with the ask the carried chat names (a Harbor command opens many: no match).
 *
 * @param {Array<{ id: string, at: number, opened: string, derived: Array<{ id: string, via: string }>,
 *   carriedFrom: string|null }>} sessions
 * @returns {{ chatOf(id: string): string, link(a: string, b: string): void }}
 */
export function linkSessions(sessions) {
  const parent = new Map();
  const chatOf = (id) => {
    let root = id;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root);
    let at = id;
    while (at !== root) {
      const next = parent.get(at);
      parent.set(at, root);
      at = next;
    }
    return root;
  };
  const link = (a, b) => {
    const rootA = chatOf(a);
    const rootB = chatOf(b);
    if (rootA !== rootB) parent.set(rootA, rootB);
  };
  for (const session of sessions) {
    for (const from of session.derived) if (SAME_CHAT.has(from.via)) link(session.id, from.id);
  }
  for (const session of sessions) {
    const wanted = session.carriedFrom ? plainAsk(session.carriedFrom) : '';
    if (wanted === '' || HARBOR_COMMAND.test(wanted)) continue;
    const sources = sessions.filter(
      (o) => o !== session && o.carriedFrom === null && o.at <= session.at && plainAsk(o.opened) === wanted
    );
    if (sources.length === 1) link(session.id, sources[0].id);
  }
  return { chatOf, link };
}
