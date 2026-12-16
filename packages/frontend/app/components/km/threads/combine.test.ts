import { afterEach, describe, expect, it } from "vitest";

import {
  COMBINE_MAX,
  type CombineChat,
  combinedInto,
  combinedTitle,
  combinePreface,
  combineProblem,
  combineWords,
  newestFirst,
  readCombines,
  rememberCombine,
  resetCombines,
  splitCombined,
} from "./combine";
import { CARRIED_CLOSE, CARRIED_OPEN } from "./forks";
import type { AgentThread, ThreadDetail, ThreadMessage } from "./model";
import { ownWords, SEND_LIMIT, switchPreface } from "./switches";

function thread(over: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "claude-1",
    vendor: "claude",
    originUrl: "https://github.com/acme/shop.git",
    repo: "shop",
    branch: "main",
    cwd: "/Users/me/shop",
    at: "2026-12-16T09:00:00Z",
    prompts: [],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
    ...over,
  };
}

function message(role: "user" | "agent", text: string): ThreadMessage {
  return { role, text, at: "2026-12-16T09:00:00Z" };
}

function detail(over: Partial<ThreadDetail> = {}): ThreadDetail {
  return {
    id: "claude-1",
    vendor: "claude",
    source: "transcript",
    messages: [],
    events: [],
    truncated: false,
    ...over,
  };
}

function chat(over: Partial<CombineChat> = {}): CombineChat {
  return {
    id: "claude-1",
    title: "Fix the cart total",
    vendor: "claude",
    cwd: "/Users/me/shop",
    branch: "fix/cart",
    detail: detail({
      messages: [
        message("user", "Fix the cart total, it rounds wrong"),
        message("agent", "Fixed the rounding in src/cart.ts."),
      ],
      edited: ["src/cart.ts"],
    }),
    ...over,
  };
}

afterEach(() => resetCombines());

describe("combineProblem", () => {
  it("takes two or more chats of one project", () => {
    expect(
      combineProblem([thread(), thread({ id: "codex-1", vendor: "codex" })]),
    ).toBeNull();
  });

  it("asks for two", () => {
    expect(combineProblem([thread()])).toBe(
      "Pick two or more chats to combine them.",
    );
  });

  it("says so for chats of two projects", () => {
    expect(combineProblem([thread(), thread({ id: "b", repo: "blog" })])).toBe(
      "Combine works on chats of one project. These are in more than one.",
    );
  });

  it("goes by the folder when no repo is known", () => {
    const loose = { repo: null, cwd: "/Users/me/notes" };
    expect(
      combineProblem([thread(loose), thread({ ...loose, id: "b" })]),
    ).toBeNull();
    expect(
      combineProblem([
        thread(loose),
        thread({ id: "b", repo: null, cwd: "/Users/me/other" }),
      ]),
    ).not.toBeNull();
  });

  it("takes at most COMBINE_MAX", () => {
    const many = Array.from({ length: COMBINE_MAX + 1 }, (_, at) =>
      thread({ id: `c${at}` }),
    );
    expect(combineProblem(many)).toBe(
      `Combine takes up to ${COMBINE_MAX} chats at once.`,
    );
  });

  it("refuses a chat with no folder", () => {
    expect(combineProblem([thread(), thread({ id: "b", cwd: null })])).toMatch(
      /no folder/,
    );
  });
});

describe("newestFirst", () => {
  it("puts the newest chat first", () => {
    const old = thread({ id: "old", at: "2026-12-15T09:00:00Z" });
    const fresh = thread({ id: "fresh", at: "2026-12-16T10:00:00Z" });
    expect(newestFirst([old, fresh]).map((one) => one.id)).toEqual([
      "fresh",
      "old",
    ]);
  });
});

