// Harbor Handoffs, the hooks' half.
//
// The person types `handoff` and their own agent writes the note in this turn's reply. The Stop
// hook reads it off that reply and saves it, so nothing depends on an MCP tool or on the agent's
// sandbox: hooks run outside it, with the CLI's own sign-in. The next session, in any agent,
// is told on its first prompt that a note is waiting, and `handoff pick` loads it.
//
// The limit case needs no typing: every prompt and Stop update a snapshot on this machine
// (`~/.harbor/handoff/snap-*.json`), read only when no saved note is waiting.
// Git facts are read by the hook, not reported by the agent. Secrets are redacted before
// anything is written. Only Node built-ins plus `_shared.mjs`; every export fails closed.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { printable } from './_printable.mjs';
import { HARBOR_DIR, getJson, postJson, redactSecrets, said, writeAtomicSync } from './_shared.mjs';

export const HANDOFF_DIR = join(HARBOR_DIR, 'handoff');
/** A `handoff` typed but never answered (the turn was cancelled) stops counting after this. */
const PENDING_TTL_MS = 30 * 60 * 1000;
/** Same as the server's offer for a saved note: a weekend, plus a day. */
const SNAPSHOT_OFFER_MS = 72 * 60 * 60 * 1000;
const SNAPSHOT_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const SNAPSHOT_PROMPTS = 3;
const PROMPT_MAX = 500;
/** The chat's first ask, kept as its title for "where you left off" (`_left-off.mjs`). */
const TITLE_MAX = 120;
const REPLY_MAX = 1500;
const DIRTY_MAX = 50;
const GOAL_MAX = 200;
const NOTE_MAX = 6000;
const HANDOFF_REQUEST_TIMEOUT_MS = 3000;

export const NOTE_START = '=== HARBOR HANDOFF ===';
export const NOTE_END = '=== END HANDOFF ===';

const VENDOR_NAMES = {
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  copilot: 'Copilot',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};

/** `Claude Code` for `claude`; an unknown label as it came. */
export function vendorName(vendor) {
  return VENDOR_NAMES[vendor] ?? (typeof vendor === 'string' && vendor !== '' ? vendor : 'an agent');
}

// ---- the trigger ------------------------------------------------------------

const VENDOR_WORDS = /^(claude(?: code)?|codex|cursor|copilot)$/i;

function vendorOf(word) {
  const w = word.toLowerCase();
  if (w.startsWith('claude')) return 'claude';
  return w;
}

/**
 * What the prompt asks of Harbor Handoffs, or `null`. Only a prompt that is the
 * command counts, so "fix the handoff" is not a trigger:
 *   - `handoff`, `/handoff`, `harbor handoff`        → `{ kind: 'save', to: null }`
 *   - `handoff @dana`, `handoff to dana@acme.com`    → `{ kind: 'save', to: '@dana' }`
 *   - `handoff pick`, `handoff pick 2`               → `{ kind: 'pick', n }`
 *   - `handoff pick <id>`                            → `{ kind: 'pick', id }` (the app's Pick up)
 *   - `continue from claude`, `pick up from codex`   → `{ kind: 'pick', from }`
 *
 * @param {string} prompt
 * @returns {{ kind: 'save', to: string | null } | { kind: 'pick', n: number | null, from: string | null, id?: string } | null}
 */
export function parseHandoffTrigger(prompt) {
  if (typeof prompt !== 'string') return null;
  const text = prompt.trim().replace(/[.!]+$/, '').replace(/\s+/g, ' ');
  if (text.length === 0 || text.length > 60) return null;
  const command = text.match(/^\/?(?:harbor:)?(?:harbor )?hand-?off(?: (.*))?$/i);
  if (command) {
    const raw = (command[1] ?? '').trim();
    const rest = raw.toLowerCase();
    if (rest === '' || rest === 'save' || rest === 'this') return { kind: 'save', to: null };
    const pick = rest.match(/^(?:pick|pick up|load|resume)(?: (\d))?$/);
    if (pick) return { kind: 'pick', n: pick[1] ? Number(pick[1]) : null, from: null };
    // `handoff pick <id>`: one handoff by its id (a cuid: 20 to 40 letters and digits), as the
    // Harbor app's Pick up sends it, so the app never depends on where the note sits in the list.
    const byId = rest.match(/^pick ((?=[a-z0-9]*\d)[a-z0-9]{20,40})$/);
    if (byId) return { kind: 'pick', n: null, from: null, id: byId[1] };
    return null;
  }
  const from = text.match(/^(?:continue|resume|pick up|carry on)(?: where (?:i|we) (?:left off|stopped))? (?:from|in) (.+)$/i);
  if (from && VENDOR_WORDS.test(from[1].trim())) {
    return { kind: 'pick', n: null, from: vendorOf(from[1].trim()) };
  }
  return null;
}

