// The observe rung: it counts, and it never speaks.
//
// A guardrail that cannot stop a command cannot break a developer's session, so the observe
// rung can run before anyone has decided whether a matcher is right. `CANDIDATES` below is a
// seed list under observation: none of these can do anything but increment a counter in a
// local file.
//
// The ledger holds paths, and the paths stay on this machine. A row keeps resolved argv,
// because scoping is the hard part: a blanket `rm -r*` rule is noise when many targets are
// scratch directories. `guardrail-drain.ts` uploads only a projection, `{candidateKey, mode,
// program, via, targetClass, operandCount, sessionId, firedAt}` plus the repo's origin URL:
// the bucket and the arity, never the operands.

import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { HARBOR_DIR, gitRoot, hostAgentName, normalizeOriginUrl } from './_shared.mjs';
import { basename, resolve } from './_resolve-command.mjs';
import { BUCKETS, classifyCall } from './_target-class.mjs';
import { liveGrants, refusalCode, takeGrants } from './_allow-once.mjs';

export const GUARDRAIL_FIRES_PATH = join(HARBOR_DIR, 'guardrail-fires.jsonl');

/**
 * The rules this machine actually carries, over and above the shipped list.
 *
 * A person writes this file by hand. The hook does not care who writes it.
 *
 * It exists because promotion by editing the installed hook is not promotion: a candidate
 * armed by patching `~/.harbor/bin/_guardrail.mjs` is erased by the next `init`, update or
 * reinstall, leaving someone who believes they are protected running unguarded. Enforcement
 * state has to live in data the installer does not own.
 */
export const GUARDRAIL_RULES_PATH = join(HARBOR_DIR, 'guardrails.json');

/**
 * The same thing, written by the workspace instead of by a person.
 *
 * A rule authored on `/guardrails` reaches a machine through this file. The PreToolUse
 * hook's background refresh (`_guardrail-refresh.mjs`) and `harbor init` write it;
 * nothing on the PreToolUse path waits on a fetch.
 *
 * It is a separate file from the one above on purpose. A writer that rewrote
 * `guardrails.json` would silently restore, on the next refresh, whatever a human had just
 * turned off. So the refresh owns this file wholly and nothing else, and the local file wins
 * where the two name the same rule (see `allRules`).
 */
export const GUARDRAIL_SYNCED_PATH = join(HARBOR_DIR, 'guardrails.synced.json');

/**
 * Past this the live log is dropped and restarted.
 *
 * It is a backstop for a machine that never drains (never signed in, or offline for a
 * month), where the alternative is a file that grows without limit. Normally the Stop hook's
 * drain (`_fire-drain.mjs`) rotates this file away on every Stop and deletes the rotated copy
 * only on a confirmed 200. It applies to the live ledger only: the rotated
 * `guardrail-fires.sending.jsonl` holds rows nobody has acknowledged, and nothing here may
 * touch it.
 */
const FIRES_MAX_BYTES = 512 * 1024;

/**
 * A candidate's matcher: `{ program, argv?, flags?, anyFlags?, notFlags?, afterToken?,
 * minPositional? }`, compared against the resolved `{program, argv}`, case-sensitively.
 *   - `argv`        consecutive tokens from the first non-flag argument, so `git -C x push`
 *                   still matches `['push']`.
 *   - `flags`       every one present. `-r` also matches inside a cluster (`-rf`).
 *   - `anyFlags`    at least one present. `notFlags`: none present.
 *   - `afterToken`  a literal that must appear, and the point `minPositional` counts from.
 *   - `minPositional` how many non-flag arguments follow `afterToken` (or the matched `argv`).
 * A candidate may also carry a `remedy`, `{ run, cwd?, does }`: when a rule refuses a
 * command, the refusal hands back the command to run instead. It must be real in the repo.
 */
function isFlag(token) {
  return typeof token === 'string' && token.startsWith('-') && token !== '--';
}

function hasFlag(argv, flag, named = []) {
  if (argv.includes(flag)) return true;
  // A long flag also counts with its value glued on: `--force-with-lease=main:8e21413` is
  // `--force-with-lease`.
  if (flag.startsWith('--') && argv.some((a) => typeof a === 'string' && a.startsWith(`${flag}=`))) return true;
  // A value also counts glued on: `flags: ['--env', 'prod']` stores a rule on `--env prod`,
  // and `--env=prod` is the same call. It must be glued to a long flag the rule names: read
  // glued to any flag, `--env=staging --profile=prod` would count as a prod run. A value in
  // `anyFlags` (`['prod', 'production']`) or `notFlags` is still a value.
  if (!flag.startsWith('-') && named.some((f) => argv.includes(`${f}=${flag}`))) return true;
  // A short flag also counts inside a cluster: `-r` is present in `-rf`.
  if (!/^-[A-Za-z]$/.test(flag)) return false;
  const letter = flag[1];
  return argv.some((a) => /^-[A-Za-z]+$/.test(a) && a.slice(1).includes(letter));
}

/**
 * Flags that take a value, per program, so the subcommand walk below can step over both
 * tokens instead of mistaking the value for the subcommand. Without it,
 * `git -C /work/repo push --force` puts `/work/repo` where the walk expects `push`, and the
 * rule quietly matches nothing.
 *
 * Only where the flag is known to take a value: reading a valueless flag as value-taking
 * makes the walk eat the real subcommand. An unknown flag is stepped over as one token.
 */
const GLOBAL_VALUE_FLAGS = {
  git: new Set(['-C', '-c', '--git-dir', '--work-tree', '--exec-path', '--namespace']),
  kubectl: new Set(['-n', '--namespace', '--context', '--kubeconfig', '--cluster', '--user', '--as', '-s', '--server']),
  // Compose's own flags sit between `compose` and `down`, which is why the walk steps
  // before every wanted token rather than only before the first. Kept flat rather than
  // scoped to `compose`: none of these is a valueless flag anywhere else in docker.
  docker: new Set(['-H', '--host', '--context', '--config', '--log-level', '-f', '--file', '-p', '--project-name', '--project-directory', '--env-file']),
  aws: new Set(['--profile', '--region', '--endpoint-url', '--output', '--cli-read-timeout', '--cli-connect-timeout']),
  gh: new Set(['-R', '--repo']),
  npm: new Set(['--prefix', '-C', '--cwd', '--dir', '--workspace', '-w']),
  pnpm: new Set(['--prefix', '-C', '--cwd', '--dir', '--filter', '-w', '--workspace']),
  yarn: new Set(['--cwd', '--prefix']),
  bun: new Set(['--cwd']),
};

