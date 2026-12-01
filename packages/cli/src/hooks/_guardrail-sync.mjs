// The synced guardrail file's projection: the server's rows in, the file the hook reads out.
// One copy, run by two writers: `guardrail-sync.ts` in the CLI process (`init`),
// and `_guardrail-refresh.mjs`, the PreToolUse hook's own background refresh.
//
// The hooks cannot import TypeScript, and two copies of this projection is how one writer
// starts dropping a rule the other keeps. Each caller brings only how to fetch and how to
// write. Imports only `node:crypto`, so the CLI process loads it without `_shared.mjs`'s
// module-scope reads. The origin normaliser is passed in for the same reason: the CLI has
// `origin.ts`, the hooks have `_shared.mjs`'s port, and `parity.test.ts` holds them together.
//

import { createHash } from 'node:crypto';

/** The server's modes this machine acts on, lowercased. Anything else is dropped. */
const MACHINE_MODES = { BLOCK: 'block', HOLD: 'hold', OBSERVE: 'observe' };

/**
 * A row's Space id, or `''`. A Space was called a project until 0.7.0, and a server
 * from before then sends `projectId` only, so the old name is read when the new one
 * is missing.
 */
export function spaceIdOf(row) {
  const id = row?.spaceId ?? row?.projectId;
  return typeof id === 'string' ? id : '';
}

/** The well-formed rows of `repoSpaces`, or none. Never throws on a strange body. */
export function repoSpacesOf(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row) => {
    if (row === null || typeof row !== 'object') return [];
    const { originUrl } = row;
    const spaceId = spaceIdOf(row);
    return typeof originUrl === 'string' && originUrl !== '' && spaceId !== ''
      ? [{ originUrl, spaceId }]
      : [];
  });
}

/**
 * Server rows to machine rules, dropping anything the hook could not use.
 *
 * A row is dropped rather than repaired. A rule with no `matcher.program` matches nothing,
 * and a rule with no `matcher.id` cannot be merged onto the shipped list. A half-usable rule
 * would read as protection and not be. The count comes back so the caller can report it.
 *
 * The mode is passed along, not enforced here. `allowedMode` in the hook downgrades an
 * enforcing rule with no remedy to `observe` for every rule whatever its source, so the gate
 * has one place to live.
 */
export function toMachineRules(rows) {
  const rules = [];
  const spaceRules = [];
  let dropped = 0;
  for (const row of rows) {
    const matcher = row?.matcher;
    if (!matcher || typeof matcher.id !== 'string' || matcher.id === '') {
      dropped += 1;
      continue;
    }
    /**
     * **Usability is checked per FAMILY, and a rule belongs to the family whose
     * predicate it carries.** A command rule matches nothing without `program`; a file
     * rule matches nothing without `pathGlob`. There is no `kind` field on either side
     * of the wire, here or in the hook, so there is no way to write a rule that claims
     * to be one thing and is shaped like the other.
     */
    const command = 'program' in matcher && typeof matcher.program === 'string' && matcher.program !== '';
    const file =
      'pathGlob' in matcher &&
      Array.isArray(matcher.pathGlob) &&
      matcher.pathGlob.length > 0;
    // The third family, an MCP tool call, routed by `mcpTool` the same way.
    const mcp = typeof matcher.mcpTool === 'string' && matcher.mcpTool !== '';
    // Harbor Guard rule B: the fourth, a list of approved MCP servers (`_mcp-approved.mjs`).
    // An empty list is a real rule (in Observe it shows every server it would stop).
    const approved = Array.isArray(matcher.mcpApproved);
    // Dropped when it carries NO family's predicate and equally when it carries MORE
    // than one. A rule with `program` and `pathGlob` is claimed by both families on the
    // machine, which is one row refusing the same call twice. Neither reading is
    // recoverable, so it does nothing.
    if ([command, file, mcp, approved].filter(Boolean).length !== 1) {
      dropped += 1;
      continue;
    }
    // A mode this machine cannot act on (such as `WARN`) is dropped, never coerced: mapping
    // an unknown mode onto `block` would turn a weak rule into a hard refusal, and a sync
    // must never strengthen a rule by itself. The caller reports the count. `OBSERVE` is
    // kept: it cannot refuse anything (`allowedMode`), and it is the only way a rule written
    // on the page is seen firing. A hook that does not know `hold` reads it as observe,
    // which counts and refuses nothing.
    const mode = MACHINE_MODES[row.mode];
    if (mode === undefined) {
      dropped += 1;
      continue;
    }
    const fires = row.evidence?.fires;
    const rule = {
      ...matcher,
      mode,
      why: typeof row.title === 'string' ? row.title : '',
      guardrailId: row.id,
      ...(row.remedy ? { remedy: row.remedy } : {}),
      ...(typeof fires === 'number' ? { seen: fires } : {}),
    };
    /**
     * **A Space's rule goes in its own list, and that is the whole safety of
     * the update.** Hooks are copied into `~/.harbor/bin` by `init`, so a
     * machine can run this writer beside a 0.5.11 hook until its next `harbor
     * update`. That hook reads `rules` and ignores the Space id: a Space's rule
     * there would refuse in every repo. In `spaceRules` it refuses in none.
     *
     * Written as `spaceId`. A 0.6.x hook looks for `projectId` and so runs no Space
     * rule from a file this writes until its next `harbor update`: it refuses less,
     * never more. Readers take either name (`_guardrail.mjs`).
     */
    const spaceId = spaceIdOf(row);
    if (spaceId !== '') {
      spaceRules.push({ ...rule, spaceId });
    } else {
      rules.push(rule);
    }
  }
  return { rules, spaceRules, dropped };
}

