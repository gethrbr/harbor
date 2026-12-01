// Who a row is by, as distinct from who put it here.
//
// `createdBy` is who caused the row to exist (the approver, or the integration
// owner on an unattended insert). It is not whose knowledge the row is: a rule
// distilled from octocat's pull request was not authored by whoever clicked
// Approve. An author is either a person or a named outsider (GitHub, GitLab and
// Slack key people by a bare handle), told apart by a field.
//
// When a handle is linked to a person, `identity.user` arrives and every atom
// that identity authored reads as theirs, so the identity outranks `createdBy`.

import type { ContextAtomOwner } from "./conventions";
import { displayName } from "../utils/display-name";

/**
 * The identity as the server sends it (`AUTHOR_IDENTITY_SELECT`).
 *
 * Carries no email for the external person on purpose: no surface needs an
 * outsider's address to name them, so it never leaves the database.
 */
export interface AtomAuthorIdentity {
  id: string;
  /** A `ConnectorSource` id, `"github"`, `"slack"`. Typed loosely because the
   *  server's list is the authority and a new source must not break a client. */
  source: string;
  externalId: string;
  externalHandle: string | null;
  externalName: string | null;
  externalAvatarUrl: string | null;
  /** Their Harbor account, once somebody has linked them. Null = unlinked. */
  user: ContextAtomOwner | null;
}

/** What a row is attributed to on screen. */
export interface AtomAuthor {
  /**
   * The grouping key: a person's user id, or the identity row's id.
   *
   * Stable across the link. Linking an identity switches this from the
   * identity id to the user id, which is correct: the identity's rows join the
   * account's rows in the `Added by` menu instead of sitting beside them under
   * a second name.
   */
  readonly id: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly avatar: string | null;
  /**
   * Set only for somebody with no Harbor account. Its PRESENCE is what earns
   * the "on GitHub" suffix, so a surface cannot forget to say that this person
   * has no account here.
   */
  readonly external: { readonly source: string; readonly label: string } | null;
  /**
   * How we know the author.
   *
   * `"identity"`: the pipeline recorded who wrote the source text. Only this
   * basis lets a surface say somebody wrote something.
   *
   * `"created"`: no author was recorded, so this is whoever put the row here.
   * Fine under a column headed "Added by", wrong anywhere that claims
   * authorship.
   */
  readonly basis: "identity" | "created";
}

function fromMember(
  person: ContextAtomOwner,
  basis: AtomAuthor["basis"],
): AtomAuthor {
  return {
    id: person.id,
    name: person.name,
    email: person.email,
    avatar: person.avatar,
    external: null,
    basis,
  };
}

/**
 * How this person is addressed where they wrote.
 *
 * The ladder matters: a handle is what a reader recognises, a name is the next
 * best thing, and the external id is a rung only where it is a login. Null
 * means we cannot name them.
 *
 * Never an opaque id: a raw UUID reads as a second, unknown source. An unnamed
 * author is shown as the source itself, see {@link authorLabel}.
 */
function externalHandleOf(identity: AtomAuthorIdentity): string | null {
  const named = identity.externalHandle ?? identity.externalName;
  if (named) return named;
  return LOGIN_KEYED_SOURCES.has(identity.source) ? identity.externalId : null;
}

/**
 * The sources whose external id IS the person's login (`octocat`): GitHub and
 * GitLab key an author by it and often send nothing else. Everywhere else the
 * id is an opaque key, a Slack `U04H2QP1X`, a Notion or Linear UUID, a Jira
 * account id, and names nobody.
 */
const LOGIN_KEYED_SOURCES: ReadonlySet<string> = new Set(["github", "gitlab"]);

/**
 * What to call the source: "GitHub", not "github".
 *
 * Falls back to the raw id rather than to a guess. A source the registry has
 * not caught up with reads as `octocat on github`, which is ugly and true; a
 * prettified guess would be neither.
 */
export function sourceLabel(source: string): string {
  return source;
}

/**
 * The author of one atom: the other person if the identity is linked, the external
 * person if it is not, and `createdBy` when there is no identity at all.
 *
 * The order is deliberate. An identity that resolves to a person OUTRANKS
 * `createdBy`, because they answer different questions and only the identity
 * answers this one. Falling through to `createdBy` last is not a guess: a rule
 * with no identity is a rule nobody external authored, which is most of them.
 */
export function atomAuthor(
  createdBy: ContextAtomOwner | null | undefined,
  identity: AtomAuthorIdentity | null | undefined,
): AtomAuthor | null {
  if (identity?.user) return fromMember(identity.user, "identity");
  if (identity) {
    return {
      id: identity.id,
      name: externalHandleOf(identity),
      email: null,
      avatar: identity.externalAvatarUrl,
      external: {
        source: identity.source,
        label: sourceLabel(identity.source),
      },
      basis: "identity",
    };
  }
  return createdBy ? fromMember(createdBy, "created") : null;
}

/**
 * The name to render, `Dana Ruiz`, or `octocat on GitHub`.
 *
 * The suffix is part of the NAME rather than a badge beside it, because every
 * surface that names an author is a one-line context (a filter row, a meta
 * line, a drawer sentence) where a separate chip would either wrap or be
 * dropped, and dropping it makes an outsider read as an account here.
 *
 * An outsider we cannot name is just the source, `Notion`: "Unknown on Notion"
 * says the same thing with two more words.
 */
export function authorLabel(author: AtomAuthor): string {
  if (author.external && author.name === null) return author.external.label;
  const name = displayName(author);
  return author.external ? `${name} on ${author.external.label}` : name;
}

/**
 * The author only when we actually recorded one, never the fallback.
 *
 * For every surface that claims AUTHORSHIP rather than provenance: "octocat
 * wrote this on GitHub" is a statement about who typed the sentence, and the
 * person who approved the row is not an acceptable answer to it. See
 * {@link AtomAuthor.basis}.
 *
 * Null too for an outsider with no name: "Unknown wrote this on Notion" claims
 * nothing that "Captured from Notion" does not, so those surfaces say that.
 */
export function writingAuthor(author: AtomAuthor | null): AtomAuthor | null {
  if (author?.external && author.name === null) return null;
  return author?.basis === "identity" ? author : null;
}
