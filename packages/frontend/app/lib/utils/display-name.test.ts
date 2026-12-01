import { describe, expect, it } from "vitest";

import { displayName, nameFromEmail } from "./display-name";

describe("nameFromEmail", () => {
  it("titles a bare local part", () => {
    expect(nameFromEmail("dana@example.com")).toBe("Dana");
  });

  it("splits the separators people write names with", () => {
    expect(nameFromEmail("jane.doe@acme.com")).toBe("Jane Doe");
    expect(nameFromEmail("jane_doe@acme.com")).toBe("Jane Doe");
    expect(nameFromEmail("jane-doe@acme.com")).toBe("Jane Doe");
  });

  it("drops the +tag, which addresses a mailbox and not a person", () => {
    expect(nameFromEmail("jane.doe+ci@acme.com")).toBe("Jane Doe");
  });

  it("leaves the casing of the rest of a word alone", () => {
    expect(nameFromEmail("mcdonald.oNeill@acme.com")).toBe("Mcdonald ONeill");
  });

  it("returns the address when the local part holds no letters", () => {
    expect(nameFromEmail("1234@acme.com")).toBe("1234@acme.com");
    expect(nameFromEmail("+ci@acme.com")).toBe("+ci@acme.com");
  });
});

describe("displayName", () => {
  it("prefers the name we were actually given", () => {
    expect(displayName({ name: "Omer Katz", email: "o@acme.com" })).toBe(
      "Omer Katz",
    );
  });

  it("derives one for a person who never gave us a name", () => {
    expect(displayName({ name: null, email: "dana@example.com" })).toBe("Dana");
  });

  it("treats a whitespace-only name as no name", () => {
    expect(displayName({ name: "   ", email: "dana@example.com" })).toBe(
      "Dana",
    );
  });

  // The prod-shaped uncertainty: we cannot see whether that column holds null
  // or the address itself, so both must land on the same answer.
  it("treats an address stored in the name column as no name", () => {
    expect(
      displayName({ name: "dana@example.com", email: "dana@example.com" }),
    ).toBe("Dana");
  });

  it("derives from the name column when it is the only address we have", () => {
    expect(displayName({ name: "jane.doe@acme.com", email: null })).toBe(
      "Jane Doe",
    );
  });

  it("keeps a real name that merely contains an @", () => {
    expect(displayName({ name: "Dana @ Harbor", email: "d@acme.com" })).toBe(
      "Dana @ Harbor",
    );
  });

  it("falls back only when neither is known", () => {
    expect(displayName(null)).toBe("Unknown");
    expect(displayName({ name: null, email: null }, "Unassigned")).toBe(
      "Unassigned",
    );
  });
});
