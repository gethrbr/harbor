// The turn check: at the end of a turn, Harbor reads what the turn did (the files it edited,
// the commands it ran) and runs the guard's own matchers over them. A rule the person armed
// (Hold or Block) that the turn broke anyway sends the agent back once, with the rule's words
// and where it came from.
//
// What it catches is what the guard before the call did not stop: a machine with the guard
// off (`toolGuard: false`), an agent or a path the pre-tool hook never sees, a call made while
// the rule was being synced. A call the guard already stopped, asked about or let through on
// the person's `harbor allow-once` is left alone: the person or the guard decided it. Rules
// in Observe are a trial: they count and never send anything back.
//
// Free: no model, no request. The one record is a `sent-back` row in the guard's stop log
// (`noteGuardStop`), which `harbor thread` shows as "Harbor sent it back" in the chat, and a
// latch per session so one break is never sent back twice. Node built-ins only; nothing
// here throws.

import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CANDIDATES,
  GUARD_STOPS_OLD_PATH,
  GUARD_STOPS_PATH,
  allRules,
  candidatesFor,
  effectiveCandidates,
  modeOf,
  noteGuardStop,
  ruleLayers,
} from './_guardrail.mjs';
import { FILE_CANDIDATES, absolutePath, effectiveFileCandidates, fileCandidatesFor, normaliseTool } from './_file-guardrail.mjs';
import { resolve as resolveCommand } from './_resolve-command.mjs';
import { HARBOR_DIR, redactSecrets, writeAtomicSync } from './_shared.mjs';
import { entryEditedPaths, shellCommands, transcriptEntries } from './_session-work.mjs';
import { personPrompt } from './_transcript.mjs';

/** The latch: which breaks each session was already sent back for. */
export const TURN_CHECK_DIR = join(HARBOR_DIR, 'turn-check');
/** At most this many rules in one send-back: the agent fixes the first ones, the rest next time. */
const SENT_BACK_MAX = 3;
/** A rule's words, at most, in the note. */
const RULE_CHARS = 300;
/** A command or path, at most, in the note. */
const SUBJECT_CHARS = 200;
/** The stop log rows that mean the guard or the person already decided this call. */
const DECIDED = new Set(['denied', 'asked', 'lifted', 'sent-back']);

/** Claude Code's and Cursor's edit tools, by the word the file rules use. */
function fileTool(name) {
  if (name === 'Write') return 'Write';
  if (name === 'StrReplace' || name === 'ApplyPatch') return 'Edit';
  return normaliseTool(name);
}

/**
 * What the turn did: the files it edited and the commands it ran, since the person's last
 * message. Only calls that ran: a tool result the host marked as an error (the guard refused
 * it, the edit failed) takes its call back out. Codex's records say what happened already
 * (`patch_apply_end` with `success`), so those are taken as they are.
 *
 * @param {string} transcriptPath
 * @returns {{ edits: Array<{ tool: 'Edit' | 'Write', path: string }>, commands: string[] }}
 */
export function turnActions(transcriptPath) {
  let calls = new Map();
  let codex = { edits: [], commands: [] };
  const failed = new Set();
  for (const entry of transcriptEntries(transcriptPath)) {
    if (personPrompt(entry) !== null) {
      // A new turn: what came before it is an earlier turn's work.
      calls = new Map();
      codex = { edits: [], commands: [] };
      failed.clear();
      continue;
    }
    const content = entry?.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === 'tool_result' && block.is_error === true && typeof block.tool_use_id === 'string') {
          failed.add(block.tool_use_id);
          continue;
        }
        if (block?.type !== 'tool_use') continue;
        const one = { message: { content: [block] } };
        const tool = fileTool(block.name);
        const edits = tool === null || tool === 'Read' ? [] : entryEditedPaths(one).map((path) => ({ tool, path }));
        const commands = shellCommands(one);
        if (edits.length === 0 && commands.length === 0) continue;
        calls.set(typeof block.id === 'string' && block.id !== '' ? block.id : `#${calls.size}`, { edits, commands });
      }
      continue;
    }
    // Codex's rollout: a patch that applied, a command its `exec` program ran.
    for (const path of entryEditedPaths(entry)) codex.edits.push({ tool: 'Edit', path });
    codex.commands.push(...shellCommands(entry));
  }
  const edits = [...codex.edits];
  const commands = [...codex.commands];
  for (const [id, call] of calls) {
    if (failed.has(id)) continue;
    edits.push(...call.edits);
    commands.push(...call.commands);
  }
  return { edits, commands };
}

/** The guard's stop log rows for this session: `ruleId`, then the subject, as one key. */
function decidedCalls(sessionId, files = [GUARD_STOPS_OLD_PATH, GUARD_STOPS_PATH]) {
  const keys = new Set();
  for (const file of files) {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.includes(sessionId)) continue;
      try {
        const row = JSON.parse(line);
        if (row?.sessionId === sessionId && DECIDED.has(row.outcome)) keys.add(`${row.ruleId}\0${row.subject}`);
      } catch {
        // A torn line: skip it.
      }
    }
  }
  return keys;
}

/** The key a break is known by, the way the stop log keeps it (the subject redacted). */
function breakKey(ruleId, subject) {
  return `${ruleId}\0${redactSecrets(subject)}`;
}

/**
 * The armed rules this turn broke, at most one entry per rule (its first call), in the order
 * the turn made them. Calls the guard or the person already decided are left out.
 *
 * @param {{ sessionId: string, cwd: string, originUrl: string,
 *   actions: { edits: Array<{ tool: string, path: string }>, commands: string[] },
 *   stopLogs?: string[], rules?: unknown[] }} turn
 * @returns {Array<{ ruleId: string, guardrailId: string | null, rule: string, mode: string,
 *   via: 'command' | 'file', subject: string, space: boolean }>}
 */
