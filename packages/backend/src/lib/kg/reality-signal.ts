import { STORED_SHARED_MEMORY_DIR } from './stored-values';
/**
 * The pure half of the reality trigger.
 *
 * A check fires when reality changes, not when a calendar does; a signal
 * must be decidable; there is no LLM per atom. `mirrorCoverage` consumes what
 * this produces.
 *
 * Everything here is a pure function over strings: no DB, no network, no clock.
 * The service layer resolves *which* atoms a signal touches; this file decides
 * *what reality said* about one of them, and it is the only place that decides.
 *
 * Why a body scan and not a column: `KgAtom.filePath` is the obvious join key
 * and it is a trap. Atoms that carry one hold our own storage path
 * (`<workspaceId>/memory/codebases/acme--harbor/decisions.md`), never a path in
 * the workspace's repo, so a push's file list can never match it. The references
 * that can match live in the atom's prose.
 *
 * Why the matcher is suffix-on-a-boundary and not equality: the references
 * people write are fragments (`utils/access-control.ts`,
 * `middleware/session.ts`), while a webhook's file list is repo-root-relative
 * (`packages/backend/src/middleware/session.ts`). Equality finds almost
 * nothing, but a loose suffix match produces mostly false dead-reference
 * findings. Three rules keep it honest:
 *
 *   1. the suffix must start at a segment boundary, never a bare substring;
 *   2. a reference must carry at least {@link MIN_REFERENCE_SEGMENTS} segments,
 *      so `README.md` and `index.ts` match nothing;
 *   3. a reference matching more than one changed path is `ambiguous`, never
 *      `contradicted`: the retirement detector auto-retires on this, and handing
 *      it a guess is how a rule about a file that still exists gets deleted.
 */

/** What a reality signal said about one atom. Never a retirement; the retirement detector owns that. */
export type RealityVerdict = 'corroborated' | 'contradicted' | 'ambiguous';

/**
 * Which class of signal fired.
 *
 * `capture_examination`: an agent recorded a learning and we already asked,
 * semantically, whether it contradicts what we hold. The examined set exists
 * for free on the capture path (`resolveContradictsLiveAtom`, called from the
 * agent-capture auto-insert sites in `staging.controller.ts` and
 * `staging.service.ts`).
 *
 * `connector_item`: a connector-distilled candidate checked against the corpus
 * on arrival. It costs one classify call per candidate, behind the same
 * Pro-and-above tier gate and per-call metering the two agent paths carry.
 *
 * One class for every connector, not one per source. The projection's key is
 * `(workspace, atom, signalKind)`, and its rule is that a connector item cannot
 * overwrite what the repo said, so a Notion item does replace a Slack item's
 * word about the same atom. The series is not lost: `atom_reality_flips` keeps
 * it, and `signalRef` names the source that spoke.
 */
export type RealitySignalKind =
  | 'repo_push'
  | 'capture_examination'
  | 'connector_item';

/**
 * The agent-capture channel's kind, as a value.
 *
 * The sensor sweep needs it as a value and not only as a type, because the
 * sensor's least-recently-checked read joins `atom_reality_checks` on this
 * string: a literal that drifted from the one `recordCaptureExaminations`
 * writes would join on nothing and rotate through the same slice forever. One
 * constant, both ends.
 */
export const CAPTURE_SIGNAL_KIND: RealitySignalKind = 'capture_examination';

/**
 * A reference must name at least this many path segments to be checkable.
 *
 * This constant is the false-positive fence, not a style choice. At 1, a rule
 * that mentions `README.md` matches a changed path in almost every push, and a
 * check that fires on everything means nothing. At 2, `routes/index.ts` is the
 * weakest thing that still qualifies, which is why rule 3 above marks it
 * ambiguous when a monorepo has several.
 */
export const MIN_REFERENCE_SEGMENTS = 2;

/**
 * Path-shaped tokens: one or more `dir/` segments then a `name.ext`, plus the
 * bare `name.ext` case so {@link MIN_REFERENCE_SEGMENTS} is a *rule applied to
 * candidates* rather than a property of the regex. A rule that cannot be turned
 * off cannot be falsified.
 */
const PATH_TOKEN = /(?:[\w.@~-]+\/)*[\w.@~-]+\.[A-Za-z0-9]{1,8}\b/g;

/**
 * References that are ours, not the workspace's. Excluding is the safe direction:
 * a missed check leaves an atom `unchecked`, which the coverage view renders as
 * its own bucket, while a false check feeds the retirement detector a deletion
 * candidate for a file that was never in their repo.
 */
