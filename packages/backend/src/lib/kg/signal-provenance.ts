/**
 * Who is writing this reality signal?
 *
 * Internal test gates write rows into `atom_reality_flips`, and nothing on a
 * row distinguishes them from the world speaking. Readers such as
 * `persistChecks` fall back to the flip log for the prior state, so a gate's
 * verdict could stand as the prior state of a live atom.
 *
 * The discriminator is a declaration, not a pattern. Testing whether a
 * `signalRef` looks like a fixture fails, because a gate can compose its ref
 * from `Date.now()` and then no list recognises it. So provenance is written
 * at the write and never inferred at the read.
 *
 * The seam is one environment variable, `HARBOR_SIGNAL_PROVENANCE`. Every gate
 * opens with `requireExclusiveDatabase`, which sets it, and this module is the
 * only place the product reads it. The product never sets it, so its own
 * writes stay NULL, which every reader treats as "the world said this". A
 * process that does not declare itself is indistinguishable from the product,
 * by construction; the alternative is inferring provenance from row shape.
 */

/** The variable a non-product process sets to name itself. */
export const SIGNAL_PROVENANCE_ENV = 'HARBOR_SIGNAL_PROVENANCE';

/**
 * The current process's declared provenance, or `null` when it is the product.
 *
 * Read per call rather than captured at module load: a gate sets the variable
 * inside `main()`, after imports have been evaluated.
 */
export function currentSignalProvenance(): string | null {
  const declared = process.env[SIGNAL_PROVENANCE_ENV]?.trim();
  return declared ? declared : null;
}

/**
 * `true` when this process is the product - the only process whose reality rows
 * are the world speaking, and the only one whose reads should be limited to
 * them.
 *
 * A declared process reads everything, and that asymmetry is deliberate. A
 * gate's phases depend on the continuity of the rows that gate just wrote; a
 * gate that could not see its own history would fail on its second phase for a
 * reason that has nothing to do with the product.
 */
function isProductProcess(): boolean {
  return currentSignalProvenance() === null;
}

/**
 * The `where` fragment that restricts a reality read to product-authored rows,
 * or `{}` when the caller is a declared process and should see everything.
 *
 * Returned as a fragment so callers AND it into their window rather than
 * spreading it: object spread merges by key, so two constraints on one field
 * silently keep the last one.
 */
export function productAuthoredOnly():
  | { authoredBy: null }
  | Record<string, never> {
  return isProductProcess() ? { authoredBy: null } : {};
}
