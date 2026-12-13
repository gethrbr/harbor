import { describe, expect, it } from "vitest";

import {
  chatPath,
  chatPlace,
  chatScore,
  newChatPath,
  pickChats,
  recentChats,
} from "./chat-search";
import type { AgentThread } from "./threads/model";

const NOW = new Date("2026-12-10T12:00:00.000Z");

function thread(
  id: string,
  text: string,
  overrides: Partial<AgentThread> = {},
): AgentThread {
  const made: AgentThread = {
    id,
    vendor: "claude",
    originUrl: null,
    repo: "harbor",
    branch: "master",
    cwd: "/Users/me/harbor",
    at: "2026-12-10T11:00:00.000Z",
    prompts: [{ text, at: "2026-12-10T10:00:00.000Z" }],
    reply: null,
    delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
    ...overrides,
  };
  // The CLI names a chat (`title`); here, by its first prompt, so these tests stay on the list.
  return { ...made, title: made.title ?? made.prompts[0]?.text };
}

const ids = (threads: readonly AgentThread[]): string[] =>
  threads.map((t) => t.id);

describe("recentChats", () => {
  it("keeps the five newest, newest first", () => {
    const threads = Array.from({ length: 8 }, (_, index) =>
      thread(`c${index}`, `chat ${index}`, {
        at: `2026-12-0${index + 1}T09:00:00.000Z`,
      }),
    );
    expect(ids(recentChats(threads))).toEqual(["c7", "c6", "c5", "c4", "c3"]);
  });
});

describe("chatScore", () => {
  const login = thread("login", "Fix the login redirect", {
    repo: "shop-api",
    branch: "feat/auth",
    vendor: "codex",
  });

  it("finds a chat by its title, repo, branch or agent", () => {
    for (const query of ["login", "shop", "auth", "codex", "Codex"]) {
      expect(chatScore(login, query, NOW)).toBeGreaterThan(0);
    }
  });

  it("needs every word to fit somewhere", () => {
    expect(chatScore(login, "login shop", NOW)).toBeGreaterThan(0);
    expect(chatScore(login, "login harbor", NOW)).toBe(0);
  });

  it("scores nothing for an empty query or words that fit nowhere", () => {
    expect(chatScore(login, "   ", NOW)).toBe(0);
    expect(chatScore(login, "kubernetes", NOW)).toBe(0);
  });

  it("finds a Hebrew title", () => {
    expect(chatScore(thread("he", "שלום עולם"), "עולם", NOW)).toBeGreaterThan(
      0,
    );
  });
});

describe("pickChats", () => {
  const threads = [
    thread("in-repo", "tidy the readme", {
      repo: "login-service",
      at: "2026-12-10T11:50:00.000Z",
    }),
    thread("mid-title", "fix the login page", {
      at: "2026-12-09T11:00:00.000Z",
    }),
    thread("title-start", "login keeps failing", {
      at: "2026-12-01T11:00:00.000Z",
    }),
    thread("unrelated", "write the changelog"),
  ];

  it("lists the newest chats when nothing is typed", () => {
    expect(ids(pickChats(threads, "", NOW))).toEqual([
      "in-repo",
      "unrelated",
      "mid-title",
      "title-start",
    ]);
  });

  it("puts a title match above a repo match, even an older one", () => {
    expect(ids(pickChats(threads, "login", NOW))).toEqual([
      "title-start",
      "mid-title",
      "in-repo",
    ]);
  });

  it("breaks a tie by the newer chat", () => {
    const tied = [
      thread("old", "deploy the app", { at: "2026-11-01T09:00:00.000Z" }),
      thread("new", "deploy the app", { at: "2026-12-10T09:00:00.000Z" }),
    ];
    expect(ids(pickChats(tied, "deploy", NOW))).toEqual(["new", "old"]);
  });

  it("caps a long list of matches", () => {
    const many = Array.from({ length: 50 }, (_, index) =>
      thread(`m${index}`, `release ${index}`),
    );
    expect(pickChats(many, "release", NOW)).toHaveLength(30);
  });
});

describe("addresses and labels", () => {
  it("reads the repo on its branch", () => {
    expect(chatPlace(thread("a", "x"))).toBe("harbor on master");
    expect(chatPlace(thread("b", "x", { branch: null }))).toBe("harbor");
    expect(chatPlace(thread("c", "x", { repo: null }))).toBe("on master");
    expect(chatPlace(thread("d", "x", { repo: null, branch: null }))).toBe(
      null,
    );
  });

  it("builds the Threads page links", () => {
    expect(chatPath("/threads", "a b")).toBe("/threads?thread=a%20b");
    expect(newChatPath("/threads")).toBe("/threads?new");
    expect(newChatPath("/threads", "codex")).toBe("/threads?new&agent=codex");
    expect(new URLSearchParams("?new&agent=codex").has("new")).toBe(true);
  });
});
