/**
 * The recall principal: who is asking, and what a recall path may hand them.
 *
 * Holds `RecallPrincipal`, its two constructors and the `Redacted<T>` brand.
 * `KnowledgeGraphService.redactForPrincipal` carries the brand, which makes the
 * recall/mutation split a compile error rather than a convention. There is no
 * per-atom visibility predicate; `AtomSourceVisibility` and the grandfather
 * clause below hold the vocabulary for one.
 *
 * Kept in `lib/` rather than on the service so it is unit-testable without a
 * Prisma client, an object-store client, or a manifest.
 */
/**
 * Who the bytes are for, as distinct from `kind`, which says who is asking.
 *
 * Nothing sensitive goes to AI agents: no names, emails and the like, not from
 * the CLI, not from MCP. The rule is about the text that leaves, enforced by
 * `modelTransportMasker` on the agent transports, not by withholding atoms. A
 * person reading the web app and an agent acting on that person's behalf are
 * the same identity and a different audience, so identity alone cannot express
 * the rule. This is the missing axis.
 *
 * `'human'`: bytes render in a product surface a person is looking at. The
 * existing scope filtering applies and nothing further is withheld.
 *
 * `'model'`: bytes enter an LLM context: MCP tools, the CLI context session,
 * any ask-style surface that answers with a model. Every atom in scope is
 * sent, and names, emails and the other identifiers `modelTransportMasker`
 * covers are masked before the bytes leave.
 *
 * `'internal'`: bytes never leave the process: decay, retention, reconcile,
 * cap sweeps, corroboration. Nothing is withheld, because nothing is served.
 * A third value rather than reusing `'human'` so `systemPrincipal` does not
 * have to claim an audience it does not have.
 *
 * Required on both variants on purpose. An optional field means the default is
 * silent, and a forgotten argument becomes an unfiltered read. Required means
 * the compiler enumerates the egress list: a new transport cannot serve a model
 * by omission, because it will not build.
 */
export type RecallAudience = 'human' | 'model' | 'internal';

/**
 * Who is asking. Forces the caller to state its identity, and makes "no principal"
 * an explicit, greppable decision rather than a silent default.
 */
export type RecallPrincipal =
  | {
      kind: 'user';
      /** Who the bytes are for. See `RecallAudience`. */
      audience: RecallAudience;
      userId: string;
      /** Workspaces the user belongs to; `aclPrincipals` may hold workspace ids. */
      workspaceIds: readonly string[];
      /** Spaces the user is in. */
      spaceIds: readonly string[];
      /** Not a person with a user row (the PR review), so nobody by this id can be billed. */
      billsNobody?: true;
    }
  | {
      kind: 'system';
      /** Who the bytes are for. See `RecallAudience`. */
      audience: RecallAudience;
      /**
       * Why this bypasses ACLs. Appears in logs. Deliberately verbose so every use is
       * an auditable decision rather than a forgotten argument: grep `systemPrincipal(`
       * to enumerate every ACL bypass in the codebase.
       *
       * Legitimate only on paths that never surface atom text to a human: decay, retention,
       * reconcile, cap sweeps, corroboration. If a `system` principal is feeding something
       * a person will read, it is the wrong principal.
       */
      reason: string;
    };

/**
 * Constructor for the bypass, so it is greppable and never accidental.
 *
 * Hard-wired to `audience: 'internal'` rather than taking one: every legitimate
 * use is machinery that never serves bytes outward (the `reason` doc above
 * enumerates them). A system path that DOES serve a model is not this
 * constructor's job - it must build the principal inline, which makes the
 * bypass and the egress two separate, visible decisions.
 */
export function systemPrincipal(reason: string): RecallPrincipal {
  return { kind: 'system', audience: 'internal', reason };
}

/**
 * A principal that can see nothing but public atoms.
 *
 * The honest answer to "we could not resolve who is asking" - invariant #5 says
 * degrade to silence, never to unfiltered. Returning this rather than throwing
 * keeps an access-lookup blip from 500-ing a recall, while guaranteeing it
 * cannot serve anything scoped.
 */
export function anonymousPrincipal(audience: RecallAudience): RecallPrincipal {
  return {
    kind: 'user',
    audience,
    userId: '',
    workspaceIds: [],
    spaceIds: [],
  };
}

/**
 * Who pays for a call a person's prompt caused (the recall reader, the query
 * embedding, the judge on a restore): the person, when the principal is one.
 * A system principal (decay, reconcile, the eval runner) and the anonymous
 * principal (an empty user id) have nobody to bill but the workspace owner,
 * which is what `resolveWorkspaceUsageActor` falls back to.
 *
 * This lets a per-person budget charge each person's recall to that person
 * instead of charging the whole workspace's recall to its owner.
 */
