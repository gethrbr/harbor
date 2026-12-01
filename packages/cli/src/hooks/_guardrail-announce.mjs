// The one line that tells a developer a guardrail was turned on.
//
// A guardrail nobody was told about is one somebody meets as a refusal. Guardrails are
// turned on at /guardrails, which a developer at work rarely opens. So on the first turn of a
// session, each guardrail this machine has not announced yet gets one line in the person's
// own window: what it stops (or counts), and why.
//
// Remembered per guardrail and per effect, in `~/.harbor/guardrails-announced.json`. A
// guardrail that moves from counting to stopping is said again, and so is one that is
// removed and turned back on. Synced guardrails only: a rule the developer wrote into
// their own `guardrails.json` is one they already know about.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { FILE_CANDIDATES, effectiveFileCandidates } from './_file-guardrail.mjs';
import { CANDIDATES, GUARDRAIL_SYNCED_PATH, allRules, effectiveCandidates, modeOf, spaceRulesFor } from './_guardrail.mjs';
import { printable } from './_printable.mjs';
import { HARBOR_DIR, placeOf, readJsonFile, said, writeAtomicSync } from './_shared.mjs';

export const GUARDRAILS_ANNOUNCED_PATH = join(HARBOR_DIR, 'guardrails-announced.json');

/** Lines past this become one "and N more", so turning on ten does not bury the prompt. */
const MAX_LINES = 3;

/** The ids synced to this machine for this repo: the workspace's, and this repo's Space's. */
function repoSyncedIds(originUrl) {
  const synced = readJsonFile(GUARDRAIL_SYNCED_PATH);
  const workspace = Array.isArray(synced?.rules) ? synced.rules : [];
  return new Set(
    [...workspace, ...spaceRulesFor(originUrl)]
      .map((r) => (r && typeof r.id === 'string' ? r.id : ''))
      .filter((id) => id !== '')
  );
}

/**
 * Every id synced to this machine, in any repo: the workspace's rules and every
 * Space's. What decides whether an announcement is dropped from the record.
 *
 * Not `repoSyncedIds(originUrl)`, which depends on the repo: a session in a repo of another Space
 * would drop this repo's Space guardrails from the record. Only a rule absent from the whole
 * file is gone from the workspace, and only its return is news.
 */
function syncedIds() {
  const synced = readJsonFile(GUARDRAIL_SYNCED_PATH);
  const all = [
    ...(Array.isArray(synced?.rules) ? synced.rules : []),
    ...(Array.isArray(synced?.spaceRules) ? synced.spaceRules : []),
  ];
  return new Set(all.map((r) => (r && typeof r.id === 'string' ? r.id : '')).filter((id) => id !== ''));
}

/** How a guardrail reads in one line: the command, or the files. Same words as the server's card. */
export function describeGuardrail(candidate) {
  if (Array.isArray(candidate.pathGlob) && candidate.pathGlob.length > 0) {
    // A read rule (Harbor Guard rule A) said "stops edits to `**/.env`" while it stopped reads.
    const verb = candidate.tool === 'Read' ? 'reads of' : 'edits to';
    return `${verb} \`${candidate.pathGlob[0]}\``;
  }
  const words = [
    candidate.program,
    ...(Array.isArray(candidate.argv) ? candidate.argv : []),
    ...(Array.isArray(candidate.flags) ? candidate.flags : []),
    ...(Array.isArray(candidate.anyFlags) ? candidate.anyFlags.slice(0, 1) : []),
    ...(typeof candidate.afterToken === 'string' ? [candidate.afterToken] : []),
  ].filter((w) => typeof w === 'string' && w !== '');
  return `\`${words.join(' ')}\``;
}

/**
 * What a guardrail does on this machine, which is not always what the workspace asked for.
 * Refusing takes `toolGuard`; counting takes the repo's capture switch (`harbor off
 * --capture` pauses it). `null` is a guardrail that does nothing here, which is not
 * announced: a line about it would describe something that does not happen.
 */
function effectHere(candidate, { toolGuard, capture }) {
  const mode = modeOf(candidate);
  if (mode !== 'observe' && toolGuard) return mode;
  return capture ? 'observe' : null;
}

