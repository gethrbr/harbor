import { describe, expect, it } from "vitest";

import { chatTitle, cleanTitle, fallbackTitle, skipReason } from "./chat-title";

describe("which asks can name a chat", () => {
  it.each([
    "yes",
    "ok",
    "yalla continue",
    "ok yalla lets continue",
    "think so",
    "go",
    "lets continue",
    "yes sexy",
    "do that",
    "כן",
    "יאללה",
    "היי",
    "[Image #3]",
  ])('skips the reply "%s"', (ask) => {
    expect(skipReason(ask)).not.toBeNull();
  });

  it("skips slash commands, Harbor commands, pasted handoffs and shell lines", () => {
    expect(skipReason("/compact")).toBe("slash command");
    expect(skipReason("handoff pick cmxjc70hh03b5p9j1wzvlk191")).toBe(
      "Harbor command",
    );
    expect(skipReason("<carried_chat>\nmoved from Codex")).toBe(
      "not the person",
    );
    expect(skipReason("npm i -g some-cli && some-cli start")).toBe("code");
  });

  it("takes four meaningful words, a request with a subject, or a question", () => {
    expect(
      skipReason("what composio doin in my app its second time"),
    ).toBeNull();
    expect(skipReason("fix the cart")).toBeNull();
    expect(skipReason("why does the login fail?")).toBeNull();
    expect(skipReason("כיביתי פה 27 סקילים שלא השתמשתי בהם")).toBeNull();
    expect(skipReason("and the tests")).toBe("too short");
  });
});

describe("an ask made a title", () => {
  it("drops filler, links, paths and markdown, and keeps a file that is the subject", () => {
    expect(
      cleanTitle("ok so can u please fix the **login** bug https://x.dev/i/4"),
    ).toBe("Fix the login bug");
    expect(
      cleanTitle("i want you to look at `src/routes/home.tsx` again"),
    ).toBe("Look at home.tsx again");
  });

  it("cuts at a word near 48 characters, with no stop or dangling word", () => {
    expect(
      cleanTitle(
        "In one line: what are the script names in the root package.json?",
      ),
    ).toBe("In one line: what are the script names");
  });

  it("is the first substantive ask, else '<agent> chat in <repo>'", () => {
    expect(
      chatTitle(["yes", "add dark mode to the settings page"], "Codex", "shop"),
    ).toBe("Add dark mode to the settings page");
    expect(chatTitle(["yes", "היי"], "Codex", "shop")).toBe(
      "Codex chat in shop",
    );
    expect(fallbackTitle("Gemini CLI", null)).toBe("Gemini CLI chat");
  });
});
