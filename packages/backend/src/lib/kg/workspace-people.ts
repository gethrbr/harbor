/**
 * The workspace's people, as a masking context.
 *
 * Every inference call declares a PII posture, but a `PIIMaskingContext` masks
 * only people it has been told about. A bare one knows nobody, so workspace
 * people's names would cross to a model in the clear while client emails, routable
 * IPs and phone numbers were masked. This is the missing half: one query, one
 * context, everyone in it.
 *
 * It is deliberately uncached. A cache is only safe in one direction: holding a
 * departed person is harmless (their name gets masked, which is if anything
 * better), while missing a new one is a name sent to a vendor in the clear. A
 * TTL would buy a fixed window in which every freshly-added person leaks, to
 * save one indexed query on a path that already does several.
 *
 * So the cost is managed by calling it once per operation, not by caching.
 * `contradiction.service` classifies a whole candidate list in a loop; build the
 * context above the loop and hand the same one to every pair, as
 * `distill-engine` shares one context across its L2 and L3 calls. One context
 * per operation also keeps the pseudonym vocabulary stable across a multi-call
 * operation: two contexts would number the same person differently.
 *
 * The context itself must never be cached. It accumulates per-request state
 * (third-party token numbering, the stream buffer), and a pseudonym must die
 * with the request that minted it. Sharing one across requests would let
 * `client_a@external.local` mean two different people and unmask into the wrong
 * one. The list of people is data; the context is not.
 */

import { PIIMaskingContext, maskWith, type PiiPosture } from '@harbor/ai';

import { prisma } from '@/lib/utils/db';
import { editionPeople } from '@/services/edition-people';
import { LOCAL_USER_EMAIL } from '@/services/local-edition/local-identity';

/**
 * Build a masking context holding every person of `workspaceId`.
 *
 * Holds three populations, not one:
 *
 *  1. Current people, by canonical `User.name` / `User.email`.
 *  2. Their aliases - `IntegrationUserMapping.externalName` / `externalEmail`,
 *     the Slack display name and work address a connector actually resolved.
 *  3. People who left, reached through those same mapping rows, which outlive the
 *     person's place in the workspace by design.
 *
 * A round-trip rewrite is accepted: a merged body can come back saying "Daniel
 * Kaplan" where the source said "dank". Not registering the alias would send
 * the handle to the vendor in the clear, and a canonicalised name is a fidelity
 * cost against a disclosure. Opaque handles (`externalId`) are opt-in via
 * `KnownPeopleOptions.handles`, because those can collide with ordinary words.
 */
/**
 * Throws if the people cannot be read, and must keep doing so.
 *
 * Catching the error and returning a bare context would let the feature
 * survive a database blip, but it is a silent leak: the call still declares
 * `mask` and type-checks, yet sends the name of everyone in the workspace to a vendor
 * for as long as the blip lasts, with no signal that it happened.
 *
 * Failing closed is the same call `identity-resolver` makes for attribution
 * ("an unattributed atom is a smaller loss than a confidently misattributed
 * one"): a payload that cannot be masked does not go. Callers degrade
 * sensibly: `rerank` returns null and keeps its order, `contradiction`
 * contains the error per pair, `knowledge-source` retries. A missing list is
 * a reason not to send, not a reason to send unmasked.
 */
export async function workspaceMaskingContext(
  workspaceId: string
): Promise<PIIMaskingContext> {
  const context = new PIIMaskingContext();
  registerRoster(context, await readWorkspaceRoster(workspaceId));
  return context;
}

/** One person of a workspace, reduced to the fields masking needs. */
export interface KnownPerson {
  id: string;
  name: string | null;
  email: string | null;
  /**
   * Additional surface forms for the same person - a Slack display name, a
   * GitHub handle, a work address that is not the canonical one. Masked to
   * this person's pseudonym; unmasked back to their canonical name.
   */
  aliases?: readonly string[];
}

export interface KnownPeopleOptions {
  /**
   * Include opaque external handles (`IntegrationUserMapping.externalId`:
   * a GitHub username, a Slack `U01234ABC`).
   *
   * One-way callers only. A handle is a bare token with no name shape, so
   * an unlucky one (`core`, `docs`, a two-letter login) is an ordinary English
   * word. On a one-way path the worst case is an over-masked response nobody
   * stores. On a round trip the model echoes the pseudonym, `unmaskText`
   * restores the canonical name, and the rewrite lands in a persisted atom
   * body - corruption of the graph rather than loss of fidelity.
   * `PIIMaskingContext.registerAlias` refuses anything under three characters,
   * which bounds the accident but does not remove it.
   */
  handles?: boolean;
  /**
   * Include unlinked external identities (`IntegrationUserMapping.userId ===
   * null`): the outside collaborator, the client, the vendor's engineer who has
   * been seen by a connector but has no Harbor account and may never have one.
   *
   * One-way callers only, for a different reason than {@link handles}. The
   * loop below skips these rows because an unlinked person has no canonical
   * `User` to hang aliases off, which is right on a round trip, where
   * `unmaskText` must resolve a pseudonym back to one true name. A one-way
   * transport never unmasks, so it needs no canonical identity: the mapping row
   * is the identity, and a pseudonym that resolves to nothing is not a defect
   * there.
   *
   * Outsider names are covered only where a source API hands them over as
   * structured data, and this table is that data. No regex guesses at a human
   * name.
   *
   * Residual limit: a person named only in prose, who no connector ever
   * resolved to an identity, is still not masked. There is no structured row to
   * key them on.
   */
  unlinked?: boolean;
}

