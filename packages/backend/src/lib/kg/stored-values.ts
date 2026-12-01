/**
 * Values that existing data already holds: atom types in `kg_atoms` and the
 * manifests, ledger writer types, stored file names. Each keeps the spelling
 * it was first written with, whatever the code now calls the thing; changing
 * one needs a data migration.
 */

/** The atom type of a fact (`kg_atoms.type`, manifest entries, frontmatter). */
export const STORED_FACT_ATOM_TYPE = 'team-memory' as const;

/** Corpus-ledger writer types of the fact mirror. */
export const STORED_FACT_UPSERT_WRITER = 'team-memory-upsert' as const;
export const STORED_FACT_REVOKE_WRITER = 'team-memory-revoke' as const;

/** The file a workspace-wide fact lands in under the memory tree. */
export const STORED_FACTS_FILE_NAME = 'team-memories.md' as const;

/**
 * The fact kind as JSON rows and stored keys spell it: a notification's
 * `ruleEntityType`, the retired-rule notice's repeat-guard fingerprint. The
 * enum columns hold the same spelling through `@map`.
 */
export const STORED_FACT_KIND = 'TEAM_MEMORY' as const;

/**
 * The key a fact's id is stored under: in every fact atom entry (`kg_atoms.body`,
 * the object-store manifests and snapshots, the atom `.md` frontmatter) and in the
 * outbox payloads (`context_outbox_events.payload`), so a code path reads and
 * writes it through this constant.
 */
export const STORED_FACT_ID_KEY = 'teamMemoryId' as const;

/**
 * The metric names of the fact mirror. Dashboards and alerts already read them
 * under these names.
 */
export const STORED_FACT_METRIC = 'kg.workspace.team_memory' as const;
export const STORED_FACT_DRIFT_GAUGE =
  'kg.pg_drift.team_memory_count_delta' as const;

/**
 * The scope name of the workspace-wide memory tree, and its folder: a staged
 * chunk's `scope` column, memory-chunk atoms, the object-store keys under
 * `<workspaceId>/memory/<scope>/`, and the value installed CLIs send for a chat
 * learning's scope.
 */
export const STORED_SHARED_SCOPE = 'team' as const;
export const STORED_SHARED_MEMORY_DIR = 'memory/team/' as const;

/** The corpus-ledger writer type of the mirror heal. */
export const STORED_MIRROR_HEAL_WRITER = 'mirror-membership-heal' as const;

/** A guardrail catalog id that accepted guardrails already store. */
export const STORED_GH_MERGE_BYPASS_ID = 'gh-pr-merge-admin' as const;

/** The outbox kind of a fact revoke, as raw SQL compares the enum column. */
export const STORED_FACT_REVOKE_OUTBOX_KIND = 'TEAM_MEMORY_REVOKE' as const;
