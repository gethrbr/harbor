import { describe, expect, it } from "vitest";

import type { AtomAuthor } from "@/lib/api/atom-author";

import { contributorLabel, contributors, showsAddedBy } from "./added-by";
import type { KnowledgeRow } from "./knowledge-rows";

const person = (
  id: string,
  name: string | null,
  email: string,
): AtomAuthor => ({
  id,
  name,
  email,
  avatar: null,
  external: null,
  basis: "created",
});

/**
 * somebody with no Harbor account.
 *
 * The id is the identity row's, not a user id, which is what keeps them from
 * ever reading as `Me` and what makes their entry merge with an account's the
 * day somebody links them.
 */
const external = (id: string, handle: string, label: string): AtomAuthor => ({
  id,
  name: handle,
  email: null,
  avatar: null,
  external: { source: label.toLowerCase(), label },
  basis: "identity",
});

const omer = person("usr_omer", "Omer Katz", "omer@harbor.dev");
const dana = person("usr_dana", "Dana Levi", "dana@harbor.dev");
const amit = person("usr_amit", "Amit Cohen", "amit@harbor.dev");
/** The identity provider never gave this one a name, so `displayName` derives `Noa` from it. */
const nameless = person("usr_noa", null, "noa@harbor.dev");

function row(over: Partial<KnowledgeRow> & { id: string }): KnowledgeRow {
  return {
    kind: "RULE",
    title: `title-${over.id}`,
    status: "ACTIVE",
    scopeLevel: "WORKSPACE",
    spaceId: null,
    spaceIds: [],
    spaceNames: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    addedBy: null,
    measurable: true,
    search: `title-${over.id}`.toLowerCase(),
    entity: { type: "convention", data: {} as never },
    ...over,
  };
}

describe("contributors", () => {
  it("lists each person once, with how much they added", () => {
    const people = contributors(
      [
        row({ id: "a", addedBy: dana }),
        row({ id: "b", addedBy: dana }),
        row({ id: "c", addedBy: amit }),
      ],
      null,
    );

    expect(people.map((c) => [c.person.id, c.count])).toEqual([
      ["usr_amit", 1],
      ["usr_dana", 2],
    ]);
  });

  // You look for yourself by position rather than by reading, so you are never
  // in the middle of the alphabet.
  it("puts the reader first and orders everybody else by name", () => {
    const people = contributors(
      [
        row({ id: "a", addedBy: dana }),
        row({ id: "b", addedBy: omer }),
        row({ id: "c", addedBy: amit }),
      ],
      "usr_omer",
    );

    expect(people.map((c) => contributorLabel(c))).toEqual([
      "Me",
      "Amit Cohen",
      "Dana Levi",
    ]);
  });

  it("sorts by the name the row actually renders", () => {
    const people = contributors(
      [row({ id: "a", addedBy: nameless }), row({ id: "b", addedBy: dana })],
      null,
    );

    expect(people.map((c) => contributorLabel(c))).toEqual([
      "Dana Levi",
      "Noa",
    ]);
  });

  it("leaves rows it cannot attribute out of the options entirely", () => {
    const people = contributors(
      [row({ id: "a", addedBy: null }), row({ id: "b", addedBy: dana })],
      null,
    );

    expect(people.map((c) => c.person.id)).toEqual(["usr_dana"]);
  });

  it("is empty when nothing in the list names a person", () => {
    expect(contributors([row({ id: "a" })], "usr_omer")).toEqual([]);
  });
});

describe("showsAddedBy", () => {
  it("stays hidden while there is no which-of-us question to ask", () => {
    const solo = contributors([row({ id: "a", addedBy: omer })], "usr_omer");

    expect(showsAddedBy(solo, undefined)).toBe(false);
    expect(showsAddedBy([], undefined)).toBe(false);
  });

  it("appears as soon as a second person has added something", () => {
    const two = contributors(
      [row({ id: "a", addedBy: omer }), row({ id: "b", addedBy: dana })],
      "usr_omer",
    );

    expect(showsAddedBy(two, undefined)).toBe(true);
  });

  it("stays on screen for an active filter it has no option for", () => {
    expect(showsAddedBy([], "usr_gone")).toBe(true);
  });
});

/**
 * the contributors nobody could name.
 *
 * GitHub, GitLab and Slack key people by a handle with no email, so most of
 * what they contribute is authored by somebody with no Harbor account. Before
 * this they were invisible in the pill: their rows carried the approver or the
 * integration owner, so the menu offered the accounts here and none of the
 * people who had actually written anything.
 */
describe("contributors with no account here", () => {
  const octocat = external("iden_octocat", "octocat", "GitHub");
  const mrizzo = external("iden_mrizzo", "m-rizzo", "GitLab");

  it("lists them beside the accounts, counted the same way", () => {
    const people = contributors(
      [
        row({ id: "a", addedBy: dana }),
        row({ id: "b", addedBy: octocat }),
        row({ id: "c", addedBy: octocat }),
        row({ id: "d", addedBy: mrizzo }),
      ],
      null,
    );

    expect(people.map((c) => [c.person.id, c.count])).toEqual([
      ["usr_dana", 1],
      ["iden_mrizzo", 1],
      ["iden_octocat", 2],
    ]);
  });

  it("says where they wrote, so an outsider never reads as an account", () => {
    const [person] = contributors([row({ id: "a", addedBy: octocat })], null);

    expect(contributorLabel(person)).toBe("octocat on GitHub");
  });

  /**
   * `isSelf` compares against a USER id and an unlinked person's id is an
   * identity row, so an outsider can never take the `Me` slot from the reader.
   * Unreachable by construction rather than by a check, and it starts working
   * for them the day somebody links them to an account.
   */
  it("never takes the reader's `Me` slot", () => {
    const people = contributors(
      [row({ id: "a", addedBy: octocat }), row({ id: "b", addedBy: omer })],
      "usr_omer",
    );

    expect(people.map(contributorLabel)).toEqual(["Me", "octocat on GitHub"]);
    expect(people.find((p) => p.person.id === "iden_octocat")?.isSelf).toBe(
      false,
    );
  });

  it("merges into the account once somebody links them", () => {
    const linked = { ...dana };
    const people = contributors(
      [
        row({ id: "a", addedBy: linked }),
        row({ id: "b", addedBy: linked }),
        row({ id: "c", addedBy: octocat }),
      ],
      null,
    );

    expect(people.map((c) => [c.person.id, c.count])).toEqual([
      ["usr_dana", 2],
      ["iden_octocat", 1],
    ]);
  });
});
