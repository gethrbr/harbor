import { beforeEach, describe, expect, it } from "vitest";

import { newChatDefaults, writeChatPrefs } from "./chat-prefs";

beforeEach(() => window.localStorage.clear());

describe("how a New chat starts (Settings > Chats)", () => {
  it("starts on the default agent, its own model, no worktree, until Settings say otherwise", () => {
    expect(newChatDefaults()).toEqual({
      vendor: "claude",
      model: null,
      worktree: false,
      base: null,
    });
    writeChatPrefs({ defaultAgent: "codex", worktreeByDefault: true });
    expect(newChatDefaults()).toEqual({
      vendor: "codex",
      model: null,
      worktree: true,
      base: null,
    });
  });

  it("takes the agent a link asks for, when Harbor can write to it", () => {
    writeChatPrefs({ defaultAgent: "codex" });
    expect(newChatDefaults("gemini").vendor).toBe("gemini");
    expect(newChatDefaults("not-an-agent").vendor).toBe("codex");
    expect(newChatDefaults(null).vendor).toBe("codex");
  });
});
