// The open-source copy's `_edition.mjs` (`localSources` in `oss/core.config.json`).
// The free CLI's hooks talk only to the Harbor app on this machine: its URLs are
// the local app's, and no key is read from the environment.

/** The Harbor app on this machine. KEEP IN SYNC with `src/default-endpoints.ts`; `parity.test.ts` pins them. */
export const PROD_API_URL = 'http://localhost:4100/v1';
export const PROD_MCP_URL = 'http://localhost:4100/mcp';
