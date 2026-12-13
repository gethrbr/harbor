import { afterEach, describe, expect, it } from "vitest";

import type { HandoffRow } from "@/lib/api/handoffs";

import {
  handoffMarks,
  handoffState,
  isPickPrompt,
  originOfFolder,
  pickIdOf,
  pickWords,
  readHandoffLinks,
  rememberHandoffLink,
  resetHandoffLinks,
  sameProject,
  savedSince,
  shownPickWords,
  waitingIn,
  withHandoffLines,
} from "./handoffs";
import type { AgentThread, ChatLine } from "./model";

const ID = "cm4x9k2p70000abcd1234efgh";
const NOW = new Date("2026-12-11T12:00:00Z");

function row(over: Partial<HandoffRow> = {}): HandoffRow {
  return {
    id: ID,
    goal: "Fix the checkout retry",
    note: "Goal: Fix the checkout retry\n\n## Next\n1. run the tests",
    repo: "github.com/acme/shop",
    branch: "main",
    headSha: null,
    vendor: "claude",
    sessionId: "claude-1",
    createdAt: "2026-12-11T10:00:00Z",
    offerUntil: "2026-12-14T10:00:00Z",
    pickedAt: null,
    pickedVendor: null,
    cancelledAt: null,
    gitState: null,
    from: { id: "u1", name: "Roei" },
    to: null,
    pickedByMe: false,
    ...over,
  };
}

function thread(over: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "codex-1",
    vendor: "codex",
    originUrl: "https://github.com/acme/shop.git",
    repo: "shop",
    branch: "main",
    cwd: "/Users/me/shop",
    at: "2026-12-11T11:00:00Z",
    prompts: [],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
    ...over,
  };
}

afterEach(() => resetHandoffLinks());

describe("the words the hooks read", () => {
  it("picks one by its id, as the hook parses it", () => {
    expect(pickWords(ID)).toBe(`handoff pick ${ID}`);
    expect(pickIdOf(`handoff pick ${ID}`)).toBe(ID);
    expect(pickIdOf("handoff pick 2")).toBeNull();
    expect(pickIdOf("handoff pick tomorrowmorningafterlunch")).toBeNull();
    expect(shownPickWords(`handoff pick ${ID}`)).toBe("handoff pick");
    expect(shownPickWords("fix the handoff")).toBeNull();
  });

  it.each([
    "handoff pick",
    "/handoff pick 2",
    "continue from codex",
    `handoff pick ${ID}`,
  ])("%j is a pickup", (text) => {
    expect(isPickPrompt(text)).toBe(true);
  });

  it.each(["handoff", "fix the handoff pick code", "continue"])(
    "%j is not a pickup",
    (text) => {
      expect(isPickPrompt(text)).toBe(false);
    },
  );
});

describe("handoffState", () => {
  it("reads picked up, then withdrawn, then the offer's end", () => {
    expect(handoffState(row(), NOW)).toBe("open");
    expect(
      handoffState(row({ cancelledAt: "2026-12-11T11:00:00Z" }), NOW),
    ).toBe("withdrawn");
    expect(handoffState(row({ offerUntil: "2026-12-11T11:00:00Z" }), NOW)).toBe(
      "expired",
    );
    expect(
      handoffState(
        row({ pickedAt: "2026-12-11T11:00:00Z", cancelledAt: "x" }),
        NOW,
      ),
    ).toBe("picked");
  });
});

describe("sameProject", () => {
  it("matches one origin however it is written", () => {
    expect(
      sameProject("https://github.com/Acme/Shop.git", "github.com/acme/shop"),
    ).toBe(true);
    expect(
      sameProject("git@github.com:acme/shop", "github.com/acme/shop/"),
    ).toBe(true);
    expect(sameProject("github.com/acme/shop", "github.com/acme/cart")).toBe(
      false,
    );
    expect(sameProject(null, "github.com/acme/shop")).toBe(false);
  });
});

