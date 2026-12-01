// The plain-words line under a suggested guardrail: a rule a person stated to their agent is offered with their words.
import { describe, expect, it } from "vitest";

import { OWN_RULE, UNNAMED_PERSON_START } from "@/lib/edition-copy";

import { repoName, sourceLine } from "./suggestion-sources";

const RULE = {
  kind: "rule" as const,
  conventionId: "conv_1",
  body: "Never push straight to master.",
  spaceId: null,
};

describe("sourceLine, for a rule", () => {
  it("quotes the rule when nobody stated it in words", () => {
    expect(sourceLine(RULE)).toBe(
      `${OWN_RULE}: “Never push straight to master.”`,
    );
  });

  it("quotes the person who stated it, by name", () => {
    expect(
      sourceLine({
        ...RULE,
        statedBy: "never push to master, open a PR",
        saidBy: { name: "Maya R.", email: "maya@acme.dev" },
      }),
    ).toBe("Maya R. said: “never push to master, open a PR”");
  });

  it("says someone when the server names nobody", () => {
    expect(
      sourceLine({ ...RULE, statedBy: "never push to master", saidBy: null }),
    ).toBe(`${UNNAMED_PERSON_START} said: “never push to master”`);
  });

  it("says less for a stored source, which keeps no text", () => {
    expect(sourceLine({ kind: "rule", conventionId: "conv_1" })).toBe(
      `${OWN_RULE}.`,
    );
  });
});

describe("repoName", () => {
  it("reads owner/name off a repo's origin", () => {
    expect(repoName("https://github.com/acme/api")).toBe("acme/api");
  });

  it("names the reserved key for work outside a repo, never its host", () => {
    expect(repoName("https://outside-repos.harbor.invalid")).toBe(
      "Folders outside a repo",
    );
  });
});
