import { describe, expect, it } from "vitest";

import { listItems } from "./thread-list";
import { sentChatRow } from "./sent-chats";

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