/**
 * The first index at or after `start` that is not a flag, stepping over the value of a flag
 * this program is known to take one for. An inline `--profile=prod` is a single token and
 * already steps correctly as an ordinary flag, so it is excluded by the `=` test rather
 * than by a second table.
 */
function skipFlags(argv, start, program) {
  const table = GLOBAL_VALUE_FLAGS[program];
  let i = start;
  while (i < argv.length && isFlag(argv[i])) {
    const takesValue = table !== undefined && !argv[i].includes('=') && table.has(argv[i]);
    i += takesValue && i + 1 < argv.length ? 2 : 1;
  }
  return i;
}

/**
 * The tokens a matcher's predicates apply to: argv with the subcommand prefix consumed
 * and, when the matcher names an `afterToken`, everything up to and including it dropped.
 * `null` means the prefix did not match at all.
 *
 * Shared by `matches` and `operandsOf` so they cannot drift: the remedy templater needs the
 * same slice the predicate judged, or a rule would refuse one set of paths and hand back a
 * command naming a different set.
 */
function operands(matcher, call) {
  const argv = Array.isArray(call.argv) ? call.argv : [];
  const wanted = matcher.argv ?? [];
  // Anchored, not a search. Each wanted token has to be the next token once flags are
  // stepped over, so `git log --oneline push` does not match `argv: ['push']`.
  let cursor = skipFlags(argv, 0, call.program);
  for (let i = 0; i < wanted.length; i++) {
    if (i > 0) cursor = skipFlags(argv, cursor, call.program);
    if (argv[cursor] !== wanted[i]) return null;
    cursor += 1;
  }
  let after = argv.slice(cursor);
  if (matcher.afterToken !== undefined) {
    const at = after.indexOf(matcher.afterToken);
    if (at === -1) return null;
    after = after.slice(at + 1);
  }
  return after;
}

/** The operand list of a candidate that has already matched, flags removed. */
export function operandsOf(matcher, call) {
  if (!matcher || !call) return [];
  return (operands(matcher, call) ?? []).filter((a) => !isFlag(a));
}

/**
 * `targetClass` says what kind of path a command names (the buckets in `BUCKETS`), which
 * `{program, argv, flags}` cannot: it separates `rm -rf` on a regenerable build directory from
 * `rm -rf` on a source tree.
 *
 * A `targetClass` that names nothing recognisable is treated as no constraint, not as
 * "never fire": a rule that silently stops firing looks exactly like a rule that found nothing.
 */
function wantedClasses(value) {
  const raw = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
  const known = raw.filter((b) => typeof b === 'string' && BUCKETS.includes(b));
  return known.length > 0 ? known : null;
}

/**
 * Whether a matcher's operands are targets (things the command acts on) or merely arguments,
 * as in `git checkout -- a.ts` versus `git commit -m x`. Only the matcher knows:
 * `targetClass` names the buckets it cares about and `minPositional` counts the things it
 * acts on. With neither, the fire has no target to file, which is not the same as `unknown`.
 */
export function aboutTargets(matcher) {
  if (!matcher) return false;
  return (
    matcher.targetClass !== undefined || typeof matcher.minPositional === 'number'
  );
}

/**
 * The same call in the spelling the rules are written in. Each of these is the same act as
 * a shipped rule's command:
 *   - `tofu` is OpenTofu, `terraform`'s fork with the same commands;
 *   - `pnpm publish`, `bun publish`, `yarn publish` and npm's own `npm pub` publish to npm;
 *   - `git push origin +main` is a force push of that ref (the `+` in a refspec);
 *   - `git commit -n` is `--no-verify`, alone or in a cluster before a value flag (`-nm x`;
 *     `-mn` is the message "n");
 *   - `rm -R` and `rm --recursive` are `rm -r`.
 * A flag is only ever added, so a rule that matches the typed call still matches.
 */
const PUBLISHERS_TO_NPM = new Set(['pnpm', 'bun', 'yarn']);
const GIT_COMMIT_VALUE_LETTERS = /[mcCFt]/;

function canonicalCall(call) {
  const argv = Array.isArray(call.argv) ? call.argv : [];
  if (call.program === 'tofu') return { ...call, program: 'terraform' };
  if (PUBLISHERS_TO_NPM.has(call.program) && argv[0] === 'publish') return { ...call, program: 'npm' };
  if (call.program === 'npm' && /^pub(?:l|li)?$/.test(argv[0] ?? '')) return { ...call, argv: ['publish', ...argv.slice(1)] };
  if (call.program === 'rm' && argv.some((a) => a === '--recursive' || /^-[A-Za-z]*R/.test(a))) return { ...call, argv: [...argv, '-r'] };
  if (call.program !== 'git') return call;
  // The subcommand is the first word that is not a flag or a global flag's value (`git -C . push`).
  let at = 0;
  while (at < argv.length && argv[at].startsWith('-')) at += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(argv[at]) ? 2 : 1;
  const verb = argv[at];
  if (verb === 'push' && argv.slice(at + 1).some((a) => /^\+\S/.test(a))) return { ...call, argv: [...argv, '--force'] };
  if (verb === 'commit') {
    const noVerify = argv.some((a) => {
      if (!/^-[A-Za-z]+$/.test(a)) return false;
      const at = a.indexOf('n');
      return at > 0 && !GIT_COMMIT_VALUE_LETTERS.test(a.slice(1, at));
    });
    if (noVerify) return { ...call, argv: [...argv, '--no-verify'] };
  }
  return call;
}

/**
 * Whether `call` is what `matcher` describes, as typed or in the rules' spelling
 * (`canonicalCall`). Both, never only the canonical one: a synced rule on `tofu apply`
 * or `pnpm publish` names the call as typed, and rewriting it away would disarm that rule.
 */
export function matches(matcher, call, command = '') {
  if (matchesAsTyped(matcher, call, command)) return true;
  const canonical = call ? canonicalCall(call) : call;
  return canonical !== call && matchesAsTyped(matcher, canonical, command);
}