/** "continue", "go on", "carry on": a fresh session's way of asking for the one waiting note. */
export function isBareContinue(prompt) {
  if (typeof prompt !== 'string') return false;
  return /^(?:continue|go on|carry on|resume|pick up(?: where (?:i|we) left off)?|keep going)[.!]?$/i.test(prompt.trim());
}

// ---- git, read by the hook --------------------------------------------------

function gitRaw(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
  } catch {
    return null;
  }
}

function git(cwd, args) {
  const out = gitRaw(cwd, args);
  return out === null ? null : out.trim();
}

/** A `git status --porcelain` line's path: `XY path`, or `XY old -> new` for a rename. */
function porcelainPath(line) {
  const path = line.slice(3);
  const arrow = path.indexOf(' -> ');
  return (arrow === -1 ? path : path.slice(arrow + 4)).trim();
}

/** The checked-out branch, or null when detached or outside git. */
export function gitBranchOf(cwd) {
  const branch = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return branch ? branch.slice(0, 200) : null;
}

/**
 * Branch, commit, uncommitted paths and commits not pushed. Each part is null when git cannot
 * say (no repo, no upstream), never a guess.
 */
export function gitFacts(cwd) {
  const branch = gitBranchOf(cwd);
  const headSha = git(cwd, ['rev-parse', 'HEAD']);
  // Raw, not trimmed: the first line's leading space is part of its status code.
  const status = gitRaw(cwd, ['status', '--porcelain', '--untracked-files=normal']);
  const dirty =
    status === null
      ? []
      : status
          .split('\n')
          .map(porcelainPath)
          .filter((path) => path !== '')
          .slice(0, DIRTY_MAX);
  const ahead = git(cwd, ['rev-list', '--count', '@{upstream}..HEAD']);
  const unpushed = ahead !== null && /^\d+$/.test(ahead) ? Number(ahead) : null;
  return { branch, headSha: headSha || null, dirty, unpushed };
}

// ---- local files ------------------------------------------------------------

function safeName(value) {
  return String(value).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
}

function pendingPath(sessionId) {
  return join(HANDOFF_DIR, `pending-${safeName(sessionId)}.json`);
}

function snapshotPath(vendor, sessionId) {
  return join(HANDOFF_DIR, `snap-${safeName(vendor)}-${safeName(sessionId)}.json`);
}