const OUR_ARTEFACT_MARKERS: readonly string[] = [
  'memory/kg/',
  STORED_SHARED_MEMORY_DIR,
  'memory/codebases/',
  '/atoms/ka_',
  'ws_embed/',
  'node_modules/',
];

/**
 * First segments that are build output: legitimately absent from a checkout,
 * and never a subject whose death means anything.
 *
 * Rules about a bundle (such as "a publishable package is not gated until
 * installed from its own tarball (`dist/index.js`)") are about the build
 * output, so a bundle file disappearing is the opposite of evidence against
 * them. Without this list a `dist/` deletion would propose them for
 * retirement.
 */
const GENERATED_ROOTS: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  'out',
  'build',
  'coverage',
  'target',
  '.next',
  '.turbo',
  '.venv',
  'venv',
  'tmp',
  'temp',
  '__pycache__',
  'vendor',
]);

/**
 * References that cannot be a path in ANY repository.
 *
 * - `~/…` / `$HOME/…` - a user-machine file. Measured on our own corpus: **12
 *   references**, and every rule carrying one is *about* that file
 *   (`~/.claude/settings.json`, `~/.codex/config.toml`,
 *   `~/.harbor/agent-fleet.json`). It can never be in a repo, so its absence
 *   from one proves nothing.
 * - `...` - an ELLIPSIS the author wrote, not a directory
 *   (`frontend/.../agent-assistant-message.tsx`). `dead-references.ts` has
 *   fenced this since its first real-repo run.
 */
const NOT_A_REPO_PATH = /^~\/|^\$HOME\/|\.\.\./;