describe("handoffMarks", () => {
  const base = {
    vendor: "claude",
    messages: [],
    links: [],
    now: NOW,
  };

  it("shows a handoff in the chat that left it, open until picked up", () => {
    const marks = handoffMarks({
      ...base,
      sessionIds: ["claude-1"],
      rows: [row()],
      threads: [thread({ id: "claude-1", vendor: "claude" })],
    });
    expect(marks).toEqual([
      expect.objectContaining({
        role: "left",
        state: "open",
        at: "2026-12-11T10:00:00Z",
        otherId: null,
      }),
    ]);
  });

  it("links the chat Harbor started to pick it up, both ways", () => {
    rememberHandoffLink({
      handoffId: ID,
      toId: "codex-1",
      toVendor: "codex",
      at: "2026-12-11T11:00:00Z",
    });
    const picked = row({
      pickedAt: "2026-12-11T11:00:05Z",
      pickedVendor: "codex",
    });
    const threads = [
      thread({ id: "claude-1", vendor: "claude" }),
      thread({ id: "codex-1" }),
    ];
    const links = readHandoffLinks();
    const left = handoffMarks({
      ...base,
      links,
      sessionIds: ["claude-1"],
      rows: [picked],
      threads,
    });
    expect(left[0]).toMatchObject({
      role: "left",
      state: "picked",
      otherId: "codex-1",
      otherVendor: "codex",
    });
    const took = handoffMarks({
      ...base,
      vendor: "codex",
      links,
      sessionIds: ["codex-1"],
      rows: [picked],
      threads,
    });
    expect(took[0]).toMatchObject({
      role: "picked",
      at: "2026-12-11T11:00:05Z",
      otherId: "claude-1",
      otherVendor: "claude",
    });
  });

  it("finds a pickup typed by hand by its agent and time", () => {
    const picked = row({
      pickedAt: "2026-12-11T11:00:30Z",
      pickedVendor: "codex",
    });
    const typed = thread({
      id: "codex-9",
      prompts: [{ text: "handoff pick", at: "2026-12-11T11:00:00Z" }],
    });
    const left = handoffMarks({
      ...base,
      sessionIds: ["claude-1"],
      rows: [picked],
      threads: [thread({ id: "claude-1", vendor: "claude" }), typed],
    });
    expect(left[0]?.otherId).toBe("codex-9");

    const took = handoffMarks({
      ...base,
      vendor: "codex",
      sessionIds: ["codex-9"],
      messages: [
        { role: "user", text: "handoff pick", at: "2026-12-11T11:00:00Z" },
      ],
      rows: [picked],
      threads: [thread({ id: "claude-1", vendor: "claude" }), typed],
    });
    expect(took[0]).toMatchObject({ role: "picked", otherId: "claude-1" });
  });

  it("does not take a pickup an hour off, or on another agent, for this one", () => {
    const picked = row({
      pickedAt: "2026-12-11T12:00:00Z",
      pickedVendor: "codex",
    });
    const marks = handoffMarks({
      ...base,
      vendor: "codex",
      sessionIds: ["codex-2"],
      messages: [
        { role: "user", text: "handoff pick", at: "2026-12-11T11:00:00Z" },
      ],
      rows: [picked],
      threads: [],
    });
    expect(marks).toEqual([]);
  });

  it("a pick by id that never loaded is not a pickup", () => {
    const marks = handoffMarks({
      ...base,
      vendor: "codex",
      sessionIds: ["codex-2"],
      messages: [
        { role: "user", text: pickWords(ID), at: "2026-12-11T11:00:00Z" },
      ],
      rows: [row({ cancelledAt: "2026-12-11T10:30:00Z" })],
      threads: [],
    });
    expect(marks).toEqual([]);
  });
});

describe("withHandoffLines", () => {
  const message = (at: string, role: "user" | "agent"): ChatLine => ({
    kind: "message",
    message: { role, text: role, at },
  });

  it("places each handoff by its time, and one after the last line at the foot", () => {
    const [mark] = handoffMarks({
      sessionIds: ["claude-1"],
      vendor: "claude",
      messages: [],
      rows: [row({ createdAt: "2026-12-11T10:00:30Z" })],
      links: [],
      threads: [],
      now: NOW,
    });
    const lines = [
      message("2026-12-11T10:00:00Z", "user"),
      message("2026-12-11T10:00:20Z", "agent"),
      message("2026-12-11T10:05:00Z", "user"),
    ];
    const placed = withHandoffLines(lines, mark ? [mark] : []);
    expect(placed.map((line) => line.kind)).toEqual([
      "message",
      "message",
      "handoff",
      "message",
    ]);
    expect(
      withHandoffLines(lines.slice(0, 2), mark ? [mark] : []).at(-1)?.kind,
    ).toBe("handoff");
  });
});

describe("the New chat page", () => {
  it("knows a folder's project from the chats that ran in it", () => {
    const threads = [thread()];
    expect(originOfFolder("/Users/me/shop", threads)).toBe(
      "https://github.com/acme/shop.git",
    );
    expect(originOfFolder("/Users/me/other", threads)).toBeNull();
    expect(
      originOfFolder("/tmp/x", [
        thread({
          cwd: "/tmp/x",
          originUrl: "https://outside-repos.harbor.invalid",
        }),
      ]),
    ).toBeNull();
  });

  it("offers open handoffs in the project, yours and ones handed to you", () => {
    const open = row({ id: "a1" });
    const older = row({ id: "a2", createdAt: "2026-12-11T09:00:00Z" });
    const toDana = row({ id: "a3", to: { id: "u2", name: "Dana" } });
    const picked = row({ id: "a4", pickedAt: "2026-12-11T11:00:00Z" });
    const elsewhere = row({ id: "a5", repo: "github.com/acme/cart" });
    const fromDana = row({ id: "a6", from: { id: "u2", name: "Dana" } });
    const rows = waitingIn(
      "https://github.com/acme/shop.git",
      [older, open, toDana, picked, elsewhere],
      [fromDana],
      NOW,
    );
    expect(rows.map((each) => each.id)).toEqual(["a1", "a6", "a2"]);
    expect(waitingIn(null, [open], [], NOW)).toEqual([]);
  });

  it("finds the handoff a chat just saved", () => {
    const rows = [
      row({ id: "old", createdAt: "2026-12-11T08:00:00Z" }),
      row({ id: "new", createdAt: "2026-12-11T10:00:01Z" }),
      row({ id: "other", sessionId: "claude-2" }),
    ];
    expect(savedSince(rows, "claude-1", "2026-12-11T10:00:00Z")?.id).toBe(
      "new",
    );
    expect(savedSince(rows, "claude-3", "2026-12-11T10:00:00Z")).toBeNull();
  });
});