/**
 * `repoSpaces` as the file stores it: origin to Space, keyed by the same
 * normalisation the hook applies to the repo it runs in.
 */
export function repoSpaceMap(rows, normalize) {
  const map = {};
  for (const row of rows) {
    const origin = normalize(row.originUrl);
    if (origin !== '') map[origin] = row.spaceId;
  }
  return map;
}

/**
 * The whole file, exactly as both writers put it on disk, and how many rows it dropped.
 *
 * An EMPTY set is a file, and that is deliberate. Empty means *this workspace arms
 * nothing*, and the only way a demotion reaches a machine is for the empty set to land. Both
 * callers write only after a fetch that succeeded: a failed one leaves the last set where it is.
 */
export function syncedFileBody(workspaceId, guardrails, repoSpaces, normalize, syncedAt) {
  const { rules, spaceRules, dropped } = toMachineRules(guardrails);
  const body = {
    /**
     * Bumped only when the READER has to change. The hook ignores it today and
     * takes `rules` on its shape, which is what lets an older hook keep working
     * against a newer writer.
     */
    version: 1,
    workspaceId,
    syncedAt,
    rules,
    /**
     * Two keys an older hook never reads, so no version bump. A Space's
     * rule applies only in a repo `repoSpaces` puts in that Space. A repo missing
     * from the map (unbound, bound workspace-wide, or in a Space this person cannot
     * read) runs no Space rule at all.
     */
    spaceRules,
    repoSpaces: repoSpaceMap(repoSpaces, normalize),
  };
  body.rulesDigest = rulesDigest(body);
  return { body, dropped };
}

/**
 * A fingerprint of what a synced file enforces: its rules, its Space rules and its repo map.
 *
 * The tamper alarm. Both writers stamp it on the file, so
 * the next refresh can tell a file someone edited since (`rulesEditedSince`) from one Harbor
 * wrote. The refresh puts the synced rules back either way; this is how a lead hears that
 * someone's agent took them off. It stops nothing, and an agent that reads this code can
 * write a matching fingerprint: it catches the edit that does not know it is watched.
 */
export function rulesDigest(body) {
  const enforced = JSON.stringify([body?.rules ?? null, body?.spaceRules ?? null, body?.repoSpaces ?? null]);
  return createHash('sha256').update(enforced).digest('hex');
}

/**
 * True when a synced file's rules do not match the fingerprint they were written with.
 * False for a file with no fingerprint (written by an older CLI) or no file at all.
 */
export function rulesEditedSince(body) {
  return typeof body?.rulesDigest === 'string' && rulesDigest(body) !== body.rulesDigest;
}
