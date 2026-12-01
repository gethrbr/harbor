/**
 * Values the server stores and sends exactly as existing data holds them,
 * whatever the code now calls the thing (the backend's
 * `src/lib/kg/stored-values.ts`). Changing one needs a data migration.
 */

/** A fact's atom type: `atom.type`, a citation's kind, a fleet entity's kind. */
export const STORED_FACT_ATOM_TYPE = "team-memory" as const;

/** The key a fact's id is stored under, in atom entries and notification data. */
export const STORED_FACT_ID_KEY = "teamMemoryId" as const;