/** Strip the noise a prose reference picks up: quotes, backticks, `./`, trailing punctuation. */
function normalizeReference(raw: string): string {
  let out = raw
    .trim()
    .replace(/^[`'"([]+/, '')
    .replace(/[`'")\],.;:]+$/, '');
  while (out.startsWith('./')) out = out.slice(2);
  while (out.startsWith('/')) out = out.slice(1);
  return out;
}

function segmentCount(path: string): number {
  return path.split('/').filter((s) => s.length > 0).length;
}

function isOurArtefact(path: string): boolean {
  return OUR_ARTEFACT_MARKERS.some((marker) => path.includes(marker));
}

/**
 * Is this reference incapable of being a file in the workspace's repo?
 *
 * Excluding is the safe direction. A missed check leaves an atom `unchecked`; the
 * coverage view renders that as its own bucket. A false check feeds an
 * auto-retiring detector a deletion candidate for a file that was never in their repo.
 */
function isUncheckable(path: string): boolean {
  if (NOT_A_REPO_PATH.test(path)) return true;
  const [first] = path.split('/');
  return first !== undefined && GENERATED_ROOTS.has(first);
}

/**
 * The path references an atom's text makes, deduped and in first-appearance
 * order. URLs are dropped whole (a `docs.github.com/x.html` is not a file in
 * anyone's repo), as are our own storage keys and anything under the segment
 * floor.
 */
export function extractPathReferences(body: string): string[] {
  if (!body) return [];
  // Drop URLs before tokenizing: the token regex would otherwise happily read
  // `raw.githubusercontent.com/o/r/main/src/index.ts` as a repo path.
  const withoutUrls = body.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ');

  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of withoutUrls.match(PATH_TOKEN) ?? []) {
    const ref = normalizeReference(match);
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    if (segmentCount(ref) < MIN_REFERENCE_SEGMENTS) continue;
    if (isOurArtefact(ref)) continue;
    if (isUncheckable(ref)) continue;
    out.push(ref);
  }
  return out;
}

/**
 * Every changed path this reference names. Exact, or a suffix starting at a
 * segment boundary - so `session.ts` never matches
 * `packages/x/user-session.ts`, and `auth/user.ts` never matches
 * `src/oauth/user.ts`.
 *
 * Returns ALL matches rather than the first, because the count is the verdict:
 * more than one and the reference is not decidable (rule 3).
 */
export function matchChangedPaths(
  reference: string,
  changedPaths: readonly string[]
): string[] {
  const ref = normalizeReference(reference);
  if (!ref || segmentCount(ref) < MIN_REFERENCE_SEGMENTS) return [];
  const suffix = `/${ref}`;
  return changedPaths
    .map((p) => normalizeReference(p))
    .filter((p) => p === ref || p.endsWith(suffix));
}

/** The file lists a push carries. `removed` is the decidable one, and it has never had a reader. */
export interface ChangedPathSets {
  readonly removed: readonly string[];
  /** `added` + `modified` - both prove the subject still resolves at HEAD. */
  readonly present: readonly string[];
}

/** What a signal concluded about one atom, with the sentence a receipt will quote. */
interface AtomVerdict {
  readonly verdict: RealityVerdict;
  /** The evidence sentence: a fact, never a summary. The retirement receipt reads this. */
  readonly evidence: string;
  /** The reference that decided it, so a later reader can re-derive the claim. */
  readonly reference: string;
  /** The changed path(s) it matched. More than one is what makes it ambiguous. */
  readonly matchedPaths: readonly string[];
}

/**
 * Judge one atom's body against one push's file lists.
 *
 * `null` means the signal did not touch this atom, and it must stay
 * distinguishable from a verdict. `mirrorCoverage` falls when signals go quiet;
 * that only works if an untouched atom writes no row at all. Silence is not
 * corroboration.
 *
 * Precedence:
 *  - ambiguity anywhere near a removal blocks the contradiction: an undecidable
 *    deletion is not a deletion;
 *  - otherwise a removal wins over a corroboration in the same push. A rule that
 *    names four files, one of which just went, is worth a human's attention even
 *    though three survive. The retirement detector weighs it; this file only
 *    reports that reality moved.
 */
export function judgeAtomAgainstPush(
  body: string,
  changed: ChangedPathSets
): AtomVerdict | null {
  const references = extractPathReferences(body);
  if (references.length === 0) return null;

  let removalHit: { reference: string; paths: string[] } | null = null;
  let ambiguousHit: { reference: string; paths: string[] } | null = null;
  let presentHit: { reference: string; paths: string[] } | null = null;

  for (const reference of references) {
    const removedMatches = matchChangedPaths(reference, changed.removed);
    const presentMatches = matchChangedPaths(reference, changed.present);
    const all = [...new Set([...removedMatches, ...presentMatches])];
    if (all.length === 0) continue;

    // >1 path, or the same reference reading as both gone and present (a rename
    // is exactly this shape) - not decidable from a path list alone.
    if (all.length > 1) {
      ambiguousHit ??= { reference, paths: all };
      continue;
    }
    if (removedMatches.length === 1) {
      removalHit ??= { reference, paths: removedMatches };
      continue;
    }
    presentHit ??= { reference, paths: presentMatches };
  }

  if (removalHit && !ambiguousHit) {
    return {
      verdict: 'contradicted',
      reference: removalHit.reference,
      matchedPaths: removalHit.paths,
      evidence: `\`${removalHit.paths[0]}\` was deleted from the repository, and this rule names \`${removalHit.reference}\`.`,
    };
  }
  if (ambiguousHit) {
    return {
      verdict: 'ambiguous',
      reference: ambiguousHit.reference,
      matchedPaths: ambiguousHit.paths,
      evidence: `\`${ambiguousHit.reference}\` matches ${ambiguousHit.paths.length} changed paths (${ambiguousHit.paths.join(', ')}), so this signal cannot decide.`,
    };
  }
  if (presentHit) {
    return {
      verdict: 'corroborated',
      reference: presentHit.reference,
      matchedPaths: presentHit.paths,
      evidence: `\`${presentHit.paths[0]}\` was changed and still exists, and this rule names \`${presentHit.reference}\`.`,
    };
  }
  return null;
}

/**
 * Fold a push's per-commit file lists into the two sets the judge reads.
 *
 * LAST WORD WINS, and the commits are in order. A path touched by several
 * commits in one push - deleted then restored, or added then deleted - is
 * whatever the FINAL commit left behind. A fold that just unions the three
 * arrays reports a file sitting in the tree as deleted (or the reverse), and
 * the retirement detector auto-retires on the first of those.
 */
export function foldChangedPaths(
  commits: ReadonlyArray<{
    added?: string[] | undefined;
    modified?: string[] | undefined;
    removed?: string[] | undefined;
  }>
): ChangedPathSets {
  const present = new Set<string>();
  const removed = new Set<string>();
  for (const commit of commits) {
    for (const p of commit.removed ?? []) {
      present.delete(p);
      removed.add(p);
    }
    for (const p of [...(commit.added ?? []), ...(commit.modified ?? [])]) {
      removed.delete(p);
      present.add(p);
    }
  }
  return { removed: [...removed], present: [...present] };
}
