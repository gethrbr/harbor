/**
 * The domain split, derived.
 *
 * Loop numbers are reported split by domain, because an aggregate can hide a
 * company brain that works for one function only. There is no domain column on
 * the atom to read, so the domain is derived here and reported anyway: an
 * approximate split that shows the gap beats an exact aggregate that hides it.
 *
 * The strongest input is a recorded classification (`AtomDomainClass`), made at
 * capture. It is independent of whether an atom can be checked against a
 * source, so the domain split and the coverage buckets can disagree. Deriving
 * "engineering" from "the body names a repo path" would make the engineering
 * bucket equal the checkable set by construction.
 *
 * The category is read only where it carries information. One of the six
 * engineering `ConventionCategory` values is a real choice. `OTHER` is what
 * every capture site writes when nobody chose, so it is an unset field, not a
 * statement that the atom is non-engineering, and it falls through to the next
 * signal.
 *
 * The domain is not derived from tags. The category rides in `KgAtom.tags` as a
 * normalized, porter-stemmed tag (`TESTING` becomes `test`), which is
 * indistinguishable from the same stem arriving off the atom's own title. A
 * join to the indexed `conventionId` / `factId` back-ref costs one query
 * off the request path and cannot collide.
 *
 * `unknown` is a first-class bucket and is never folded into engineering. An
 * atom whose domain cannot be derived has to be visible as underivable, or the
 * split silently flatters whichever bucket absorbs it.
 */

/**
 * Which function an atom serves. Three buckets, not a taxonomy: the inputs
 * below do not support finer, and inventing precision would produce a split
 * that reads as authoritative and is not.
 */
export type AtomDomain = 'engineering' | 'non-engineering' | 'unknown';

/**
 * The `ConventionCategory` values that describe engineering work.
 *
 * `WORKFLOW` is the judgement call in this set: in this enum it means the
 * development workflow (branching, review, release), sitting beside CODING and
 * TOOLING, not "how the company runs". `OTHER` is the residual and is not
 * listed.
 */
const ENGINEERING_CATEGORIES: ReadonlySet<string> = new Set([
  'CODING',
  'TESTING',
  'ARCHITECTURE',
  'TOOLING',
  'STYLE',
  'WORKFLOW',
]);

/** File extensions that only a source repository produces. */
const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'go',
  'rs',
  'rb',
  'java',
  'kt',
  'swift',
  'c',
  'h',
  'cc',
  'cpp',
  'hpp',
  'cs',
  'php',
  'scala',
  'sh',
  'bash',
  'zsh',
  'sql',
  'prisma',
  'graphql',
  'proto',
  'tf',
  'dockerfile',
]);

/**
 * Prose files that are addressed to a coding agent. A `.md` on its own says
 * nothing - `notes/plans.md` and `CLAUDE.md` share an extension -
 * so only the agent-context filenames count, and only by exact basename.
 */
const AGENT_CONTEXT_FILES: ReadonlySet<string> = new Set([
  'claude.md',
  'agents.md',
  'cursor.md',
  'copilot-instructions.md',
  'contributing.md',
]);

/** The facts a domain can be derived from. All of them come off `KgAtom` or one indexed join. */
interface AtomDomainInput {
  /** `KgAtom.type` - `convention | skill | fact | memory-chunk | run-outcome | …`. */
  readonly type: string;
  /**
   * `AtomDomainClass`, recorded at capture and joined via
   * `conventionId` / `factId`. The only input that is a stated
   * classification rather than an inference, so it outranks all of them.
   *
   * `null` means nobody classified this. It must never be read as
   * `NON_ENGINEERING`.
   */
  readonly domain?: string | null;
  /** `ConventionCategory`, joined via `conventionId` / `factId`. Absent for other types. */
  readonly category?: string | null;
  /** `KgAtom.filePath` - set on memory-chunk atoms. */
  readonly filePath?: string | null;
}

/**
 * The `ConventionCategory` value that is written when nobody chose one.
 *
 * Named rather than inlined so a condition on it reads as "this column was
 * never written", not as a chosen category.
 */
const CATEGORY_UNSET = 'OTHER';

/**
 * Is this the path of a file inside a source repository?
 *
 * Structural only - an extension or an exact agent-context basename. No
 * directory-name heuristics: `src/` is suggestive and `content/` is not, and a
 * rule built on that distinction is a vocabulary list wearing a path.
 */
export function isSourceRepoPath(filePath: string): boolean {
  const basename = filePath.split('/').pop()?.toLowerCase() ?? '';
  if (!basename) return false;
  if (AGENT_CONTEXT_FILES.has(basename)) return true;

  // `Dockerfile` and `Makefile` carry no extension; treat the whole basename as one.
  const dot = basename.lastIndexOf('.');
  const extension = dot === -1 ? basename : basename.slice(dot + 1);
  return SOURCE_EXTENSIONS.has(extension) || basename === 'makefile';
}

/**
 * Which function does this atom serve?
 *
 * Precedence is deliberate: a recorded classification outranks a joined
 * category, which outranks anything inferred from the atom's shape.
 */
export function deriveAtomDomain(input: AtomDomainInput): AtomDomain {
  // 1. Somebody said so. The only stated classification in the set, and
  //    the only input that can assert `non-engineering` positively rather than
  //    by absence. Everything below it is an inference and yields to it.
  if (input.domain === 'ENGINEERING') return 'engineering';
  if (input.domain === 'NON_ENGINEERING') return 'non-engineering';

  // 2. One of the six engineering `ConventionCategory` values was chosen. The
  //    enum's values are all engineering work.
  //
  //    `OTHER` is not handled here: every capture site writes it when nothing
  //    was chosen, so treating it as "not engineering" would report an unwritten
  //    column as a decision. It falls through to the inferences below and,
  //    failing those, to `unknown`.
  if (input.category && input.category !== CATEGORY_UNSET) {
    if (ENGINEERING_CATEGORIES.has(input.category)) return 'engineering';
    // A non-OTHER category outside the engineering set would be a value added
    // to the enum later. Unknown, not the opposite: fail closed.
    return 'unknown';
  }

  // 3. A run outcome is a coding agent's own run. There is no non-engineering
  //    writer of these atoms.
  if (input.type === 'run-outcome') return 'engineering';

  // 4. A memory chunk knows the file it came from. A source file is engineering;
  //    a Notion page synced into the same table is not thereby non-engineering,
  //    it is undetermined: the third bucket, not the second.
  //
  //    `filePath` is a stored column on the atom, not a path parsed out of its
  //    prose, so this input stays narrow and cannot track checkability.
  if (input.filePath && isSourceRepoPath(input.filePath)) return 'engineering';

  return 'unknown';
}