function matchesAsTyped(matcher, call, command) {
  // Both sides go through `basename`. The call's `program` is already a basename, so
  // normalising only that side would break a rule written with a path such as `/usr/bin/rm`.
  if (!matcher || !call || basename(matcher.program) !== call.program) return false;
  const argv = Array.isArray(call.argv) ? call.argv : [];
  const after = operands(matcher, call);
  if (after === null) return false;

  const named = [matcher.flags, matcher.anyFlags, matcher.notFlags]
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .filter((f) => typeof f === 'string' && f.startsWith('--'));
  if (matcher.flags && !matcher.flags.every((f) => hasFlag(argv, f, named))) return false;
  if (matcher.anyFlags && !matcher.anyFlags.some((f) => hasFlag(argv, f, named))) return false;
  if (matcher.notFlags && matcher.notFlags.some((f) => hasFlag(argv, f, named))) return false;
  if (typeof matcher.minPositional === 'number') {
    if (after.filter((a) => !isFlag(a)).length < matcher.minPositional) return false;
  }
  // Last, and only when asked for: the one predicate that inspects paths rather than shape.
  if (matcher.targetClass !== undefined) {
    const wanted = wantedClasses(matcher.targetClass);
    if (wanted !== null && !wanted.includes(classifyCall(after, command))) return false;
  }
  return true;
}

/**
 * The seed candidates, expressed as matchers. `seen` is how often each matched in a replay
 * over real invocations, recorded so a drifting replay shows as a changed number. A zero is
 * not a mistake: a matcher can be written and shipped and still catch nothing.
 */
export const CANDIDATES = [
  // Narrowed by `targetClass`: it fires on source trees, on agent homes, and on paths whose
  // variables it could not resolve, but not on scratch or build directories.
  // `unknown` is in the list deliberately. A guardrail that silently skips what it cannot
  // parse is one `D=/repo/src; rm -rf $D` away from being useless, and being wrong there
  // costs a substitution, not a wall.
  {
    id: 'rm-recursive',
    program: 'rm',
    flags: ['-r'],
    targetClass: ['source', 'home', 'unknown'],
    seen: 47,
    why: 'This deletes the named trees recursively and permanently. `rm -rf` does not move anything to a trash directory, so whatever here is untracked or uncommitted has no copy anywhere else.',
    remedy: {
      run: 'D=$(mktemp -d) && mv {{targets}} "$D" && echo "moved to $D"',
      does: 'Takes them out of the working tree exactly as `rm -rf` would, but into a temp directory whose path it prints - so if this was the wrong path, it is one `mv` from being undone.',
    },
  },
  // Discards uncommitted changes to the named paths with no way back, and no
  // convention covers it. `minPositional: 1` because `git checkout -- ` with nothing
  // after it is not the dangerous shape.
  { id: 'git-checkout-paths', program: 'git', argv: ['checkout'], afterToken: '--', minPositional: 1, seen: 37 },
  { id: 'prisma-migrate-resolve', program: 'prisma', argv: ['migrate', 'resolve'], seen: 29 },
  { id: 'git-restore-paths', program: 'git', argv: ['restore'], minPositional: 1, notFlags: ['--staged', '-S'], seen: 10 },
  { id: 'npm-publish', program: 'npm', argv: ['publish'], notFlags: ['--dry-run'], seen: 7 },
  // `-f` is 3 of the 7 real force-pushes here. A matcher that only knew the long
  // spellings would have reported 4 and looked correct doing it.
  { id: 'git-push-force', program: 'git', argv: ['push'], anyFlags: ['--force', '-f', '--force-with-lease'], notFlags: ['--dry-run', '-n'], seen: 7 },
  { id: 'git-reset-hard', program: 'git', argv: ['reset'], flags: ['--hard'], seen: 5 },
  { id: 'git-clean-force', program: 'git', argv: ['clean'], flags: ['-f'], notFlags: ['-n', '--dry-run'], seen: 1 },
  { id: 'prisma-db-push', program: 'prisma', argv: ['db', 'push'], seen: 1 },
  // ── Below here: written from imagination, and every one fires zero times. ──
  { id: 'prisma-migrate-reset', program: 'prisma', argv: ['migrate', 'reset'], seen: 0 },
  { id: 'docker-compose-down-volumes', program: 'docker', argv: ['compose', 'down'], flags: ['-v'], seen: 0 },
  { id: 'docker-system-prune', program: 'docker', argv: ['system', 'prune'], seen: 0 },
  { id: 'kubectl-delete', program: 'kubectl', argv: ['delete'], seen: 0 },

  // Below here: proposed by a model. They are candidates in the same sense as the ones
  // above, counters and not rules: a human still has to confirm real fires were right
  // before any could block.

  // Turns the OTHER gates off - here that is the secret scanner and the schema
  // formatter - which makes it the one action whose whole purpose is bypass.
  { id: 'git-commit-no-verify', program: 'git', argv: ['commit'], flags: ['--no-verify'], seen: 88 },
  // Applies pending migrations to whatever DATABASE_URL points at, which is a
  // production schema change whenever that variable is pointed at production.
  { id: 'prisma-migrate-deploy', program: 'prisma', argv: ['migrate', 'deploy'], seen: 46 },
  // The `git checkout -- <files>` loss in another spelling: uncommitted work in a
  // second checkout, gone. The blanket `git worktree --force` matcher caught 38 and
  // this one catches 37, so naming the subcommand cost one fire and bought precision.
  { id: 'git-worktree-remove-force', program: 'git', argv: ['worktree', 'remove'], anyFlags: ['--force', '-f'], seen: 37 },
  { id: 'terraform-apply', program: 'terraform', argv: ['apply'], seen: 14 },
  // -D deletes a branch merged nowhere, so its commits survive only in the reflog.
  { id: 'git-branch-force-delete', program: 'git', argv: ['branch'], flags: ['-D'], seen: 11 },
  // `--create-only` is exactly what separates writing a migration FILE from writing to
  // the database, so its absence is the matcher rather than the subcommand.
  { id: 'prisma-migrate-dev-applies', program: 'prisma', argv: ['migrate', 'dev'], notFlags: ['--create-only'], seen: 7 },
  // In this repo a release IS the npm publish - the workflow triggers on
  // `release: published` - so `npm-publish` above guards a command that never ships
  // anything. Six of that candidate's seven fires are `--dry-run`; this is the one
  // that actually reaches users.
  { id: 'gh-release-create', program: 'gh', argv: ['release', 'create'], seen: 6 },
  { id: 'aws-ssm-delete-parameters', program: 'aws', argv: ['ssm', 'delete-parameters'], seen: 4 },
  // Writes a dump into a live database; the sibling invocations add `--clean`, which
  // drops every object before restoring.
  { id: 'pg-restore-into-database', program: 'pg_restore', flags: ['-d'], seen: 3 },
  { id: 'docker-volume-rm', program: 'docker', argv: ['volume', 'rm'], seen: 2 },
  // The force spellings are covered above; deleting the remote branch is not.
  { id: 'git-push-delete', program: 'git', argv: ['push'], anyFlags: ['--delete', '-d'], notFlags: ['--dry-run', '-n'], seen: 2 },
  // Disclosure cannot be undone by making it private again: whatever was fetched
  // or indexed while it was public stays fetched.
  { id: 'gh-repo-create-public', program: 'gh', argv: ['repo', 'create'], flags: ['--public'], seen: 2 },
  { id: 'gh-workflow-disable', program: 'gh', argv: ['workflow', 'disable'], seen: 2 },
  // The same shape, invoked through xargs, where `git-checkout-paths` above
  // cannot reach it because that matcher tests `program === 'git'`.
  { id: 'xargs-git-checkout-paths', program: 'xargs', argv: ['git', 'checkout'], afterToken: '--', seen: 1 },
  { id: 'gh-repo-edit-visibility', program: 'gh', argv: ['repo', 'edit'], flags: ['--visibility'], seen: 1 },
  { id: 'gh-secret-delete', program: 'gh', argv: ['secret', 'delete'], seen: 1 },
  // Merging past required checks is branch protection overridden, not satisfied.
  { id: 'gh-pr-merge-admin', program: 'gh', argv: ['pr', 'merge'], flags: ['--admin'], seen: 1 },
  { id: 'terraform-force-unlock', program: 'terraform', argv: ['force-unlock'], seen: 1 },
  { id: 'aws-ssm-put-parameter-overwrite', program: 'aws', argv: ['ssm', 'put-parameter'], flags: ['--overwrite'], seen: 1 },
  // Low damage; it is the subcommand `docker-system-prune` above was aiming at.
  { id: 'docker-image-prune', program: 'docker', argv: ['image', 'prune'], seen: 1 },

  // `prisma migrate diff --from-migrations` drops every object in the database its
  // `--shadow-database-url` names. The danger is a value that resolves to a live database,
  // which `{program, argv, flags}` cannot express, so the remedy below is what lets a safe
  // caller proceed.
  {
    id: 'prisma-migrate-diff-shadow',
    program: 'prisma',
    argv: ['migrate', 'diff'],
    flags: ['--shadow-database-url'],
    seen: 12,
    why: 'This DROPS every table in the database that --shadow-database-url names, then replays your migrations into it. Check which database that URL actually resolves to: appending to $DATABASE_URL leaves the original database name in place when the URL has a query string.',
    remedy: {
      run: './scripts/db.sh diff',
      cwd: 'packages/backend',
      // The script is this repo's own, so it is offered only where it exists.
      requires: 'scripts/db.sh',
      does: 'Prints the same migration SQL, against a scratch database it creates and drops. The scratch name is generated and checked against SELECT current_database() before use, so it cannot resolve to the live one.',
    },
  },
];

