/**
 * Stored JSON written before a Space was renamed from project still names it
 * `projectId` / `projectIds`, and an atom's object key by its old name: atom
 * bodies in `kg_atoms`, the manifests in the object store, and the payloads of
 * outbox rows queued before the rename. Nothing rewrites that data, so every
 * reader of it goes through here, and the code past this point only knows the
 * new names.
 *
 * Top level only, on purpose: a nested `projectId` inside a connector's own
 * data names a third-party project (GitLab, Jira, Sentry), not a Space.
 */
const LEGACY_KEYS: ReadonlyArray<readonly [legacy: string, current: string]> = [
  ['projectId', 'spaceId'],
  ['projectIds', 'spaceIds'],
  ['s3Key', 'storeKey'],
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Returns `value` with each legacy key moved to its current name. The current
 * name wins when both are present. Anything that is not a plain object comes
 * back as it was.
 */
export function withSpaceNames<T>(value: T): T {
  if (!isPlainObject(value)) return value;
  if (!LEGACY_KEYS.some(([legacy]) => legacy in value)) return value;
  const next: Record<string, unknown> = { ...value };
  for (const [legacy, current] of LEGACY_KEYS) {
    if (!(legacy in next)) continue;
    if (!(current in next)) next[current] = next[legacy];
    delete next[legacy];
  }
  return next as T;
}

/**
 * A manifest read from the object store: its own top-level names and each of
 * its atoms'.
 */
export function manifestWithSpaceNames<T>(manifest: T): T {
  const renamed = withSpaceNames(manifest);
  if (!isPlainObject(renamed) || !Array.isArray(renamed.atoms)) return renamed;
  return {
    ...renamed,
    atoms: renamed.atoms.map((atom: unknown) => withSpaceNames(atom)),
  } as T;
}