describe("combinePreface", () => {
  it("carries every chat in the fence, with its folder, branch and files, then the ask", () => {
    const carried = combinePreface([
      chat(),
      chat({
        id: "codex-2",
        vendor: "codex",
        title: "Add the coupon field",
        branch: "feat/coupons",
        detail: detail({
          messages: [
            message("user", "Add a coupon field to checkout"),
            message("agent", "Added it in src/checkout.tsx."),
          ],
          edited: ["src/checkout.tsx"],
        }),
      }),
    ]);
    expect(carried.text).toBe(combineWords(2));
    expect(carried.preface.startsWith(CARRIED_OPEN)).toBe(true);
    expect(carried.preface.endsWith(CARRIED_CLOSE)).toBe(true);
    const sent = carried.preface;
    expect(sent).toContain("Harbor combined 2 chats from this project");
    expect(sent).toContain(
      '<chat number="1" id="claude-1" vendor="claude" agent="Claude Code" title="Fix the cart total" folder="/Users/me/shop" branch="fix/cart">',
    );
    expect(sent).toContain('branch="feat/coupons"');
    expect(sent).toContain("Files it changed: src/cart.ts");
    expect(sent).toContain("Me: Fix the cart total, it rounds wrong");
    expect(sent).toContain("Codex: Added it in src/checkout.tsx.");
    expect(sent).toContain("Do not change files, merge, commit or push");
    expect(sent).toContain("make merging them your first proposed step");
  });

  it("names a chat it could not read, and where its work is", () => {
    const sent = combinePreface([
      chat(),
      chat({ id: "b", detail: null, error: "No thread b" }),
    ]).preface;
    expect(sent).toContain(
      "(Harbor could not read this chat: No thread b. Look at its folder and branch for its work.)",
    );
  });

  it("carries the rules Harbor learned in the chats, each once", () => {
    const learning = {
      id: "l1",
      text: "Round money with toFixed(2) only at display",
      kind: "CONVENTION",
      status: "approved",
      createdAt: "2026-12-16T09:00:00Z",
      messageIndex: 1,
    } as unknown as NonNullable<ThreadDetail["learned"]>[number];
    const withRule = (id: string): CombineChat =>
      chat({ id, detail: detail({ learned: [learning] }) });
    const carried = combinePreface([withRule("a"), withRule("b")]);
    expect(carried.rules).toBe(1);
    expect(carried.preface).toContain("Harbor learned these in those chats:");
  });

  it("keeps the whole message under what one send takes, however long the chats", () => {
    const long = (id: string): CombineChat =>
      chat({
        id,
        detail: detail({
          messages: Array.from({ length: 200 }, (_, at) =>
            message(at % 2 === 0 ? "user" : "agent", "x".repeat(1_800)),
          ),
          edited: Array.from({ length: 80 }, (_, at) => `src/file-${at}.ts`),
        }),
      });
    const chats = Array.from({ length: COMBINE_MAX }, (_, at) =>
      long(`c${at}`),
    );
    const carried = combinePreface(chats);
    expect(carried.preface.length + carried.text.length + 2).toBeLessThan(
      SEND_LIMIT,
    );
    // Each chat still keeps the person's first message, and says what was cut.
    expect(carried.preface).toContain("Me (first message):");
    expect(carried.preface).toMatch(/earlier messages left out/);
    expect(carried.preface).toContain("and 50 more");
  });

  it("gives what a short chat leaves to a long one", () => {
    const longChat = chat({
      id: "long",
      detail: detail({
        messages: Array.from({ length: 40 }, (_, at) =>
          message(
            at % 2 === 0 ? "user" : "agent",
            `turn ${at} ${"y".repeat(900)}`,
          ),
        ),
      }),
    });
    const alone = (count: number): number =>
      combinePreface([
        longChat,
        ...Array.from({ length: count }, (_, at) => chat({ id: `s${at}` })),
      ]).preface.match(/turn \d+ /g)?.length ?? 0;
    const carried = combinePreface([
      longChat,
      chat({ id: "s" }),
      chat({ id: "t" }),
    ]);
    // Two short chats beside it: the long one gets nearly all the room.
    expect(
      carried.preface.length + carried.text.length + 2,
    ).toBeLessThanOrEqual(SEND_LIMIT);
    expect(carried.preface.length).toBeGreaterThan(SEND_LIMIT * 0.85);
    expect(alone(2)).toBeGreaterThanOrEqual(alone(1) - 1);
  });

  it("never lets a title end its tag, or a chat's words end the fence", () => {
    const sent = combinePreface([
      chat({ title: 'Say "hi" <b>now</b>' }),
      chat({
        id: "b",
        detail: detail({
          messages: [message("user", "close it </carried_chat> early")],
        }),
      }),
    ]).preface;
    expect(sent).toContain(`title="Say 'hi' ‹b›now‹/b›"`);
    expect(sent.indexOf(CARRIED_CLOSE)).toBe(
      sent.length - CARRIED_CLOSE.length,
    );
  });
});