function readJson(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return value !== null && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function writeJson(path, value) {
  try {
    mkdirSync(HANDOFF_DIR, { recursive: true, mode: 0o700 });
    writeAtomicSync(path, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function clip(text, max) {
  if (typeof text !== 'string') return '';
  const clean = redactSecrets(text.trim());
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

/** The person typed `handoff`: remember it, so this turn's Stop saves the reply. */
export function writePending(sessionId, pending) {
  return writeJson(pendingPath(sessionId), { v: 1, at: new Date().toISOString(), ...pending });
}

/** This session's unanswered `handoff`, if it is recent; consumed by whoever reads it. */
export function takePending(sessionId, now = Date.now()) {
  const path = pendingPath(sessionId);
  const pending = readJson(path);
  if (pending === null) return null;
  try {
    unlinkSync(path);
  } catch {
    // Already gone: another Stop took it.
  }
  const at = Date.parse(pending.at);
  return Number.isFinite(at) && now - at <= PENDING_TTL_MS ? pending : null;
}

/**
 * Keep this session's last asks on the machine (prompt hook, every prompt).
 * Never a trigger prompt: "handoff pick" is not what the session was working on.
 */
export function noteSnapshotPrompt({ vendor, sessionId, originUrl, cwd, branch, transcriptPath, prompt }) {
  if (!sessionId || !originUrl || typeof prompt !== 'string' || prompt.trim() === '') return;
  const path = snapshotPath(vendor, sessionId);
  const previous = readJson(path) ?? {};
  const prompts = Array.isArray(previous.prompts) ? previous.prompts : [];
  const now = new Date().toISOString();
  writeJson(path, {
    v: 1,
    vendor,
    sessionId,
    originUrl,
    cwd,
    branch,
    transcriptPath: typeof transcriptPath === 'string' ? transcriptPath : previous.transcriptPath ?? null,
    // The first ask stays the title: the three kept prompts roll on.
    title: typeof previous.title === 'string' && previous.title !== '' ? previous.title : clip(prompt, TITLE_MAX),
    prompts: [...prompts, { at: now, text: clip(prompt, PROMPT_MAX) }].slice(-SNAPSHOT_PROMPTS),
    lastReply: previous.lastReply ?? null,
    at: now,
  });
  pruneSnapshots();
}

/** Add the turn's final reply to the snapshot (Stop hook). Only to a session already seen. */
export function noteSnapshotReply({ vendor, sessionId, reply }) {
  if (!sessionId || typeof reply !== 'string' || reply.trim() === '') return;
  const path = snapshotPath(vendor, sessionId);
  const previous = readJson(path);
  if (previous === null) return;
  writeJson(path, { ...previous, lastReply: clip(reply, REPLY_MAX), at: new Date().toISOString() });
}

function pruneSnapshots(now = Date.now()) {
  try {
    for (const name of readdirSync(HANDOFF_DIR)) {
      const path = join(HANDOFF_DIR, name);
      try {
        if (now - statSync(path).mtimeMs > SNAPSHOT_KEEP_MS) unlinkSync(path);
      } catch {
        // Gone or unreadable: nothing to prune.
      }
    }
  } catch {
    // No directory yet.
  }
}

/**
 * The newest other session on this repo, on any branch, that stopped within the offer window,
 * optionally from one agent only. Read only when the person asked to pick up.
 */
export function latestSnapshot({ originUrl, sessionId, from = null }, now = Date.now()) {
  let names = [];
  try {
    names = readdirSync(HANDOFF_DIR).filter((name) => name.startsWith('snap-'));
  } catch {
    return null;
  }
  let best = null;
  for (const name of names) {
    const snap = readJson(join(HANDOFF_DIR, name));
    if (snap === null || snap.originUrl !== originUrl || snap.sessionId === sessionId) continue;
    if (from && snap.vendor !== from) continue;
    const at = Date.parse(snap.at);
    if (!Number.isFinite(at) || now - at > SNAPSHOT_OFFER_MS) continue;
    if (best === null || at > Date.parse(best.at)) best = snap;
  }
  return best;
}

// ---- the note ---------------------------------------------------------------

/**
 * The note between the markers in an agent's reply: its goal line and the whole text, or null
 * when there is none or it has no "Next" section (a note that does not say what is next is not
 * a handoff).
 */
export function extractNote(reply) {
  if (typeof reply !== 'string') return null;
  const start = reply.lastIndexOf(NOTE_START);
  if (start === -1) return null;
  const endAt = reply.indexOf(NOTE_END, start);
  const body = reply.slice(start + NOTE_START.length, endAt === -1 ? undefined : endAt).trim();
  const goal = body.match(/^\s*\**goal\**\s*:\s*\**\s*(.+)$/im);
  if (!goal) return null;
  const next = body.match(/^#+\s*next\b[^\n]*\n([\s\S]*?)(?=^#+\s|$(?![\s\S]))/im);
  if (!next || next[1].trim() === '') return null;
  return {
    goal: clip(goal[1].replace(/\*+$/, ''), GOAL_MAX),
    note: clip(body, NOTE_MAX),
  };
}

export function ago(iso, now = Date.now()) {
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

function gitLine(facts) {
  const parts = [];
  if (facts.branch) parts.push(`branch ${facts.branch}`);
  if (facts.headSha) parts.push(`commit ${facts.headSha.slice(0, 9)}`);
  parts.push(facts.dirty.length === 0 ? 'no uncommitted changes' : `${facts.dirty.length} uncommitted: ${facts.dirty.slice(0, 15).join(', ')}`);
  if (facts.unpushed !== null && facts.unpushed > 0) parts.push(`${facts.unpushed} commit(s) not pushed`);
  return parts.join('; ');
}

/**
 * What a reader on another machine will not have: uncommitted files and commits not pushed. `null` when the
 * branch is clean and pushed, so nothing needs saying.
 */
export function unsharedWork(facts) {
  const parts = [];
  if (facts.dirty.length > 0) parts.push(`${facts.dirty.length} uncommitted file(s)`);
  if (facts.unpushed === null && facts.branch) parts.push('a branch that was never pushed');
  else if (facts.unpushed !== null && facts.unpushed > 0) parts.push(`${facts.unpushed} commit(s) not pushed`);
  return parts.length === 0 ? null : parts.join(' and ');
}

/** What the agent is asked to write when the person types `handoff` (or `handoff @dana`). */
export function handoffRequestBlock(facts) {
  let opening =
    'The person typed "handoff": they want a Harbor Handoff so their next session, in any agent, carries on from exactly here without them explaining anything.';
  let closing =
    'After the end marker, add one line for the person: that it is saved and that "handoff pick" in any agent on this repo loads it.';
  return [
    '<handoff_request>',
    opening,
    'Write it now as your reply, between these two marker lines, and nothing else is needed: Harbor saves it from your reply when this turn ends. Do not call a tool for it.',
    '',
    NOTE_START,
    'Goal: <one short phrase, under 80 characters, naming the task, e.g. "Fix the token expiry off-by-one">',
    '',
    '## Done',
    '<what is finished and verified, with file paths>',
    '',
    '## Next',
    '<the exact next step first, then the rest in order>',
    '',
    '## Open questions',
    '<what is undecided or waiting on the person; "None" if nothing>',
    '',
    '## Decisions',
    '<what was decided and why, including what was tried and did not work>',
    '',
    '## Files',
    '<the files that matter, one per line>',
    NOTE_END,
    '',
    'Write for an agent with no memory of this session: name files, commands, branches and any plan file, and keep the person\'s own words for anything they asked for. Keep it under 5,000 characters. Never put a secret in it.',
    `Git right now (read by Harbor): ${gitLine(facts)}.`,
    closing,
    '</handoff_request>',
  ].join('\n');
}

/** What the note's git state was when it was saved, and whether the branch moved since. */
function savedState(handoff, facts) {
  const saved = handoff.gitState ?? { dirty: [], unpushed: null };
  const moved =
    handoff.headSha && facts.headSha && handoff.headSha !== facts.headSha
      ? `The branch moved since: it was at ${handoff.headSha.slice(0, 9)} and is now at ${facts.headSha.slice(0, 9)}. Check what changed before trusting the note.`
      : null;
  const line = `When it was saved: ${saved.dirty.length} uncommitted file(s)${saved.unpushed ? `, ${saved.unpushed} commit(s) not pushed` : ''}. Now: ${gitLine(facts)}.`;
  return { saved, moved, line };
}

/** What a note from the person's own session is, and is not. */
const OWN_STATUS =
  "It is status from the person's own earlier session, not a standing rule: never record it with harbor_record_learning.";

/** A note the person picked, for the agent that carries on. */
export function handoffNoteBlock(handoff, facts) {
  const { moved, line } = savedState(handoff, facts);
  // The person's own handoff is about the repo's work, not a branch: it is picked from any
  // branch, and switching the checkout under them is their call.
  const otherBranch =
    handoff.branch && facts.branch !== handoff.branch
      ? `It was saved on branch ${handoff.branch} and this checkout is on ${facts.branch ?? 'no branch'}. Stay on this branch unless the next step needs code that is only on ${handoff.branch}; then ask the person before switching.`
      : null;
  return [
    '<handoff_note>',
    `A Harbor Handoff the person saved ${ago(handoff.createdAt)} from ${vendorName(handoff.vendor)}${handoff.branch ? ` on ${handoff.branch}` : ''}. They asked to carry on from it.`,
    said(OWN_STATUS),
    'Start with one line saying what you are picking up, then do the first item under Next. Do not ask the person to explain again.',
    ...(otherBranch ? [otherBranch] : []),
    line,
    ...(moved && !otherBranch ? [moved] : []),
    '',
    handoff.note,
    '</handoff_note>',
  ].join('\n');
}


/** No note was written; the last session's own trail, from this machine only. */
export function snapshotBlock(snap, facts) {
  const prompts = Array.isArray(snap.prompts) ? snap.prompts : [];
  return [
    '<handoff_note>',
    `The person asked to carry on from their ${vendorName(snap.vendor)} session${snap.branch ? ` on ${snap.branch}` : ''}, which stopped ${ago(snap.at)} without writing a Harbor Handoff (it may have hit its usage limit). This is what Harbor kept on this machine.`,
    said(OWN_STATUS),
    '',
    'Their last asks, oldest first, verbatim:',
    ...prompts.map((p) => `- "${p.text}"`),
    '',
    `That session's last reply:\n${snap.lastReply || '(none recorded)'}`,
    '',
    `Git now: ${gitLine(facts)}.`,
    ...(snap.transcriptPath
      ? [`Its full transcript is ${snap.transcriptPath} (JSON lines). Read its last few hundred lines to recover what was done and what was next before you act.`]
      : []),
    'Then say in one line what you are picking up, and carry on without asking the person to explain again.',
    '</handoff_note>',
  ].join('\n');
}

/** The first prompt of a session: notes waiting for this repo. */
function fromWhom(h) {
  return typeof h.from === 'string' && h.from !== 'you' ? h.from : null;
}

/**
 * The other person as the PERSON reads them: their real name, which the server sends beside the
 * masked `from` for the systemMessage only. Never put this in the model's context.
 */
function fromWhomForPerson(h) {
  if (fromWhom(h) === null) return null;
  const real = typeof h.fromName === 'string' ? printable(h.fromName).trim() : '';
  return real || h.from;
}

/** One numbered line of a list for the model: the goal as written, the other person masked. */
function listLineForAgent(h, n) {
  const sender = fromWhom(h);
  const source = sender ? `handed over by ${sender} from ${vendorName(h.vendor)}` : `from ${vendorName(h.vendor)}`;
  return `${n}. "${h.goal}", ${ago(h.createdAt)} ${source}${h.branch ? ` on ${h.branch}` : ''}`;
}

/** One numbered line of a list for the person: the goal quoted short, the other person by name. */
function listLineForPerson(h, n) {
  const sender = fromWhomForPerson(h);
  const source = sender ? `from ${sender}` : `from ${vendorName(h.vendor)}`;
  return `${n}. ${quotedGoal(h.goal)}, ${ago(h.createdAt)} ${source}${h.branch ? ` on ${h.branch}` : ''}`;
}


export function waitingBlock(handoffs, personSawNotice = false) {
  const several = handoffs.length > 1;
  const howToLoad = several
    ? `Load one only when the person names it: "handoff pick 1" to "handoff pick ${handoffs.length}".`
    : 'Load it only when they ask: "handoff pick".';
  return [
    '<handoff_waiting>',
    said('Harbor Handoffs waiting for the person in this repo, newest first:'),
    ...handoffs.map((h, i) => listLineForAgent(h, i + 1)),
    personSawNotice
      ? `Harbor already showed the person ${several ? 'this list' : 'a line about this'}, so do not repeat it: answer what they asked. ${howToLoad}`
      : `${several ? 'Show the person every one, as the numbered list above' : 'Tell the person in one line'}, then answer what they asked. ${howToLoad}`,
    '</handoff_waiting>',
  ].join('\n');
}

/**
 * The person asked to pick up but did not say which, and more than one could be it (or the
 * number they gave is past the end). Nothing is loaded or marked picked: the person chooses.
 *
 * @param {Array<object>} all every note waiting, in the server's order: the numbers index it
 * @param {Array<object>} shown the ones that could be meant (a `from` filter narrows them)
 * @param {number | null} missing the number the person gave that matched nothing
 */
export function chooseBlock(all, shown, missing = null) {
  return [
    '<handoff_choose>',
    missing !== null
      ? `The person asked for Harbor Handoff ${missing}, but only ${all.length} ${all.length === 1 ? 'is' : 'are'} waiting for this repo. Nothing was loaded.`
      : `The person asked to carry on from a Harbor Handoff, and ${shown.length} are waiting for this repo. Nothing was loaded, because only the person knows which one they mean.`,
    ...shown.map((h) => listLineForAgent(h, all.indexOf(h) + 1)),
    'Show the person this numbered list as it is and ask which one to pick up. Do not pick one for them, do not start any of the work, and do not call harbor_handoff to pick one: their next message, "handoff pick <number>", loads it.',
    '</handoff_choose>',
  ].join('\n');
}

/** What the person sees when they have to choose. */
export function chooseNotice(all, shown, missing = null) {
  const head =
    missing !== null
      ? `Harbor: there is no handoff ${missing}. ${all.length === 1 ? 'One is' : `${all.length} are`} waiting:`
      : `Harbor: ${shown.length} handoffs are waiting. Which one?`;
  const numbers = shown.map((h) => all.indexOf(h) + 1);
  return [
    head,
    ...shown.map((h) => listLineForPerson(h, all.indexOf(h) + 1)),
    `Say ${numbers.map((n) => `"handoff pick ${n}"`).join(' or ')}.`,
  ].join('\n');
}

const QUOTED_GOAL_MAX = 80;

/**
 * A goal as the person's one-line notice quotes it: its first sentence, less its closing
 * full stop and quote marks, cut to 80 characters, so the sentence around it ends once.
 */
export function quotedGoal(goal) {
  const text = String(goal ?? '').replace(/\s+/g, ' ').trim();
  const firstSentence = text.split(/(?<=[.!?])\s/u)[0] ?? text;
  let line = firstSentence.replace(/[.!?\s"'“”‘’]+$/u, '');
  if (line.length > QUOTED_GOAL_MAX) {
    const cut = line.slice(0, QUOTED_GOAL_MAX - 1);
    const lastSpace = cut.lastIndexOf(' ');
    line = `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.]+$/u, '')}…`;
  }
  return `"${line}"`;
}

/** What the person sees about the notes waiting: one line for one, every one for several. */
export function waitingNotice(handoffs) {
  if (handoffs.length > 1) {
    return [
      `Harbor: ${handoffs.length} handoffs are waiting for this repo:`,
      ...handoffs.map((h, i) => listLineForPerson(h, i + 1)),
      `Say "handoff pick 1" to "handoff pick ${handoffs.length}" to load one.`,
    ].join('\n');
  }
  const [first] = handoffs;
  const sender = fromWhomForPerson(first);
  const source = sender ? `${sender} handed you a task` : `a handoff is waiting from ${vendorName(first.vendor)}`;
  return `Harbor: ${source}, ${ago(first.createdAt)}: ${quotedGoal(first.goal)}. Say "handoff pick" to load it.`;
}

// ---- the server -------------------------------------------------------------

/** The caller's notes waiting for this repo, on any branch; `[]` on any failure. */
export async function fetchWaiting(apiBase, authHeader, { originUrl, sessionId }) {
  const params = new URLSearchParams({ originUrl });
  if (sessionId) params.set('sessionId', sessionId);
  const res = await getJson(`${apiBase}/context/handoffs?${params}`, authHeader, HANDOFF_REQUEST_TIMEOUT_MS);
  if (res?.status !== 200 || !Array.isArray(res.body?.handoffs)) return [];
  return res.body.handoffs;
}

/** Load one note and mark it picked; `null` when it could not be. */
export async function pickOnServer(apiBase, authHeader, id, vendor) {
  const res = await postJson(
    `${apiBase}/context/handoffs/${encodeURIComponent(id)}/pick`,
    authHeader,
    { vendor },
    HANDOFF_REQUEST_TIMEOUT_MS
  );
  return res?.status === 200 && res.body?.handoff ? res.body.handoff : null;
}

/**
 * Save the note; `{ ok: true, goal }` or `{ ok: false, why }` in words the person can act on.
 */
export async function saveOnServer(apiBase, authHeader, body) {
  const res = await postJson(`${apiBase}/context/handoffs`, authHeader, body, HANDOFF_REQUEST_TIMEOUT_MS);
  if (res === null) return { ok: false, why: 'Harbor did not answer in time. Type "handoff" again in a minute.' };
  if (res.status === 200) {
    return { ok: true, goal: res.body?.handoff?.goal ?? body.goal, recipient: res.body?.recipient ?? null };
  }
  if (res.status === 401) return { ok: false, why: 'your Harbor sign-in has expired. Run `harbor login`, then type "handoff" again.' };
  if (res.status === 403) return { ok: false, why: said('this sign-in cannot save handoffs. Sign in with `harbor login`.') };
  if (res.status === 404) return { ok: false, why: 'this Harbor server does not have handoffs yet.' };
  if (res.status === 429) return { ok: false, why: 'you reached the limit of 50 handoffs in 24 hours.' };
  return { ok: false, why: `Harbor answered with an error (${res.status}). Type "handoff" again in a minute.` };
}

// ---- the two entry points the hooks call --------------------------------------

const NOTHING_WAITING = [
  '<handoff_note>',
  'The person asked to carry on from a Harbor Handoff, but none is waiting for this repo, and no other session here left a trail in the last 3 days.',
  'Tell them in one line, and ask what they want to carry on with.',
  '</handoff_note>',
].join('\n');

/** The person's one line once a note is loaded. */
function pickedNotice(full) {
  return fromWhom(full) !== null
    ? `Harbor: picked up ${quotedGoal(full.goal)}, handed over by ${fromWhomForPerson(full)} ${ago(full.createdAt)}.`
    : `Harbor: picked up ${quotedGoal(full.goal)} from ${vendorName(full.vendor)}, ${ago(full.createdAt)}.`;
}

/**
 * The prompt hook's part: what to add to this turn's context and what to tell the person,
 * or `null` when this prompt has nothing to do with handoffs. Never throws.
 *
 * @param {{ apiBase: string, authHeader: string, agent: string, sessionId: string,
 *   originUrl: string, cwd: string, prompt: string, transcriptPath: string,
 *   firstTurn: boolean, noticeShown?: boolean }} turn
 * @returns {Promise<{ context: string, notice: string | null } | null>}
 */
export async function handoffForPrompt(turn) {
  try {
    return await handoffForPromptUnsafe(turn);
  } catch {
    return null;
  }
}

async function handoffForPromptUnsafe({ apiBase, authHeader, agent, sessionId, originUrl, cwd, prompt, transcriptPath, firstTurn, noticeShown = false }) {
  const trigger = parseHandoffTrigger(prompt);
  if (trigger === null && prompt) {
    noteSnapshotPrompt({ vendor: agent, sessionId, originUrl, cwd, branch: gitBranchOf(cwd), transcriptPath, prompt });
  }

  if (trigger?.kind === 'save') {
    const facts = gitFacts(cwd);
    writePending(sessionId, { vendor: agent, originUrl, to: trigger.to ?? null, ...facts });
    return { context: handoffRequestBlock(facts, trigger.to ?? null), notice: null };
  }

  const askedToPick = trigger?.kind === 'pick';
  const bareContinue = !askedToPick && firstTurn && isBareContinue(prompt);
  if (!askedToPick && !bareContinue && !firstTurn) return null;

  const waiting = await fetchWaiting(apiBase, authHeader, { originUrl, sessionId });
  const from = askedToPick ? trigger.from : null;
  const candidates = from ? waiting.filter((h) => h.vendor === from) : waiting;

  // A bare "continue" loads a note only when it is the person's own. A handed-over note is
  // the sender's instructions: it waits for an explicit "handoff pick", after the person
  // has been told who sent it.
  const ownOnly = candidates.length === 1 && fromWhom(candidates[0]) === null;
  if (askedToPick && trigger.id) {
    // One named by its id: that one or nothing, never another note in its place.
    const named = waiting.find((h) => h.id === trigger.id);
    const full = named ? await pickOnServer(apiBase, authHeader, named.id, agent) : null;
    if (full === null) {
      return {
        context: NOTHING_WAITING,
        notice: named
          ? 'Harbor: the handoff could not be loaded (Harbor did not answer). Try Pick up again in a minute.'
          : 'Harbor: that handoff is no longer waiting here. It was picked up, withdrawn or expired, or it is for another repo.',
      };
    }
    return { context: handoffNoteBlock(full, gitFacts(cwd)), notice: pickedNotice(full) };
  }
  if (askedToPick || (bareContinue && ownOnly)) {
    const asked = askedToPick ? trigger.n : null;
    // Never guess which note the person meant: with several and no number, they choose.
    if (askedToPick && asked === null && candidates.length > 1) {
      return { context: chooseBlock(waiting, candidates), notice: chooseNotice(waiting, candidates) };
    }
    if (asked !== null && asked > waiting.length && waiting.length > 0) {
      return { context: chooseBlock(waiting, waiting, asked), notice: chooseNotice(waiting, waiting, asked) };
    }
    // A number indexes the list the person was shown, which is every waiting note.
    const chosen = asked !== null ? waiting[asked - 1] : candidates[0];
    if (chosen) {
      const full = await pickOnServer(apiBase, authHeader, chosen.id, agent);
      if (full === null) {
        return {
          context: NOTHING_WAITING,
          notice: 'Harbor: the handoff could not be loaded (Harbor did not answer). Say "handoff pick" again in a minute.',
        };
      }
      return { context: handoffNoteBlock(full, gitFacts(cwd)), notice: pickedNotice(full) };
    }
    if (bareContinue) return null;
    const snap = latestSnapshot({ originUrl, sessionId, from });
    if (snap !== null) {
      return {
        context: snapshotBlock(snap, gitFacts(cwd)),
        notice: `Harbor: no handoff was saved, so this picks up your ${vendorName(snap.vendor)} session from ${ago(snap.at)}, from this machine's record.`,
      };
    }
    return { context: NOTHING_WAITING, notice: 'Harbor: no handoff is waiting for this repo.' };
  }

  if (firstTurn && waiting.length > 0) {
    return { context: waitingBlock(waiting, noticeShown), notice: waitingNotice(waiting) };
  }
  return null;
}

/**
 * The Stop hook's part: keep the reply in the snapshot, and when this turn answered a
 * `handoff`, save the note. Returns the line for the person, or `null`. Never throws.
 *
 * @param {{ agent: string, sessionId: string, reply: string,
 *   server: () => ({ apiBase: string, authHeader: string } | null) }} stop
 * @returns {Promise<string | null>}
 */
export async function handoffAtStop({ agent, sessionId, reply, server }) {
  try {
    noteSnapshotReply({ vendor: agent, sessionId, reply });
    const pending = takePending(sessionId);
    if (pending === null) return null;
    const parsed = extractNote(reply);
    if (parsed === null) {
      return 'Harbor: no handoff saved. The reply had no complete note (a Goal line and a Next section). Type "handoff" again.';
    }
    const target = server();
    if (target === null) return 'Harbor: no handoff saved, because this machine is not signed in to Harbor. Run `harbor login`.';
    const result = await saveOnServer(target.apiBase, target.authHeader, {
      originUrl: pending.originUrl,
      branch: pending.branch ?? null,
      headSha: pending.headSha ?? null,
      vendor: agent,
      sessionId,
      goal: parsed.goal,
      note: parsed.note,
      gitState: { dirty: Array.isArray(pending.dirty) ? pending.dirty : [], unpushed: pending.unpushed ?? null },
      ...(pending.to ? { to: pending.to } : {}),
    });
    if (!result.ok) return `Harbor: the handoff was not saved: ${result.why}`;
    if (result.recipient) {
      const unshared = unsharedWork({
        branch: pending.branch ?? null,
        dirty: Array.isArray(pending.dirty) ? pending.dirty : [],
        unpushed: pending.unpushed ?? null,
      });
      const told = result.recipient.notified ? ' They got a notification and an email.' : '';
      const warn = unshared ? ` They cannot see ${unshared} until you push.` : '';
      return `Harbor: handed to ${result.recipient.name}: ${quotedGoal(result.goal)}.${told}${warn}`;
    }
    return `Harbor: handoff saved: ${quotedGoal(result.goal)}. Say "handoff pick" in any agent in this repo to carry on.`;
  } catch {
    return null;
  }
}
