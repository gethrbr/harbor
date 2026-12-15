// "Where you left off": on a chat's first prompt, the agent is told what the person's last
// chats in this repo were about, any agent, from what this machine already keeps.
//
// The source is the handoff snapshots (`_handoff.mjs`, `~/.harbor/handoff/snap-*.json`): the
// prompt hook keeps each session's title (its first ask), its last three asks and, from the
// Stop hook, its last reply. No model reads them: each line is the chat's title and the start
// of its last reply (its first sentence or two, markdown made plain text). A Codex chat run by
// `codex exec` hands its Stop hook no reply, so its line carries its last ask instead.
//
// Each chat also carries its work, read off the end of its newest transcript (`_kept-work.mjs`):
// the agent's own plan (its last to-do list) and the files it changed, so a new chat in any
// agent can pick up the work, not only the conversation.
//
// One chat can span sessions: Claude Code starts a new session id on /compact, /clear and a
// resume, and writes a `derived-from` line naming the old one into the new transcript; Harbor
// Code moves a chat to another agent with a `<carried_chat>` first message. Those sessions are
// one chat here: one line, its first title, its newest reply. The chat being started (and any
// chat the caller names in `exclude`) is never listed, and a session that continues an
// earlier one (a compaction or a resume) gets no brief at all: it is not a new chat.
//
// The person can turn it off for one new chat in Harbor Code, which starts the agent with
// `HARBOR_LEFT_OFF=0`. Node built-ins only; nothing here throws.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { HANDOFF_DIR, ago, vendorName } from './_handoff.mjs';
import { planProgress, readKeptWork } from './_kept-work.mjs';
import { printable } from './_printable.mjs';
import { redactSecrets, said } from './_shared.mjs';
import { SAME_CHAT, chatSessions, plainAsk, skipReason, titleOfSessions, transcriptHead } from './_title.mjs';

/** The block's tag. Listed in `AGENT_CONTEXT_TAGS` (backend `lib/kg/agent-context-tags.ts`). */
export const LEFT_OFF_TAG = 'left_off';

/** At most this many earlier chats. */
export const LEFT_OFF_CHATS = 3;
/** A chat older than this is not where the person left off. */
export const LEFT_OFF_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** The chat's title, at most. */
const TITLE_CHARS = 90;
/** The summary (the start of its last reply, or its last ask), at most. */
export const SUMMARY_CHARS = 200;
/** Rules learned since, at most, each cut to this. */
const LEARNED_RULES = 3;
const LEARNED_CHARS = 140;
/** The whole block, at most: a line that does not fit is left out, never cut. */
export const LEFT_OFF_BLOCK_MAX = 2000;
/** Files a chat names, at most: their file names. */
export const LEFT_OFF_FILES = 6;
/** How much of each chat's transcript end is read for its plan and files. */
const LEFT_OFF_TAIL_BYTES = 2 * 1024 * 1024;
/** A session made this way continues its chat: it is not a new chat to brief. */
const CONTINUES = new Set(['compact', 'resume', 'continue']);

/** The environment switch Harbor Code sets for a new chat the person said not to carry into. */
export const LEFT_OFF_ENV = 'HARBOR_LEFT_OFF';

/** The chats Harbor Code leaves out for this run (the one open beside the new chat), by session ids. */
export const LEFT_OFF_EXCLUDE_ENV = 'HARBOR_LEFT_OFF_EXCLUDE';

/** Whether the person turned the brief off for this agent run. */
export function leftOffWanted(env = process.env) {
  return env[LEFT_OFF_ENV] !== '0';
}

/** The session ids Harbor Code said to leave out for this run, so the agent gets what the card showed. */
export function leftOffExcluded(env = process.env) {
  const raw = env[LEFT_OFF_EXCLUDE_ENV];
  if (typeof raw !== 'string' || raw === '') return [];
  return raw
    .split(',')
    .map((id) => id.trim())
    .filter((id) => /^[\w.-]{1,120}$/.test(id))
    .slice(0, 20);
}