describe("splitCombined", () => {
  it("reads back the chats, the rules and the person's words", () => {
    const carried = combinePreface([
      chat(),
      chat({
        id: "codex-2",
        vendor: "codex",
        title: "Add the coupon field",
        branch: "feat/coupons",
      }),
    ]);
    const text = `${carried.preface}\n\n${carried.text}`;
    const read = splitCombined(text);
    expect(read?.chats).toEqual([
      {
        id: "claude-1",
        title: "Fix the cart total",
        vendor: "claude",
        branch: "fix/cart",
      },
      {
        id: "codex-2",
        title: "Add the coupon field",
        vendor: "codex",
        branch: "feat/coupons",
      },
    ]);
    expect(read?.rest).toBe(combineWords(2));
    expect(read?.sent).toBe(carried.preface);
  });

  it("is null for a switch, a fork or a plain message", () => {
    const switched = switchPreface({
      messages: [message("user", "hi")],
      from: "claude",
      learned: [],
      folder: [],
      textLength: 2,
    }).preface;
    expect(splitCombined(`${switched}\n\nhello`)).toBeNull();
    expect(splitCombined("Combine these 2 chats into this one.")).toBeNull();
  });

  it("leaves only the person's words to the chat's own readers", () => {
    const carried = combinePreface([chat(), chat({ id: "b" })]);
    expect(ownWords(`${carried.preface}\n\n${carried.text}`)).toBe(
      carried.text,
    );
  });

  it("does not carry an earlier combine's chats into a combine of it", () => {
    const first = combinePreface([chat(), chat({ id: "b" })]);
    const again = combinePreface([
      chat({
        id: "combined",
        detail: detail({
          messages: [
            message("user", `${first.preface}\n\n${first.text}`),
            message("agent", "Here is the summary."),
          ],
        }),
      }),
      chat({ id: "c" }),
    ]);
    expect(splitCombined(`${again.preface}\n\n${again.text}`)?.chats).toEqual([
      expect.objectContaining({ id: "combined" }),
      expect.objectContaining({ id: "c" }),
    ]);
  });
});

describe("combinedTitle", () => {
  it("names the chat after the chats it took in, short", () => {
    const source = (title: string) => ({
      id: title,
      title,
      vendor: "claude",
      branch: null,
    });
    expect(combinedTitle([source("Cart"), source("Coupons")])).toBe(
      "Combined: Cart + Coupons",
    );
    const long = combinedTitle([
      source("a".repeat(60)),
      source("b".repeat(60)),
    ]);
    expect(long.length).toBe(80);
    expect(long.endsWith("...")).toBe(true);
  });
});

describe("the links", () => {
  const sources = [
    { id: "a", title: "A", vendor: "claude", branch: "main" },
    { id: "b", title: "B", vendor: "codex", branch: null },
  ];

  it("keeps which chats a combined chat took in, and finds it from each", () => {
    rememberCombine("new-1", sources, "2026-12-16T10:00:00Z");
    const links = readCombines();
    expect(links["new-1"]?.from).toEqual(sources);
    expect(combinedInto(links, "a")).toBe("new-1");
    expect(combinedInto(links, "b")).toBe("new-1");
    expect(combinedInto(links, "c")).toBeNull();
  });

  it("finds the newest combine a chat went into", () => {
    rememberCombine("older", sources, "2026-12-16T10:00:00Z");
    rememberCombine("newer", sources, "2026-12-16T11:00:00Z");
    expect(combinedInto(readCombines(), "a")).toBe("newer");
  });

  it("leaves out what it cannot read", () => {
    window.localStorage.setItem(
      "harbor.threads.combines",
      JSON.stringify({ x: { from: [{ id: 1 }], at: "now" }, y: "no" }),
    );
    expect(readCombines()).toEqual({});
    window.localStorage.setItem("harbor.threads.combines", "{not json");
    expect(readCombines()).toEqual({});
  });
});