export function billedPersonOf(principal: RecallPrincipal): string | undefined {
  return principal.kind === 'user' && principal.userId && !principal.billsNobody
    ? principal.userId
    : undefined;
}

/**
 * A manifest that has been through `filterAtomsForPrincipal`. Branded so a method that
 * returns atom bodies to a caller cannot accept a raw manifest: a new search
 * method that skips redaction is a compile error, not a review miss.
 */
declare const redactedBrand: unique symbol;
export type Redacted<T> = T & { readonly [redactedBrand]: true };

// Source visibility: the ceiling a source can prove.
//
// `RecallPrincipal` above says who is asking; this says how far an atom may
// reach. A per-person predicate in `KnowledgeGraphService.redactForPrincipal`
// would be the intersection of the two.

/**
 * How far an atom may reach, derived from the source it was distilled from.
 *
 * This is a ceiling the source can prove, not a preference anyone expressed.
 * `WORKSPACE` means "the source API said everyone in this org can see the
 * unit this came from", not "nobody marked it secret". What a source cannot
 * prove is org-wide is `RESTRICTED`, because the alternative default is a
 * fail-open.
 *
 * Reach for an atom with several sources is the intersection, never the
 * union. An atom corroborated by a public README and a private channel
 * reaches only principals who can see both.
 */
export type AtomSourceVisibility =
  | 'PUBLIC'
  | 'WORKSPACE'
  | 'PROJECT'
  | 'RESTRICTED';

/**
 * The runtime tuple, so a value read back out of Postgres (a plain `String`
 * column) can be validated rather than trusted. Ordered widest to narrowest.
 */
export const ATOM_SOURCE_VISIBILITIES: readonly AtomSourceVisibility[] = [
  'PUBLIC',
  'WORKSPACE',
  'PROJECT',
  'RESTRICTED',
] as const;

/**
 * Is this a visibility this build understands?
 *
 * The column is a plain `String`, so a typo in a stamping writer, or a value
 * written by a newer build during a rolling deploy, arrives here as
 * unrecognised text. Callers must treat "no" as unknown, never as permissive.
 * The coverage gauge buckets it as `invalid`.
 */
export function isAtomSourceVisibility(
  value: unknown
): value is AtomSourceVisibility {
  return (
    typeof value === 'string' &&
    (ATOM_SOURCE_VISIBILITIES as readonly string[]).includes(value)
  );
}

/**
 * The grandfather clause: the pinned, permissive default for a NULL stamp.
 *
 * Atoms written before `sourceVisibility` existed carry NULL, and NULL is read
 * as workspace-visible. Failing closed on NULL would blank those atoms from
 * the graph.
 *
 * This is a fail-open, so two things keep it bounded:
 *
 *   1. A test asserts `enabled` is true. Flipping it means deleting that
 *      assertion, which puts the change in a visible diff.
 *   2. `atom-acl-coverage.service.ts` counts the NULL atoms nightly and splits
 *      them into `legacy` (predating `landedAt`) and `post_landing` (a writer
 *      that forgot to stamp, a bug that should read zero). That count says when
 *      failing closed is safe.
 *
 * `enabled` is a code constant, not a config toggle, so an env var cannot
 * change it.
 */
export const ATOM_ACL_GRANDFATHER = {
  /**
   * True = a NULL `sourceVisibility` is read as `treatNullAs` instead of
   * failing closed. Flipping this to `false` is the cutover.
   */
  enabled: true,
  /** What a NULL stamp is read as while `enabled`. */
  treatNullAs: 'WORKSPACE',
  /**
   * When the columns were added (migration `20260810230000_kg_atom_source_visibility`).
   * Splits the NULL population into "wrote before the field existed" and "wrote
   * after and forgot": one is expected, the other is a bug.
   */
  landedAt: '2026-08-10T23:00:00.000Z',
} as const satisfies {
  enabled: boolean;
  treatNullAs: AtomSourceVisibility;
  landedAt: string;
};

// Model egress and visibility.
//
// There is no filter that withholds atoms from agents by `sourceVisibility`.
// The rule is that no names, emails and the like go to AI agents, so personal
// data is masked where it leaves, by `lib/kg/model-transport-mask.ts`, and
// `model-transport-mask-ratchet.test.ts` fails any agent-transport route that
// skips it. `sourceVisibility` is for the per-person question, which is a
// different question.
