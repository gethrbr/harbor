/**
 * The one definition of an atom's reach. The write half ({@link deriveScopeTags})
 * and the read half ({@link evaluateScopeTags}) live in the same file because
 * the invariant is about the pair, and adding a scope level means editing one file.
 *
 * - `scope:project:` tags are additive: an atom applies to a space iff any of
 *   its space tags names it.
 * - `scope:user:` is legacy and reads as workspace. Nothing writes it;
 *   see {@link evaluateScopeTags} for why the read arm remains.
 * - An unrecognized `scope:` prefix fails closed: it is a malformed narrowing
 *   signal, not a licence to inject workspace-wide.
 */

const SCOPE_PREFIX = 'scope:';
const WORKSPACE_SCOPE_TAG = 'scope:workspace';
const PROJECT_SCOPE_PREFIX = 'scope:project:';
const USER_SCOPE_PREFIX = 'scope:user:';

export const spaceScopeTag = (spaceId: string): string =>
  `${PROJECT_SCOPE_PREFIX}${spaceId}`;

interface ScopeTagInput {
  /** `ContextScopeLevel` as a string: `'WORKSPACE'` or `'PROJECT'`. */
  scopeLevel?: string | null;
  /**
   * The legacy single target. It mirrors `spaceIds[0]` for rows written with
   * a list, and is the only target for older rows, so it is unioned in rather
   * than replaced.
   */
  spaceId?: string | null;
  /** The multi-target list. Source of truth where both are present. */
  spaceIds?: readonly string[] | null;
  /**
   * Accepted and ignored: reach does not depend on it. Kept so the atom writers
   * can pass the same argument object.
   */
  kind?: string | null;
}

/**
 * The write half. Returns the atom's `scope:` tags - always at least one, and
 * more than one only for a multi-target PROJECT atom.
 *
 * No cap. A rule targeting forty Spaces emits forty tags. A silent cap here
 * would be exactly the reach loss this file exists to prevent: a rule that stopped reaching
 * half its repos and told nobody. `MAX_TAGS_PER_ATOM` bounds CONTENT tags, which
 * the callers slice before appending these.
 */
export function deriveScopeTags(input: ScopeTagInput): string[] {
  // Every kind falls through to the two arms below; there is no personal tier.
  if (input.scopeLevel === 'PROJECT') {
    const targets: string[] = [];
    for (const id of [...(input.spaceIds ?? []), input.spaceId]) {
      if (id && !targets.includes(id)) targets.push(id);
    }
    if (targets.length > 0) return targets.map(spaceScopeTag);
    // A PROJECT-scoped row naming no space is not narrower than the workspace,
    // it is unresolved: the single-target fallback, kept byte-identical.
  }

  return [WORKSPACE_SCOPE_TAG];
}

/**
 * The heal half. Returns the atom's tags with its `scope:` entries replaced by
 * `next` and every content tag preserved in place, so a heal cannot reorder or
 * drop the tags recall ranks on.
 *
 * It lives beside `deriveScopeTags` (what a row's reach is) and
 * `evaluateScopeTags` (whether a chain reaches it) so the three readings of one
 * rule cannot drift. Returns a new array and reports `changed` from a set
 * comparison, not identity: `persistAtomsToDb` gates on
 * `JSON.stringify(prev) === JSON.stringify(next)`, so a heal that mutated its
 * input would persist nothing and still report success.
 */
export function replaceScopeTags(
  tags: readonly string[],
  next: readonly string[]
): { changed: boolean; tags: string[] } {
  const current = tags.filter((t) => t.startsWith(SCOPE_PREFIX));
  const changed =
    current.length !== next.length ||
    [...current].sort().join('|') !== [...next].sort().join('|');
  if (!changed) return { changed: false, tags: [...tags] };

  // Content tags keep their order and position relative to each other; the new
  // scope tags land where the first old one was, or at the end if there were
  // none (an untagged atom is workspace-wide, so this is the legacy-atom path).
  const out: string[] = [];
  let inserted = false;
  for (const tag of tags) {
    if (!tag.startsWith(SCOPE_PREFIX)) {
      out.push(tag);
      continue;
    }
    if (!inserted) {
      out.push(...next);
      inserted = true;
    }
  }
  if (!inserted) out.push(...next);
  return { changed: true, tags: out };
}

interface ScopeChainForTags {
  spaceId?: string;
  /**
   * Several spaces at once, for the ONE caller that
   * legitimately spans them: an *Everything* Ask, which reaches every space its
   * asker belongs to.
   */
  spaceIds?: readonly string[];
}

interface ScopeDecision {
  allowed: boolean;
  /**
   * Set when the atom was dropped because it carries a `scope:` prefix we do not
   * understand. The caller logs it - scope tags are server-generated, so a hit
   * here means a bug or a forged atom.
   */
  unrecognizedTag: string | null;
}

