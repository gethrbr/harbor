// The label `attributionCoverage` is split by.
//
// One definition, so the axis cannot drift between the call sites that record
// it. It lives in its own module because it is a pure function of the
// identity, and a helper in `middleware/mcp-proxy-identity` would disappear
// from every test that mocks that module wholesale.

/** The field the surface label is derived from. Structural on purpose - this
 *  module does not depend on the middleware that produces it. */
export interface AttributionSurfaceInput {
  readonly clientName?: string | null;
}

/** The web app agent chat's label on the coverage table (`TurnCitationLedger`). */
export const AGENT_SURFACE = 'webapp-agent';

/** What a recall gets called when nothing could name its caller. */
export const UNKNOWN_SURFACE = 'unknown';

/**
 * Which surface served this recall.
 *
 * The client's own name, because that is the row the attribution matrix has
 * to publish ("Cursor: 0% attributed").
 *
 * Normalised to lower-kebab so `Claude Code` and `claude-code` are one surface
 * and not two rows that each look half as used as they are.
 */
export function attributionSurface(identity: AttributionSurfaceInput): string {
  const clientName = identity.clientName;
  if (clientName) {
    return clientName.trim().toLowerCase().replace(/\s+/g, '-');
  }
  // No client label: a caller we genuinely cannot name, and `unknown` is the
  // honest label for it - never a default that borrows another surface's name
  // and inflates it.
  return UNKNOWN_SURFACE;
}