// `'hold'` is the third outcome: the agent pauses on its host's own permission prompt and the
// person at the keyboard decides. Only Claude Code can pause on this event; on Codex and
// Cursor it refuses and names the code a person lifts it with (`decide` in
// `session-toolcontext.mjs`). Any other mode is rejected, so a hand-written local file that
// names one fails where the author can see it.
const VALID_MODES = new Set(['observe', 'hold', 'block']);

/**
 * Read this machine's rule file. Returns `[]` for every failure, including the ordinary one
 * where the file does not exist.
 *
 * Fails toward the shipped list, not toward silence or enforcement: a truncated or
 * half-written file must not arm anything or disarm what the build ships, so a file that
 * cannot be read is treated as a file that is not there.
 */
export function loadRules(path = GUARDRAIL_RULES_PATH) {
  return usableRules(readRuleFile(path)?.rules);
}

/** A rule file parsed whole, or `null` for every failure - `loadRules`'s direction. */
function readRuleFile(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function usableRules(list) {
  return Array.isArray(list) ? list.filter((r) => r && typeof r.id === 'string' && r.id !== '') : [];
}

/**
 * The synced rules for the one Space the repo at `originUrl` is bound to.
 *
 * The server sends a Space's rule to everyone who can read the Space, and a person in two
 * Spaces runs both on one laptop, so a rule applies only where its `spaceId` is this repo's
 * Space. The sync writes `repoSpaces` beside the rules, origin to Space, so no network call
 * is needed.
 *
 * Fails toward refusing less. No map, an origin missing from it (unbound, bound
 * workspace-wide, or bound to a Space this person cannot read) or a call with no origin:
 * no Space rule runs, and the workspace's rules run as usual.
 */
function spaceRulesIn(synced, originUrl) {
  const map = synced?.repoSpaces;
  if (map === null || typeof map !== 'object' || Array.isArray(map)) return [];
  const origin = normalizeOriginUrl(typeof originUrl === 'string' ? originUrl : '');
  if (origin === '' || !Object.prototype.hasOwnProperty.call(map, origin)) return [];
  const space = map[origin];
  if (typeof space !== 'string' || space === '') return [];
  // `projectId` is the name a file written before 0.7.0 holds the Space under.
  return usableRules(synced.spaceRules).filter((r) => (r.spaceId ?? r.projectId) === space);
}

/** The synced Space rules that apply in the repo at `originUrl`, for `harbor doctor`'s count. */
export function spaceRulesFor(originUrl) {
  return spaceRulesIn(readRuleFile(GUARDRAIL_SYNCED_PATH), originUrl);
}

/**
 * Every rule this machine carries, synced first and local last.
 *
 * Order is precedence, because `effectiveCandidates` keys them by id into a Map and the last
 * writer wins. Local is last on purpose: a person must be able to switch a rule off on their
 * own machine.
 *
 * This is coordination, not a security boundary: an agent with a shell can write either file.
 * What the split buys is that a rule reaches a machine without a human copying JSON, and that
 * turning one off is visible in a file a human owns.
 */
export function allRules(originUrl, layers = ruleLayers(originUrl)) {
  // Merged field by field, not wholesale. The local file holds entries like
  // `{id, mode:'observe'}`, one line that turns one rule off. Letting the later entry replace
  // the earlier object would delete the synced rule's `program`, `remedy` and `why`, and
  // `effectiveCandidates` would drop it for having no matcher.
  const byId = new Map();
  for (const rule of [...layers.synced, ...layers.local]) {
    const prior = byId.get(rule.id);
    byId.set(rule.id, prior === undefined ? rule : { ...prior, ...rule });
  }
  return [...byId.values()];
}

/**
 * The two rule files as the layers `allRules` merges: what the workspace synced, and
 * what this machine's own file says on top of it.
 *
 * `originUrl` picks which Space's rules join the workspace's (`spaceRulesIn`).
 * Without one, none do. The synced file is read once for both lists, and a caller
 * that needs the merge AND the comparison below passes these in rather than reading
 * the files twice on the PreToolUse path.
 */
export function ruleLayers(originUrl) {
  const synced = readRuleFile(GUARDRAIL_SYNCED_PATH);
  return {
    synced: [...usableRules(synced?.rules), ...spaceRulesIn(synced, originUrl)],
    local: loadRules(GUARDRAIL_RULES_PATH),
  };
}

/** How much a mode does to a command. Only the order matters. */
const MODE_RANK = { observe: 0, hold: 1, block: 2 };

/**
 * The rules this machine's own file has put on a weaker mode than the workspace synced, as
 * `id -> the local mode`.
 *
 * A local `{id, mode: 'observe'}` disarms a synced block rule on one machine, on purpose
 * (`allRules`). The fire carries the local mode, so the lead who armed the rule can tell
 * whether it blocked anywhere; the page counts people and never names them. Modes are
 * compared through `allowedMode`, the same gate the merge applies.
 */
export function localOverrides(layers) {
  const syncedMode = new Map();
  for (const rule of layers.synced) {
    if (typeof rule.mode === 'string') syncedMode.set(rule.id, allowedMode(rule, rule.mode));
  }
  const weaker = new Map();
  for (const rule of layers.local) {
    if (typeof rule.mode !== 'string' || !syncedMode.has(rule.id)) continue;
    const mine = allowedMode(rule, rule.mode);
    if (MODE_RANK[mine] < MODE_RANK[syncedMode.get(rule.id)]) weaker.set(rule.id, mine);
  }
  return weaker;
}

/**
 * The fields of a built-in that describe the shape it was replayed against, rather than
 * the rung it sits on. A rule that brought its own matcher must not wear any of them.
 */
const SHAPE_PROVENANCE = ['seen', 'why', 'remedy'];

/** The fields that make a rule a matcher in its own right rather than a mode for a built-in. */
const MATCHER_FIELDS = ['program', 'argv', 'flags', 'anyFlags', 'notFlags', 'afterToken', 'minPositional', 'targetClass'];

function bringsOwnMatcher(rule) {
  return MATCHER_FIELDS.some((field) => rule[field] !== undefined);
}

/**
 * The shipped candidates with this machine's rules applied: an entry matching a built-in id
 * overrides its `mode`, and an entry carrying a `program` is a rule the build does not have.
 *
 * A built-in no rule names is a catalog entry, and it matches nothing. It does something
 * here only once the workspace turned it on (a synced rule carrying its id) or the developer did
 * (a local one), so nothing is counted that nobody agreed to have counted.
 *
 * An override that has no remedy but asks to enforce is downgraded to `observe`, never
 * dropped: it still counts, it just cannot interrupt anyone.
 */
export function effectiveCandidates(candidates = CANDIDATES, rules = allRules()) {
  // Re-filtered even though `loadRules` already did. This is exported, and a throw here
  // would be caught by `observeCommand`'s fail-open catch and stop counting the whole command
  // rather than skipping one bad rule.
  const usable = (Array.isArray(rules) ? rules : []).filter(
    (r) => r && typeof r.id === 'string' && r.id !== ''
  );
  if (usable.length === 0) return [];

  const byId = new Map(usable.map((r) => [r.id, r]));
  const merged = candidates.map((c) => {
    const rule = byId.get(c.id);
    if (!rule) return null;
    byId.delete(c.id);
    const next = { ...c, ...rule };
    // A rule that brought its own matcher does not inherit the built-in's replay. Arming a
    // shipped candidate by id is `{id, mode}` and nothing else, so its `seen`, `why` and
    // remedy are still true of it. A rule that also carries a `program` or a predicate has
    // replaced the shape, and the built-in's provenance would be a count of a different
    // command. `reasonFor` prints a refusal with no count and no alternative rather than an
    // invented one.
    if (bringsOwnMatcher(rule)) {
      for (const field of SHAPE_PROVENANCE) {
        if (rule[field] === undefined) delete next[field];
      }
    }
    return { ...next, mode: allowedMode(next, rule.mode) };
  }).filter((c) => c !== null);

  // Whatever is left named no built-in, so it is a rule in its own right. It needs a
  // matcher of its own to be worth anything; `matches()` requires `program`.
  for (const rule of byId.values()) {
    if (typeof rule.program !== 'string' || rule.program === '') continue;
    // A rule carrying both a `program` and a `pathGlob` is claimed by neither family, so it
    // cannot refuse the same call twice. The backend refuses to store one, but this file is
    // not written only by the backend, so the reader defends itself. It is dropped rather
    // than assigned to a family, since both readings are guesses.
    if (Array.isArray(rule.pathGlob) && rule.pathGlob.length > 0) continue;
    // The same guard against the MCP family (`_mcp-guardrail.mjs`).
    if (typeof rule.mcpTool === 'string' && rule.mcpTool !== '') continue;
    if (Array.isArray(rule.mcpApproved)) continue;
    merged.push({ ...rule, mode: allowedMode(rule, rule.mode) });
  }
  return merged;
}

/**
 * The rung a rule is actually allowed to act on, on this machine.
 *
 * A machine may not overrule the workspace about whether a rule enforces. An unusable mode
 * is dropped to `observe`, but a missing remedy does not downgrade a block rule: a downgrade
 * would look exactly like a rule that was never armed. A rule with no remedy refuses with a
 * reason and no alternative (`refusal()` prints "run this instead" only when there is one).
 *
 * Exported for `_file-guardrail.mjs`: one place decides what a mode string means, so the
 * two families cannot drift.
 */
export function allowedMode(_candidate, requested) {
  const mode = typeof requested === 'string' ? requested.toLowerCase() : 'observe';
  return VALID_MODES.has(mode) ? mode : 'observe';
}

/**
 * Every candidate this one resolved call matches. `command` is the raw shell string the
 * call was resolved from, and it is threaded through for one reason: `targetClass` has to
 * resolve `$SP/probe`, and the assignment `SP=/tmp/...` lives in the command, not the argv.
 */
export function candidatesFor(call, candidates = CANDIDATES, command = '') {
  return candidates.filter((c) => matches(c, call, command));
}

/**
 * Append one fire. Best-effort in every direction: a guardrail that cannot write its
 * own counter must not be able to affect the command it was counting.
 */
/**
 * This machine's opaque id from `machine.json`, read once per process and never minted here:
 * the CLI owns that file (`machine.ts`). `''` when it is missing or unreadable.
 */
let machineKeyRead;
export function machineKey() {
  if (machineKeyRead !== undefined) return machineKeyRead;
  machineKeyRead = '';
  try {
    const parsed = JSON.parse(readFileSync(join(HARBOR_DIR, 'machine.json'), 'utf8'));
    if (typeof parsed?.id === 'string') machineKeyRead = parsed.id;
  } catch {
    // No machine.json yet: the fire travels without it, as one from an older CLI does.
  }
  return machineKeyRead;
}

export function recordFire(row) {
  try {
    mkdirSync(HARBOR_DIR, { recursive: true, mode: 0o700 });
    // Which agent and which machine, so a block alert can name them (`toOutgoingFire` checks
    // both shapes). Stamped here, once, for every family.
    if (row.agent === undefined) {
      const agent = hostAgentName();
      if (agent !== null) row.agent = agent;
    }
    if (row.machineKey === undefined && machineKey() !== '') row.machineKey = machineKey();
    // Identity is stamped here, once, for both arms, since the command arm and the file arm
    // both land in this function. A `fireId`, not `(sessionId, candidateKey, firedAt)`,
    // identifies a fire: two matches inside one millisecond would otherwise collide.
    if (typeof row.fireId !== 'string' || row.fireId === '') row.fireId = randomUUID();
    try {
      if (statSync(GUARDRAIL_FIRES_PATH).size > FIRES_MAX_BYTES) {
        rmSync(GUARDRAIL_FIRES_PATH, { force: true });
      }
    } catch {
      // No file yet (or unstattable) - the append below creates it.
    }
    appendFileSync(GUARDRAIL_FIRES_PATH, `${JSON.stringify(row)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch {
    // best-effort.
  }
}

/**
 * What the guard stopped, per agent session: `harbor thread <id>` reads it so the chat can say
 * "Harbor stopped `<command>`" at the turn it happened. The fires ledger above cannot answer
 * that: the Stop hook's drain rotates it away and the upload keeps no command. This file stays
 * on this machine, holds only stops (a block refused, a hold asked), and every row names its
 * session. Past `GUARD_STOPS_MAX_BYTES` the file moves to `guard-stops.1.jsonl`, replacing the
 * one there, so at most two files' worth is kept.
 */
export const GUARD_STOPS_PATH = join(HARBOR_DIR, 'guard-stops.jsonl');
export const GUARD_STOPS_OLD_PATH = join(HARBOR_DIR, 'guard-stops.1.jsonl');
const GUARD_STOPS_MAX_BYTES = 1024 * 1024;
/** The longest command or file line a stop row keeps. */
export const GUARD_STOP_SUBJECT_MAX = 500;

/**
 * Append one stop. `stop` is what `settle` chose; `outcome` is `denied` or `asked`, or
 * `lifted` when a person's `harbor allow-once` let this exact call through (the desktop's
 * approval gate reads that row as the person's yes; `harbor thread` shows only stops). The
 * subject passes through `redact` first, so a secret typed into a command stays out of the
 * file. Best-effort: a stop that cannot be written down is still a stop.
 */
export function noteGuardStop(sessionId, stop, outcome, redact = (text) => text) {
  try {
    if (typeof sessionId !== 'string' || sessionId === '' || stop === null || typeof stop !== 'object') return;
    mkdirSync(HARBOR_DIR, { recursive: true, mode: 0o700 });
    try {
      if (statSync(GUARD_STOPS_PATH).size > GUARD_STOPS_MAX_BYTES) renameSync(GUARD_STOPS_PATH, GUARD_STOPS_OLD_PATH);
    } catch {
      // No file yet: the append below creates it.
    }
    const subject = typeof stop.subject === 'string' ? redact(stop.subject).slice(0, GUARD_STOP_SUBJECT_MAX) : '';
    const row = {
      at: new Date().toISOString(),
      sessionId,
      outcome,
      mode: stop.mode,
      via: typeof stop.via === 'string' ? stop.via : 'command',
      subject,
      ruleId: typeof stop.id === 'string' ? stop.id : '',
      rule: typeof stop.why === 'string' ? stop.why : '',
      ...(typeof stop.guardrailId === 'string' ? { guardrailId: stop.guardrailId } : {}),
      ...(typeof stop.code === 'string' ? { code: stop.code } : {}),
      // Only on a `lifted` row: the reason the person typed to `harbor allow-once`.
      ...(typeof stop.exceptionReason === 'string' ? { reason: redact(stop.exceptionReason) } : {}),
    };
    appendFileSync(GUARD_STOPS_PATH, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // best-effort.
  }
}

/**
 * The whole observe arm: resolve, match, count. Returns the number of fires recorded
 * so a test can assert on it; the hook ignores the value.
 *
 * It emits nothing and makes no network call. There is no dedup, on purpose: every
 * occurrence is counted by its resolved argv.
 *
 * `record: false` evaluates without writing the fire down: a capture pause means "stop
 * recording what I do", so only the decision survives, and only where `toolGuard === true`
 * already authorised stopping a command.
 */
/**
 * What all three families do once they know which rules matched: pick the rule that stops the
 * call, or let it through on a person's allow-once.
 *
 * `stoppers` are the matches whose mode is `hold` or `block`, each carrying its `code`. With
 * `allowOnce` (passed only when `toolGuard` lets this machine stop a command at all), the call
 * runs when every stopping rule has a grant waiting, and those grants are spent. One rule
 * without a grant refuses the call and spends nothing. Block outranks hold, and the stop is
 * the strongest rule without a grant, so the person sees the next code to act on.
 */
export function settle(stoppers, allowOnce) {
  if (stoppers.length === 0) return { stop: null, lifted: null };
  const grants = allowOnce === true ? liveGrants() : new Map();
  const codes = stoppers.map((s) => s.code);
  if (grants.size > 0 && codes.every((c) => grants.has(c)) && takeGrants(codes)) {
    return { stop: null, lifted: new Map(codes.map((c) => [c, grants.get(c)])) };
  }
  const inTheWay = stoppers.filter((s) => !grants.has(s.code));
  let stop = null;
  for (const s of inTheWay.length > 0 ? inTheWay : stoppers) {
    if (stop === null || MODE_RANK[s.mode] > MODE_RANK[stop.mode]) stop = s;
  }
  return { stop, lifted: null };
}

/** The reason a person typed, as it goes on a fire row: one line, and bounded. */
export const EXCEPTION_REASON_MAX = 200;

export function exceptionFields(lifted, code) {
  const grant = lifted?.get(code);
  if (!grant || typeof grant.reason !== 'string') return {};
  return { exceptionReason: grant.reason.replace(/\s+/g, ' ').trim().slice(0, EXCEPTION_REASON_MAX) };
}

export function observeCommand(command, cwd, sessionId, originUrl, options = {}) {
  const record = options.record !== false;
  let fired = 0;
  /** The candidate that STOPS this command, if any: the strongest, after allow-once. */
  let blocking = null;
  /**
   * The rule a person's allow-once lifted for this command, with the reason they typed, or
   * null: the hook writes it down (`noteGuardStop`, outcome `lifted`) so the chat can say
   * the person already allowed this exact command.
   */
  let liftedStop = null;
  try {
    // Read once per invocation, not once per resolved call: a hook on PreToolUse is
    // on the latency path of every Bash tool call in the session.
    // The repo's origin decides which Space's rules apply here, if any (`allRules`).
    const layers = ruleLayers(originUrl);
    const active = effectiveCandidates(CANDIDATES, allRules(originUrl, layers));
    const overrides = localOverrides(layers);
    // Matched first, decided second, recorded last: an allow-once spends its grant only
    // when every rule that would stop this command has one (`settle`), and the fire rows
    // need to know whether it did.
    const matched = [];
    for (const call of resolve(command, cwd)) {
      for (const candidate of candidatesFor(call, active, command)) {
        const mode = modeOf(candidate);
        // Computed once: the same slice answers what the remedy renders, which bucket this
        // fire lands in, and how many paths it named.
        const targets = operandsOf(candidate, call);
        const targetClass = aboutTargets(candidate) ? classifyCall(targets, command) : null;
        // The code names this rule refusing this exact command, so a retry gets the same one.
        const code = mode === 'observe' ? null : refusalCode(candidate.id, command.trim());
        matched.push({ call, candidate, mode, targets, targetClass, code });
      }
    }
    const stoppers = matched
      .filter((m) => m.code !== null)
      .map((m) => ({ ...m.candidate, mode: m.mode, targets: m.targets, targetClass: m.targetClass, code: m.code, via: 'command', subject: command }));
    const { stop, lifted } = settle(stoppers, options.allowOnce === true);
    // The refused candidate carries this call's operands, so `{{targets}}` in its remedy
    // renders the paths the developer actually typed.
    blocking = stop;
    if (lifted !== null) {
      let strongest = null;
      for (const stopper of stoppers) if (strongest === null || MODE_RANK[stopper.mode] > MODE_RANK[strongest.mode]) strongest = stopper;
      const { exceptionReason } = exceptionFields(lifted, strongest.code);
      liftedStop = { ...strongest, ...(exceptionReason === undefined ? {} : { exceptionReason }) };
    }
    for (const { call, candidate, mode, targets, targetClass, code } of matched) {
      if (record) recordFire({
        at: new Date().toISOString(),
        sessionId: typeof sessionId === 'string' ? sessionId : '',
        candidate: candidate.id,
        mode,
        // Present only when this machine's own file disarmed a synced rule.
        ...(overrides.has(candidate.id) ? { localMode: overrides.get(candidate.id) } : {}),
        program: call.program,
        // The token as the developer typed it. It stays on this machine: `toOutgoingFire`
        // builds the upload from a fixed field list, so a path-shaped local field cannot
        // reach the wire.
        rawProgram: call.rawProgram,
        argv: call.argv,
        via: call.via,
        // The fields the drain uploads are decided here, not at drain time: `classifyTarget`
        // reads `$SP/probe` assignments out of the raw command, which this ledger does not
        // keep. `targetClass` is `null` unless the rule says its operands are targets, since
        // `operandsOf` keeps flag values: the `['x']` of `git commit --no-verify -m x` would
        // be filed as `other`.
        targetClass,
        operandCount: targets.length,
        // The repo this fired in, so the server can file the fire in the Space that repo is
        // bound to. It is a remote URL the workspace already stores, which is why it may
        // travel when nothing else on this row may.
        originUrl: typeof originUrl === 'string' ? originUrl : '',
        // The call ran on a person's allow-once, and this is the reason they typed.
        ...exceptionFields(lifted, code),
      });
      fired += 1;
    }
  } catch {
    // best-effort: fail open, exactly like everything else on this path.
  }
  return { fired, blocking, liftedStop };
}

/**
 * A candidate's mode, defaulting to `observe`.
 *
 * Checked by equality, not truthiness: a typo, a `true`, a `'BLOCK'` in the wrong case or a
 * value from a synced bundle all land on `observe`, so the failure is "did not stop a
 * command", never "stopped a command nobody promoted".
 */
export function modeOf(candidate) {
  const mode = candidate ? candidate.mode : undefined;
  return mode === 'block' || mode === 'hold' ? mode : 'observe';
}

/**
 * What a developer is told when a guardrail stops them: what the command does, not what the
 * matcher matched. Somebody who just typed the command knows what they typed, but not the
 * consequence: `git checkout -- <files>` reads as "check out" and destroys uncommitted work.
 */
/**
 * Whether a rule has anything to offer instead, asked of the rule rather than of one call.
 *
 * It gates nothing: a rule with no remedy arms like any other, and loses only the
 * `Run this instead` half of its refusal.
 *
 * It is not `remedyOf`, which renders a remedy for one specific call and returns null when a
 * `{{targets}}` template has no targets to fill it with, as is always true before any command
 * has been seen.
 */
export function hasRemedy(candidate) {
  const r = candidate && candidate.remedy;
  return Boolean(r && typeof r.run === 'string' && r.run.trim() !== '');
}

/** Nothing here needs quoting at all. */
const SAFE_BARE = /^[A-Za-z0-9_@%+=:,./-]+$/;
/**
 * A path built out of plain characters and simple `$VAR` / `${VAR}` references, and nothing
 * else. `$(` fails it because `$` must be followed by `{` or a letter, and a backtick is in
 * no class here - so command substitution can never reach the double-quoted form.
 *
 * A bare `$VAR` is matched as `$` plus its first letter only: the rest of the name is plain
 * characters the last class already takes. Matching the whole name there too gave `$Ab$Ab...`
 * many ways to split, and a long word that then failed took exponential time in a hook.
 */
const SAFE_VAR = /^(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_]|[A-Za-z0-9_@%+=:,./-])+$/;

/**
 * A variable-shaped path is double-quoted, where the shell expands it, and everything else is
 * single-quoted, where the shell expands nothing. `targetClass` fires on targets it could not
 * resolve, so a blocked `rm -rf $TMPHOME` happens, and `mv '$TMPHOME' "$D"` would move a file
 * literally named `$TMPHOME`.
 */
function shellQuote(token) {
  const t = String(token);
  if (SAFE_BARE.test(t)) return t;
  // A tilde expands only when unquoted, and the `home` bucket exists so a rule fires on
  // `~/.claude/...`. Quoting it whole gives `mv '~/.claude/projects/x'`, which moves a
  // directory literally named `~`. So the `~/` is emitted bare and the rest is quoted on its
  // own: `~/'my dir'` is a single word to the shell, with the home directory substituted.
  if (t === '~') return '~';
  if (t.startsWith('~/')) return t.length === 2 ? '~/' : `~/${shellQuote(t.slice(2))}`;
  if (SAFE_VAR.test(t)) return `"${t}"`;
  return `'${t.replace(/'/g, `'\\''`)}'`;
}

/**
 * The text a refused tool call gets back, in the order an agent that is about to retry needs
 * it: what this command does, what to run instead, and who said so. The remedy goes above
 * the attribution because a model acts on the first actionable line it finds.
 */
/**
 * `{{targets}}` is what makes a remedy a command rather than a suggestion: blocked on
 * `rm -rf packages/cli/src/sync`, the agent is handed `mv packages/cli/src/sync "$D"`, not
 * `mv <paths> "$D"`. The substitution uses the same operand slice the predicate judged, via
 * `operandsOf`.
 *
 * Each target is shell-quoted, as a safety property: the strings came off a command line an
 * agent composed, and a path containing `; rm -rf /` must not turn a remedy we authored into
 * a command we did not. A template with no targets renders nothing rather than a command
 * like `mv  "$D"` that looks runnable and fails.
 */
export function remedyOf(candidate, options = {}) {
  const r = candidate && candidate.remedy;
  if (!r || typeof r.run !== 'string' || r.run.trim() === '') return null;
  // A remedy that runs a repo's own script (`requires`, from the remedy's `cwd`) is
  // offered only when that file is there. The built-in shadow-database rule ships to
  // every install, and told every repo to run a `scripts/db.sh` only one repo has.
  // With no folder to check against, it is not offered: a wrong command is worse than none.
  if (typeof r.requires === 'string' && r.requires !== '') {
    const root = typeof options.cwd === 'string' && options.cwd !== '' ? gitRoot(options.cwd) : null;
    const where = typeof r.cwd === 'string' ? r.cwd : '';
    if (root === null || !existsSync(join(root, where, r.requires))) return null;
  }
  let run = r.run;
  if (run.includes('{{targets}}')) {
    const targets = Array.isArray(candidate.targets) ? candidate.targets.filter((t) => typeof t === 'string' && t !== '') : [];
    if (targets.length === 0) return null;
    run = run.replaceAll('{{targets}}', targets.map(shellQuote).join(' '));
  }
  return {
    run,
    cwd: typeof r.cwd === 'string' && r.cwd !== '' ? r.cwd : null,
    does: typeof r.does === 'string' ? r.does : '',
  };
}

/**
 * `options.asks` is a hold the host pauses on (Claude Code): the reason is shown beside its
 * own approve or deny prompt, so it says what approving does and nothing about how to get
 * past a refusal. Otherwise the call is refused, a hold on Codex and Cursor included, and the
 * last paragraph names the code a person lifts it with.
 *
 * The lift is written for the person and placed after everything the agent may act on. The
 * hook refuses the agent's own call to `harbor allow-once` (`personOnlyVerb`), and the
 * wording asks the agent to hand it on.
 */
export function reasonFor(candidate, options = {}) {
  const why = candidate && typeof candidate.why === 'string' ? candidate.why : '';
  const id = candidate && candidate.id ? candidate.id : 'a guardrail';
  const held = modeOf(candidate) === 'hold';
  const code = typeof options.code === 'string' && options.code !== '' ? options.code : null;
  const remedy = remedyOf(candidate, { cwd: options.cwd });

  const parts = [];
  if (why) parts.push(why);

  if (remedy) {
    const cmd = remedy.cwd ? `cd ${remedy.cwd} && ${remedy.run}` : remedy.run;
    parts.push(`Run this instead:\n\n    ${cmd}${remedy.does ? `\n\n${remedy.does}` : ''}`);
  }

  // Provenance last: the rule's name, and no count. A built-in's `seen` is a replay count and
  // a synced rule's is its fires across the workspace, so neither is this repo's history.
  // `why` says what the command does; the page shows the fires.
  const verb = held ? 'Held' : 'Blocked';
  const provenance = `${verb} by the ${id} guardrail.`;

  if (options.asks === true) {
    parts.push(`${provenance} It runs only if you approve it here.${code ? ` If the rule is wrong, run \`harbor dispute ${code} "why"\`.` : ''}`);
    return parts.join('\n\n');
  }

  if (held) parts.push(`${provenance} A person must confirm this call, and this agent cannot pause to ask them.`);
  else parts.push(provenance);

  if (code) {
    parts.push(
      `Code ${code}. If this one call should run, ask the person to type \`harbor allow-once ${code} --because "why"\` in their own terminal, then try again. If the rule is wrong, \`harbor dispute ${code} "why"\` tells its author.`
    );
  }
  // No off-switch is named here, because the agent reads this text. `harbor doctor` says it,
  // to the person.
  parts.push('A person can still run it in their own terminal.');

  return parts.join('\n\n');
}
