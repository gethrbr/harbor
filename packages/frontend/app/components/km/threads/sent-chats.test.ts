import { describe, expect, it } from "vitest";

import {
  chatOfDraft,
  draftsByChat,
  sentChatId,
  sentChatRow,
} from "./sent-chats";
import { listItems } from "./thread-list";

describe("sentChatRow", () => {
  it("draws a sent new chat under its project at once, titled by your words", () => {
    const row = sentChatRow({
      id: "11111111-2222-4333-8444-555555555555",
      vendor: "claude",
      cwd: "/Users/me/sway",
      repo: "sway",
      text: "fix the frozen Send now button",
    });
    expect(row.title).toBe("fix the frozen Send now button");
    const items = listItems([row], new Date());
    expect(items).toEqual([
      expect.objectContaining({ kind: "project", label: "sway" }),
      { kind: "thread", thread: row },
    ]);
  });

  it("lists a chat in a folder with no repo under the folder's name", () => {
    const row = sentChatRow({
      id: "11111111-2222-4333-8444-555555555556",
      vendor: "claude",
      cwd: "/Users/me/scratch",
      repo: null,
      text: "hi",
    });
    expect(listItems([row], new Date())[0]).toEqual(
      expect.objectContaining({ kind: "project", label: "scratch" }),
    );
  });
});

describe("a sent chat whose agent named its own id", () => {
  const sent = {
    thread: sentChatRow({
      id: "draft",
      vendor: "antigravity",
      cwd: "/w/site",
      repo: "site",
      text: "audit the site",
    }),
    listedAs: null,
  };
  const named = new Map([["draft", "agy-1"]]);

  it("goes by the agent's id from the moment the agent said it", () => {
    expect(sentChatId(sent, new Map())).toBe("draft");
    expect(sentChatId(sent, named)).toBe("agy-1");
    expect(sentChatId({ ...sent, listedAs: "agy-2" }, named)).toBe("agy-2");
  });

  it("opens the agent's chat once the list has it, never the unreadable draft", () => {
    const listed = (id: string): boolean => id === "agy-1";
    expect(chatOfDraft("draft", [sent], named, listed)).toBe("agy-1");
    // Not listed yet: the stand-in stays open.
    expect(chatOfDraft("draft", [sent], named, () => false)).toBe("draft");
    // The stand-in already went from the list: the agent's id still opens.
    expect(chatOfDraft("draft", [], named, listed)).toBe("agy-1");
    expect(chatOfDraft("other", [sent], named, listed)).toBe("other");
    expect(chatOfDraft(null, [sent], named, listed)).toBeNull();
  });

  it("keeps its draft id as its row's key, after the run store forgot the draft too", () => {
    const keys = draftsByChat([sent], named);
    expect([...keys]).toEqual([["agy-1", "draft"]]);
    // The run ended: the store forgot the draft, the stand-in was listed as agy-1.
    expect([
      ...draftsByChat([{ ...sent, listedAs: "agy-1" }], new Map(), new Map()),
    ]).toEqual([["agy-1", "draft"]]);
    // Both gone: the pairs kept from before still key the row.
    expect([...draftsByChat([], new Map(), keys)]).toEqual([
      ["agy-1", "draft"],
    ]);
    // A Claude Code chat runs under its draft id: nothing to key.
    expect([...draftsByChat([sent], new Map([["draft", "draft"]]))]).toEqual(
      [],
    );
  });
});