const ALLOW: ScopeDecision = { allowed: true, unrecognizedTag: null };
const DENY: ScopeDecision = { allowed: false, unrecognizedTag: null };

const isRecognizedScopeTag = (tag: string): boolean =>
  tag === WORKSPACE_SCOPE_TAG ||
  hasNonEmptyId(tag, PROJECT_SCOPE_PREFIX) ||
  hasNonEmptyId(tag, USER_SCOPE_PREFIX);

const hasNonEmptyId = (tag: string, prefix: string): boolean =>
  tag.startsWith(prefix) && tag.length > prefix.length;

const idsFrom = (tags: readonly string[], prefix: string): string[] =>
  tags.map((t) => t.slice(prefix.length));

/**
 * What an atom's tags say its reach is, rather than whether one particular
 * chain reaches it. Same file and same precedence as {@link evaluateScopeTags}
 * on purpose: that answers "does this reach me", this answers "what would I
 * have to change for it to stop".
 *
 * It reads the tags, which recall honours, not `Convention.spaceIds`, which a
 * writer stores; the two can disagree, so a screen offering "stop serving X"
 * must classify from the half that serves, and its caller compares the two.
 */
export type AtomReach =
  /**
   * No `scope:` tags, an explicit `scope:workspace`, or a legacy `scope:user:`:
   * reaches every repo. See {@link evaluateScopeTags} for why the third case
   * lands here rather than in a `personal` arm of its own.
   */
  | { kind: 'workspace' }
  /** Additive among themselves: this is the set a target can be dropped from. */
  | { kind: 'spaces'; spaceIds: string[] }
  /** Fails closed in the filter, so it reaches nothing and no verb applies. */
  | { kind: 'unrecognized'; tag: string };

export function readAtomReach(tags: readonly string[]): AtomReach {
  const scopeTags = tags.filter((t) => t.startsWith(SCOPE_PREFIX));
  if (scopeTags.length === 0) return { kind: 'workspace' };

  const unrecognized = scopeTags.find((t) => !isRecognizedScopeTag(t));
  if (unrecognized) return { kind: 'unrecognized', tag: unrecognized };

  // Legacy personal tag: reaches everyone. Checked before the workspace tag
  // so a co-tagged atom reads the same here as it does in `evaluateScopeTags`.
  if (scopeTags.some((t) => t.startsWith(USER_SCOPE_PREFIX))) {
    return { kind: 'workspace' };
  }

  if (scopeTags.includes(WORKSPACE_SCOPE_TAG)) return { kind: 'workspace' };

  const spaceTags = scopeTags.filter((t) => t.startsWith(PROJECT_SCOPE_PREFIX));
  if (spaceTags.length > 0) {
    return {
      kind: 'spaces',
      spaceIds: idsFrom(spaceTags, PROJECT_SCOPE_PREFIX),
    };
  }

  // Unreachable while every recognized tag has an arm above. If a new level is
  // added without one, reaching nothing is safer than reaching everything.
  return { kind: 'unrecognized', tag: scopeTags[0] };
}

/**
 * The read half. Applies the precedence to all of an atom's `scope:` tags:
 *   0. no scope tags: allow (an untagged atom is workspace-wide)
 *   1. any unrecognized tag: drop, fail closed, and hand the tag back to log
 *   2. any `scope:user:`: allow (legacy)
 *   3. any `scope:workspace`: allow (the widest tag wins)
 *   4. any `scope:project:`: additive, allowed iff any target is in the chain
 *
 * Rung 2 stays because manifest atoms in the object store keep their written tags until
 * re-derived; dropping it would hide them.
 */
export function evaluateScopeTags(
  tags: readonly string[],
  chain: ScopeChainForTags
): ScopeDecision {
  const scopeTags = tags.filter((t) => t.startsWith(SCOPE_PREFIX));
  if (scopeTags.length === 0) return ALLOW;

  const unrecognized = scopeTags.find((t) => !isRecognizedScopeTag(t));
  if (unrecognized) return { allowed: false, unrecognizedTag: unrecognized };

  if (scopeTags.some((t) => t.startsWith(USER_SCOPE_PREFIX))) return ALLOW;

  if (scopeTags.includes(WORKSPACE_SCOPE_TAG)) return ALLOW;

  const spaceTags = scopeTags.filter((t) => t.startsWith(PROJECT_SCOPE_PREFIX));
  if (spaceTags.length > 0) {
    const targets = idsFrom(spaceTags, PROJECT_SCOPE_PREFIX);
    const reached =
      targets.some((pid) => pid === chain.spaceId) ||
      targets.some((pid) => chain.spaceIds?.includes(pid) ?? false);
    return reached ? ALLOW : DENY;
  }

  return DENY;
}