function lineFor(candidate, effect, originUrl) {
  // A synced rule brings its command and its reason from the server.
  const what = printable(describeGuardrail(candidate));
  const place = placeOf(originUrl);
  const reason = printable(typeof candidate.why === 'string' ? candidate.why : '');
  const why = reason !== '' ? ` Why: ${reason}` : '';
  if (effect === 'block') return `⚓ ${said('Harbor now stops')} ${what} ${place}.${why}`;
  if (effect === 'hold') return `⚓ ${said('Harbor now asks you to confirm')} ${what} ${place}.${why}`;
  if (modeOf(candidate) !== 'observe') {
    return `⚓ ${said('Harbor asks to stop')} ${what}, but guardrails are off on this machine (\`toolGuard: false\`), so here it is only counted.${why}`;
  }
  return `⚓ ${said('Harbor now counts')} ${what} ${place}: it still runs, and ${said('each run is counted')}.${why}`;
}

/**
 * What to tell the person this session, and how to remember having told them.
 *
 * Returns `{ message, commit }`: `message` is `null` when there is nothing new, and
 * `commit()` records the current set as announced. The caller commits only once the
 * line is actually on its way to a host that shows it, so a host with no channel for
 * it (Cursor) never uses up the announcement.
 *
 * Fails quiet in every direction. This runs on the first prompt of a session; a
 * throw here must never cost the person their Harbor context.
 */
export function guardrailAnnouncement(originUrl, { toolGuard = true, capture = true, path = GUARDRAILS_ANNOUNCED_PATH } = {}) {
  const none = { message: null, commit: () => {} };
  try {
    const synced = repoSyncedIds(originUrl);
    if (synced.size === 0 && readJsonFile(path) === null) return none;
    const rules = allRules(originUrl);
    const active = [
      ...effectiveCandidates(CANDIDATES, rules),
      ...effectiveFileCandidates(FILE_CANDIDATES, rules),
    ]
      .filter((c) => synced.has(c.id))
      .map((c) => ({ candidate: c, effect: effectHere(c, { toolGuard, capture }) }))
      .filter((a) => a.effect !== null);

    const told = readJsonFile(path);
    const before = told !== null && typeof told === 'object' && !Array.isArray(told) ? told : {};
    const fresh = active.filter((a) => before[a.candidate.id] !== a.effect);

    // Stopping first: it is the one that changes what happens to the next command.
    const ordered = [...fresh].sort((a, b) => (a.effect === 'observe' ? 1 : 0) - (b.effect === 'observe' ? 1 : 0));
    const named = ordered.slice(0, MAX_LINES);

    /**
     * Remembers only what it NAMED. Five turned on at once get three
     * lines and "2 more" today, and the other two by name next session; writing all
     * five down would mean two guardrails nobody was ever told the name of. A
     * guardrail removed from the workspace is forgotten, so its return is news again.
     */
    const known = syncedIds();
    const removed = Object.keys(before).some((id) => !known.has(id));
    const commit = () => {
      if (named.length === 0 && !removed) return;
      const next = Object.fromEntries(Object.entries(before).filter(([id]) => known.has(id)));
      for (const a of named) next[a.candidate.id] = a.effect;
      try {
        mkdirSync(HARBOR_DIR, { recursive: true });
        // A rename, so a second session's first turn reads the old list or the new
        // one, never a torn file it would take for "nothing announced yet".
        writeAtomicSync(path, `${JSON.stringify(next, null, 2)}\n`);
      } catch {
        // best effort: an announcement that cannot be remembered is said once more
      }
    };
    if (named.length === 0) return { message: null, commit };

    const lines = named.map((a) => lineFor(a.candidate, a.effect, originUrl));
    const rest = ordered.length - named.length;
    if (rest > 0) {
      lines.push(`⚓ …and ${rest} more guardrail${rest === 1 ? '' : 's'}${said(', named next session')}.`);
    }
    return { message: lines.join('\n'), commit };
  } catch {
    return none;
  }
}