/**
 * Text that is not Harbor's, made one safe line: control characters out, whitespace folded,
 * and every `<` that could open or close a tag turned into `‹`, so an earlier reply that wrote
 * `</left_off>` cannot end the block.
 */
function safeLine(text) {
  // A token pasted into one chat must not ride into the next chat, which may be
  // another vendor's (security review 2026-12-13); the handoff note redacts too.
  return redactSecrets(printable(text)).replace(/<(?=[/!\p{L}])/gu, '‹');
}

/** The head of a text, cut at a word, with `…` when cut. */
function head(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.–-]+$/u, '')}…`;
}

/**
 * Markdown made plain text, one line: code blocks dropped; headings, list marks, quotes,
 * emphasis, links, images and table pipes taken out; the words kept. A line that ended
 * without a stop gets one, so a heading or a list item reads as its own sentence.
 */
export function plainText(markdown) {
  if (typeof markdown !== 'string') return '';
  const lines = markdown
    .replace(/```[\s\S]*?(?:```|$)/g, '\n')
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s*>\s?/, '')
        .replace(/^\s*(?:[-*+•]|\d{1,3}[.)])\s+/, '')
        .replace(/^(\*\*|__)\d{1,3}[.)]\s+/, '$1')
        .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|?)+\s*$/, '')
        .replace(/\|/g, ' ')
        .trim()
    )
    .filter((line) => line !== '' && !/^[-*_]{3,}$/.test(line));
  return lines
    .map((line) => (/[.!?:;…]$/.test(line.replace(/[*_`]+$/, '')) ? line : `${line}.`))
    .join(' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/\[Image #\d+\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * What a reply was about: its first sentence, and the next one too when the first is short,
 * from its plain text. Always its start, never `…` in front; `…` at the end when cut.
 */
export function replySummary(reply, max = SUMMARY_CHARS) {
  const text = safeLine(plainText(reply)).replace(/^[\s.…:;,-]+/u, '');
  if (text === '') return '';
  const sentences = text.split(/(?<=[^\d\s][.!?])\s+/).filter((t) => t !== '');
  let summary = (sentences[0] ?? text).trim();
  if (summary.length < 40 && sentences.length > 1) summary = `${summary} ${sentences[1].trim()}`;
  return head(summary.replace(/:$/, '.'), max);
}

function readJson(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return value !== null && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** The sessions a transcript says it was made from (see `transcriptHead` in `_title.mjs`). */
export function derivedFrom(transcriptPath) {
  return transcriptHead(transcriptPath).derived;
}

/** Whether this session continues an earlier one (a compaction or a resume): no brief then. */
export function continuesEarlier(transcriptPath) {
  return derivedFrom(transcriptPath).some((from) => CONTINUES.has(from.via));
}

/** The last thing the person asked in so many words: no command, no carried chat, plain. */
function lastAskOf(prompts) {
  for (const prompt of [...prompts].reverse()) {
    const why = skipReason(prompt);
    if (why === 'empty' || why === 'slash command' || why === 'Harbor command' || why === 'not the person') continue;
    const plain = safeLine(plainAsk(prompt));
    if (plain !== '') return plain;
  }
  return '';
}

/** A path's file name. */
function fileName(path) {
  return String(path).split(/[\\/]/).filter(Boolean).pop() ?? '';
}

/**
 * The work in a chat's newest transcript: its plan (the agent's last to-do list), the file
 * names it changed (at most {@link LEFT_OFF_FILES}, each once), and how many plan steps are
 * still open. Only a `.jsonl` or `.json` file is read, and only its end.
 */
function chatWork(transcriptPath) {
  const none = { plan: null, files: [], open: 0 };
  if (typeof transcriptPath !== 'string' || !/\.jsonl?$/.test(transcriptPath)) return none;
  const work = readKeptWork(transcriptPath, { maxBytes: LEFT_OFF_TAIL_BYTES });
  if (work === null) return none;
  const names = [];
  for (const path of work.files) {
    const name = safeLine(fileName(path));
    if (name !== '' && !names.includes(name)) names.push(name);
    if (names.length >= LEFT_OFF_FILES) break;
  }
  const progress = planProgress(work.plan);
  return { plan: work.plan, files: names, open: progress.total - progress.done };
}

/** The repo's short name for a title's fallback ("Claude Code chat in harbor"). */
function repoOf(originUrl) {
  return String(originUrl).replace(/\.git$/, '').split(/[/:]/).filter(Boolean).pop() ?? '';
}

/**
 * The person's last chats in this repo, any agent, newest first: at most
 * {@link LEFT_OFF_CHATS}, none older than {@link LEFT_OFF_MAX_AGE_MS}. Sessions of one chat
 * are one line. Never the chat `sessionId` is in (with the sessions its transcript says it
 * came from), nor any chat with a session in `exclude`.
 *
 * @param {{ originUrl: string, sessionId: string, transcriptPath?: string,
 *   exclude?: string[], dir?: string, now?: number }} where
 * @returns {Array<{ vendor: string, sessionId: string, at: string, title: string,
 *   summary: string, summaryFrom: 'reply' | 'asks', plan: Array<{ text: string, done: boolean }> | null,
 *   files: string[], open: number }>}
 */
export function leftOffChats({
  originUrl,
  sessionId,
  transcriptPath = '',
  exclude = [],
  dir = HANDOFF_DIR,
  now = Date.now(),
}) {
  if (typeof originUrl !== 'string' || originUrl === '') return [];
  let names = [];
  try {
    names = readdirSync(dir).filter((name) => name.startsWith('snap-') && name.endsWith('.json'));
  } catch {
    return [];
  }
  const snaps = [];
  for (const name of names) {
    const snap = readJson(join(dir, name));
    if (snap === null || snap.originUrl !== originUrl || typeof snap.sessionId !== 'string') continue;
    const at = Date.parse(snap.at);
    if (!Number.isFinite(at) || at > now + 60_000) continue;
    snaps.push(snap);
  }

  // Sessions of one chat (`_title.mjs` `linkSessions`): one line, the original's title.
  const { sessions, chatOf, link } = chatSessions(snaps);
  const current = sessionId
    ? [sessionId, ...derivedFrom(transcriptPath).filter((from) => SAME_CHAT.has(from.via)).map((from) => from.id)]
    : [];
  for (const id of current.slice(1)) link(sessionId, id);
  const leftOut = new Set(
    [...current, ...(Array.isArray(exclude) ? exclude : [])]
      .filter((id) => typeof id === 'string' && id !== '')
      .map((id) => chatOf(id))
  );

  const byChat = new Map();
  for (const session of sessions) {
    const root = chatOf(session.id);
    if (leftOut.has(root)) continue;
    byChat.set(root, [...(byChat.get(root) ?? []), session]);
  }
  const repo = repoOf(originUrl);
  const found = [];
  for (const members of byChat.values()) {
    members.sort((a, b) => a.at - b.at);
    const newest = members[members.length - 1];
    if (now - newest.at > LEFT_OFF_MAX_AGE_MS) continue;
    const vendor = typeof newest.snap.vendor === 'string' ? newest.snap.vendor : 'agent';
    const title = safeLine(titleOfSessions(members, { agent: vendorName(vendor), repo }));
    const lastAsk = lastAskOf(newest.prompts);
    const replied = [...members]
      .reverse()
      .find((m) => typeof m.snap.lastReply === 'string' && replySummary(m.snap.lastReply) !== '');
    found.push({
      vendor,
      sessionId: newest.id,
      at: newest.snap.at,
      title: head(title, TITLE_CHARS),
      summary: replied ? replySummary(replied.snap.lastReply) : head(lastAsk, SUMMARY_CHARS),
      summaryFrom: replied ? 'reply' : 'asks',
      transcriptPath: newest.snap.transcriptPath,
      atMs: newest.at,
    });
  }
  // The transcripts are read only for the chats that are named.
  return found
    .sort((a, b) => b.atMs - a.atMs)
    .slice(0, LEFT_OFF_CHATS)
    .map(({ atMs: _atMs, transcriptPath: path, ...chat }) => ({ ...chat, ...chatWork(path) }));
}

/** When the oldest chat the brief names was last seen: what "learned since" counts from. */
export function leftOffSince(chats) {
  let oldest = null;
  for (const chat of chats) if (oldest === null || Date.parse(chat.at) < Date.parse(oldest)) oldest = chat.at;
  return oldest;
}

function chatLines(chat, now) {
  const about =
    chat.summary === ''
      ? ''
      : chat.summaryFrom === 'reply'
        ? ` Its last reply began: ${chat.summary}`
        : ` No reply kept; its last ask: ${chat.summary}`;
  // The chat first; its plan and files after it, each left out alone when it does not fit.
  const lines = [`- ${ago(chat.at, now)}, ${vendorName(chat.vendor)}: "${chat.title}".${about}`];
  const plan = Array.isArray(chat.plan) ? chat.plan : [];
  if (plan.length > 0) {
    const { done, total, next } = planProgress(plan);
    lines.push(`  Plan: ${done} of ${total} done${next === null ? '.' : `; next: ${safeLine(next)}`}`);
  }
  const files = Array.isArray(chat.files) ? chat.files : [];
  if (files.length > 0) lines.push(`  Files changed: ${files.map((f) => safeLine(f)).join(', ')}`);
  return lines;
}

/** The rule texts the server named as learned since, safe and capped. */
function learnedTexts(learned) {
  if (!Array.isArray(learned)) return [];
  return learned
    .map((r) => (typeof r?.rule === 'string' ? head(safeLine(r.rule), LEARNED_CHARS) : ''))
    .filter((t) => t !== '')
    .slice(0, LEARNED_RULES);
}

/**
 * The block the agent gets with the chat's first message, or null when there is nothing to
 * say. Background, never orders: the person's message decides what this chat is about.
 * At most {@link LEFT_OFF_BLOCK_MAX} characters; a line that does not fit is left out whole.
 *
 * @param {Array<object>} chats from {@link leftOffChats}
 * @param {Array<{ rule: string }>|null} learned the session event's `learned`
 */
export function leftOffBlock(chats, learned = null, now = Date.now()) {
  const rules = learnedTexts(learned);
  if (chats.length === 0) return null;
  const open = [
    '<left_off>',
    said("Where the person left off in this repo: their last chats here, any agent, newest first, from Harbor's record on this machine. Background only: the person's message says what this chat is about. Use it when they pick up earlier work (\"continue\", \"where were we\"), and do not bring it up otherwise."),
  ];
  const close = '</left_off>';
  const lines = [...open];
  let size = open.join('\n').length + close.length + 1;
  const add = (line) => {
    if (size + line.length + 1 > LEFT_OFF_BLOCK_MAX) return false;
    lines.push(line);
    size += line.length + 1;
    return true;
  };
  let shown = 0;
  for (const chat of chats) {
    const [first, ...work] = chatLines(chat, now);
    if (!add(first)) continue;
    shown += 1;
    for (const line of work) add(line);
  }
  if (shown === 0) return null;
  if (rules.length > 0 && add(said('Rules Harbor put live in this repo since then (follow them):'))) {
    for (const rule of rules) add(`- "${rule}"`);
  }
  lines.push(close);
  return lines.join('\n');
}

/** The one line the person sees in the terminal, or null. */
export function leftOffNotice(chats) {
  if (chats.length === 0) return null;
  const agents = [...new Set(chats.map((c) => vendorName(c.vendor)))].join(', ');
  return `Harbor: told the agent where you left off here (${chats.length} recent chat${chats.length === 1 ? '' : 's'}: ${agents}).`;
}