/**
 * The raw read of the people, separated from the context it usually fills.
 *
 * `lib/kg/model-transport-mask.ts` needs the same rows but must build its
 * context from the real `PIIMaskingContext`, imported through the
 * `@harbor/ai/pii-masking` leaf: backend jest maps the package root to a
 * hand-written mock whose `maskText` returns its input, and a suite that has to
 * watch masking happen would pass just as green against a masker that did
 * nothing. Splitting the query lets one module own "who is in this workspace"
 * while the other owns "what a model-bound payload looks like", instead of a
 * second copy of this select.
 */
export async function readWorkspaceRoster(
  workspaceId: string,
  options: KnownPeopleOptions = {}
): Promise<KnownPerson[]> {
  const [people, mappings] = await Promise.all([
    editionPeople().people([workspaceId]),
    prisma.integrationUserMapping.findMany({
      where: { workspaceId },
      select: {
        userId: true,
        externalId: true,
        externalName: true,
        externalEmail: true,
      },
    }),
  ]);

  const byPerson = new Map<string, KnownPerson & { aliases: string[] }>();
  for (const { user } of people) {
    byPerson.set(user.id, {
      id: user.id,
      name: user.name,
      email: user.email,
      aliases: [],
    });
  }
  dropLocalPlaceholder(byPerson);

  // People who left. `IntegrationUserMapping` cascades from `Workspace` and
  // `Integration` only, and `userId` is a bare string with no relation to
  // `User`, so removing somebody from a workspace deletes their place in it
  // and leaves every mapping row standing. A person who left is still
  // named all over the corpus they helped write, so this
  // join keeps masking them.
  const strangers = [
    ...new Set(
      mappings
        .map((m) => m.userId)
        .filter((id): id is string => id !== null && !byPerson.has(id))
    ),
  ];
  if (strangers.length > 0) {
    const leftUsers = await prisma.user.findMany({
      where: { id: { in: strangers } },
      select: { id: true, name: true, email: true },
    });
    for (const user of leftUsers) {
      byPerson.set(user.id, { ...user, aliases: [] });
    }
  }

  for (const mapping of mappings) {
    // An unlinked identity (`userId === null`) has no canonical person to hang
    // aliases off, so it cannot join the list here. Masking an outside
    // collaborator by name would need a canonical id for them, which linking
    // them creates.
    let person = mapping.userId ? byPerson.get(mapping.userId) : undefined;

    if (!person && !mapping.userId && options.unlinked) {
      // The unlinked external person, admitted on one-way paths only.
      //
      // Keyed by email, then name, so the same person seen on Slack and GitHub
      // collapses to one pseudonym wherever we can tell it is the same person.
      // Two pseudonyms for one stranger is a fidelity cost; one pseudonym for
      // two strangers would be a false statement about who said what.
      // Something nameable is required. A row carrying only an opaque
      // `externalId` identifies no person a reader could recognise, and minting
      // a pseudonym for it would put a phantom collaborator in the payload.
      const key =
        mapping.externalEmail?.toLowerCase().trim() ||
        mapping.externalName?.toLowerCase().trim();
      if (!key) continue;
      if (!byPerson.has(key)) {
        byPerson.set(key, {
          id: key,
          name: mapping.externalName,
          email: mapping.externalEmail,
          aliases: [],
        });
      }
      person = byPerson.get(key);
    }

    // A mapping whose user row is gone entirely (hard-deleted account) has no
    // canonical identity to hang aliases off. `registerAlias` would reject them
    // anyway; dropping them here keeps the list's invariant simple.
    if (!person) continue;
    person.aliases.push(
      mapping.externalName ?? '',
      mapping.externalEmail ?? ''
    );
    if (options.handles) person.aliases.push(mapping.externalId);
  }

  return [...byPerson.values()].map((person) => ({
    ...person,
    aliases: person.aliases.filter((alias) => alias.trim().length > 0),
  }));
}

/**
 * The local edition's one user is a placeholder named "You"
 * (`local-identity.ts`), not a person. Masking it would hide every "you"
 * from the agent, so a rule saying "you must run the tests" would reach it
 * under a pseudonym. There is nobody here to hide.
 */
function dropLocalPlaceholder(byPerson: Map<string, KnownPerson>): void {
  for (const [id, person] of byPerson) {
    if (person.email === LOCAL_USER_EMAIL) byPerson.delete(id);
  }
}

/** The subset of `PIIMaskingContext` a list of people needs to fill one. */
interface PeopleSink {
  registerPerson(id: string, name: string, email: string): unknown;
  registerAlias(id: string, surfaceForm: string): boolean;
}

/** Register a list of people into any context, skipping rows nothing can name. */
export function registerRoster(
  context: PeopleSink,
  people: readonly KnownPerson[]
): void {
  for (const user of people) {
    // Somebody with no canonical name or email can still be named by an alias,
    // and a person who left whose User row lost both is exactly that case. Register
    // them so the alias has an identity to attach to; skip only the truly
    // anonymous, where minting a pseudonym would name nobody.
    const aliases = user.aliases ?? [];
    if (!user.name && !user.email && aliases.length === 0) continue;
    context.registerPerson(user.id, user.name ?? '', user.email ?? '');
    // Somebody already in the context keeps that identity: a distilled
    // thread's author is registered first, under the name the source used, so
    // the quote a model echoes unmasks to the source's words. The list's own
    // name and email join that identity as aliases, so prose that names them
    // the canonical way is masked too. On a fresh identity this is a no-op.
    for (const alias of [user.name ?? '', user.email ?? '', ...aliases]) {
      context.registerAlias(user.id, alias);
    }
  }
}

/**
 * {@link workspaceMaskingContext} as a ready-to-pass posture - the shape every
 * inference call site actually wants.
 */
export async function workspacePii(workspaceId: string): Promise<PiiPosture> {
  return maskWith(await workspaceMaskingContext(workspaceId));
}