export function turnBreaks({ sessionId, cwd, originUrl, actions, stopLogs, rules }) {
  const ruleList = rules ?? allRules(originUrl, ruleLayers(originUrl));
  const armed = (c) => modeOf(c) !== 'observe';
  const commandRules = effectiveCandidates(CANDIDATES, ruleList).filter(armed);
  const fileRules = effectiveFileCandidates(FILE_CANDIDATES, ruleList).filter((c) => armed(c) && c.tool !== 'Read');
  if (commandRules.length === 0 && fileRules.length === 0) return [];
  const decided = decidedCalls(sessionId, stopLogs);
  const found = new Map();
  const note = (candidate, via, subject) => {
    if (found.has(candidate.id) || decided.has(breakKey(candidate.id, subject))) return;
    found.set(candidate.id, {
      ruleId: candidate.id,
      guardrailId: typeof candidate.guardrailId === 'string' ? candidate.guardrailId : null,
      rule: typeof candidate.why === 'string' && candidate.why.trim() !== '' ? candidate.why.trim() : candidate.id,
      mode: modeOf(candidate),
      via,
      subject,
      space: typeof candidate.spaceId === 'string' || typeof candidate.projectId === 'string',
    });
  };
  if (fileRules.length > 0) {
    for (const edit of actions.edits) {
      const path = absolutePath(edit.path, cwd);
      if (path === '') continue;
      const call = { tool: edit.tool, path, cwd };
      for (const candidate of fileCandidatesFor(call, fileRules)) note(candidate, 'file', `${call.tool} ${path}`);
    }
  }
  if (commandRules.length > 0) {
    for (const command of actions.commands) {
      for (const call of resolveCommand(command, cwd)) {
        for (const candidate of candidatesFor(call, commandRules, command)) note(candidate, 'command', command);
      }
    }
  }
  return [...found.values()];
}

function latchPath(sessionId) {
  return join(TURN_CHECK_DIR, `${String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
}

function readLatch(sessionId) {
  try {
    const value = JSON.parse(readFileSync(latchPath(sessionId), 'utf8'));
    return Array.isArray(value?.sent) ? new Set(value.sent.filter((k) => typeof k === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function writeLatch(sessionId, sent) {
  try {
    mkdirSync(TURN_CHECK_DIR, { recursive: true, mode: 0o700 });
    writeAtomicSync(latchPath(sessionId), JSON.stringify({ v: 1, at: new Date().toISOString(), sent: [...sent].slice(-200) }));
  } catch {
    // Unwritten: the `sent-back` stop row still keeps the same call from going back twice.
  }
}

function cut(text, max) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Where a rule came from, in words the agent can repeat to the person. */
function whereFrom(found) {
  const kind = found.space ? "a Harbor guardrail for this repo's Space" : 'a Harbor guardrail for this repo';
  return `${kind}, in ${found.mode === 'block' ? 'Block' : 'Hold'}`;
}

/** The note the agent gets: each rule, where it came from, and the call that broke it. */
export function sentBackReason(breaks) {
  const lines = [
    `Harbor checked this turn's work against the rules for this repo, and it breaks ${breaks.length === 1 ? 'one' : breaks.length}:`,
    ...breaks.map(
      (b) => `- "${cut(b.rule, RULE_CHARS)}" (${whereFrom(b)}). Broken by ${b.via === 'file' ? 'the change to' : 'running'}: ${cut(b.subject.replace(/^(?:Edit|Write) /, ''), SUBJECT_CHARS)}`
    ),
    'Fix it now the way the rule asks (undo or redo that change), then say in one line what you changed. If the rule is wrong for this case, stop and tell the person instead of working around it.',
  ];
  return lines.join('\n');
}

/** The line the person sees. */
export function sentBackNotice(breaks) {
  const first = breaks[0];
  const more = breaks.length > 1 ? ` (+${breaks.length - 1} more)` : '';
  return `Harbor sent it back: "${cut(first.rule, 120)}"${more}`;
}

/**
 * The whole check for one Stop: what the turn broke that was not sent back before, recorded
 * (stop log and latch) as sent. Empty when nothing is to be sent. Never throws.
 *
 * @param {{ sessionId: string, cwd: string, originUrl: string, transcriptPath: string }} turn
 */
export function sendBackOnce({ sessionId, cwd, originUrl, transcriptPath }) {
  try {
    if (!sessionId || !cwd || !originUrl || !transcriptPath) return [];
    const actions = turnActions(transcriptPath);
    if (actions.edits.length === 0 && actions.commands.length === 0) return [];
    const sent = readLatch(sessionId);
    const breaks = turnBreaks({ sessionId, cwd, originUrl, actions })
      .filter((b) => !sent.has(breakKey(b.ruleId, b.subject)))
      .slice(0, SENT_BACK_MAX);
    if (breaks.length === 0) return [];
    for (const b of breaks) {
      sent.add(breakKey(b.ruleId, b.subject));
      noteGuardStop(
        sessionId,
        {
          mode: b.mode,
          via: b.via,
          subject: b.subject,
          id: b.ruleId,
          why: b.rule,
          ...(b.guardrailId ? { guardrailId: b.guardrailId } : {}),
        },
        'sent-back',
        redactSecrets
      );
    }
    writeLatch(sessionId, sent);
    return breaks;
  } catch {
    return [];
  }
}
