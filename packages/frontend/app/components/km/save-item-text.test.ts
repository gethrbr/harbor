// One Save of a rule written in several places is one change: one request
// naming every copy, one question from the Harbor app showing every file,
// one report, and so one entry in History with one Undo.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  HarborBridge,
  KnowledgeItemView,
} from "@/lib/api/knowledge-contract";

import { CancelledError, saveItemText } from "./api";

const hoisted = vi.hoisted(() => ({
  patch: vi.fn(),
  post: vi.fn(),
}));

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: vi.fn(),
    patch: (...args: unknown[]) => hoisted.patch(...args),
    post: (...args: unknown[]) => hoisted.post(...args),
    delete: vi.fn(),
  },
}));

function rule(id: string, path: string): KnowledgeItemView {
  return {
    id,
    text: "Use vitest, never jest.",
    source: { kind: "claude-md", path, line: 3 },
    repoId: "shop-web",
    loadedBy: ["claude"],
    heading: null,
    writtenAt: null,
    topic: "Testing",
    usedCount: null,
    brokenCount: 0,
  };
}

const CLAUDE = rule("a", "/w/shop-web/CLAUDE.md");
const CURSOR = rule("b", "/w/shop-web/.cursor/rules/style.mdc");
const HARBOR: KnowledgeItemView = {
  ...rule("h", "harbor://conventions/c1"),
  source: { kind: "harbor", path: "harbor://conventions/c1", line: null },
};

const twoFiles = [
  {
    type: "file-edit",
    path: CLAUDE.source.path,
    before: "- Use vitest, never jest.\n",
    after: "- Use vitest only.\n",
  },
  {
    type: "file-edit",
    path: CURSOR.source.path,
    before: "- Use vitest, never jest.\n",
    after: "- Use vitest only.\n",
  },
];

function bridge(over: Partial<HarborBridge> = {}): HarborBridge {
  const fake: HarborBridge = {
    scanNow: vi.fn(async () => {}),
    applyChanges: vi.fn(async () => ({ ok: true })),
    undo: vi.fn(async () => ({ ok: true })),
    openPath: vi.fn(),
    ...over,
  };
  window.harbor = fake;
  return fake;
}

describe("saveItemText with the rule's other copies", () => {
  beforeEach(() => {
    hoisted.patch.mockReset();
    hoisted.post.mockReset();
  });
  afterEach(() => {
    delete window.harbor;
  });

  it("sends one request naming every copy, asks the app once with every file, and reports once", async () => {
    const app = bridge();
    hoisted.patch.mockResolvedValue({
      data: { changes: twoFiles, historyId: null, editId: "e1" },
    });
    hoisted.post.mockResolvedValue({ data: { historyId: "h1" } });

    const saved = await saveItemText(CLAUDE, "Use vitest only.", [CURSOR]);

    expect(saved).toEqual({ historyId: "h1" });
    expect(hoisted.patch).toHaveBeenCalledTimes(1);
    expect(hoisted.patch).toHaveBeenCalledWith("/knowledge/items/a", {
      text: "Use vitest only.",
      alsoIds: ["b"],
    });
    expect(app.applyChanges).toHaveBeenCalledTimes(1);
    expect(app.applyChanges).toHaveBeenCalledWith(twoFiles);
    expect(hoisted.post).toHaveBeenCalledTimes(1);
    expect(hoisted.post).toHaveBeenCalledWith(
      "/knowledge/items/edits/e1/applied",
      { ok: true },
    );
  });

  it("a Cancel on the one question writes no file and reports one not-written", async () => {
    bridge({
      applyChanges: vi.fn(async () => ({
        ok: false,
        cancelled: true as const,
        error: "Cancelled",
      })),
    });
    hoisted.patch.mockResolvedValue({
      data: { changes: twoFiles, historyId: null, editId: "e1" },
    });
    hoisted.post.mockResolvedValue({ data: { historyId: null } });

    await expect(
      saveItemText(CLAUDE, "Use vitest only.", [CURSOR]),
    ).rejects.toBeInstanceOf(CancelledError);
    expect(hoisted.post).toHaveBeenCalledTimes(1);
    expect(hoisted.post).toHaveBeenCalledWith(
      "/knowledge/items/edits/e1/applied",
      { ok: false, error: "Cancelled" },
    );
  });

  it("a read-only file says why and how, from home, and never 'try again'", async () => {
    bridge({
      applyChanges: vi.fn(async () => ({
        ok: false,
        error:
          "/Users/dev/code/shop-web/CLAUDE.md is read-only, so Harbor will not change it. Make it writable (chmod u+w) if you want Harbor to edit it.",
      })),
    });
    hoisted.patch.mockResolvedValue({
      data: { changes: twoFiles, historyId: null, editId: "e1" },
    });
    hoisted.post.mockResolvedValue({ data: { historyId: null } });

    const error = await saveItemText(CLAUDE, "Use vitest only.").catch(
      (e: unknown) => e,
    );
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("~/code/shop-web/CLAUDE.md is read-only");
    expect(message).not.toContain("/Users/dev");
    expect(message).not.toMatch(/try again/i);
  });

  it("one copy alone sends no alsoIds, as before", async () => {
    bridge();
    hoisted.patch.mockResolvedValue({
      data: { changes: [twoFiles[0]], historyId: null, editId: "e1" },
    });
    hoisted.post.mockResolvedValue({ data: { historyId: "h1" } });
    await saveItemText(CLAUDE, "Use vitest only.");
    expect(hoisted.patch).toHaveBeenCalledWith("/knowledge/items/a", {
      text: "Use vitest only.",
    });
  });

  it("a Harbor rule with a copy in a file still needs the app, and asks nothing of the server without it", async () => {
    await expect(
      saveItemText(HARBOR, "Use vitest only.", [CLAUDE]),
    ).rejects.toThrow(/Harbor desktop app/);
    expect(hoisted.patch).not.toHaveBeenCalled();
  });

  it("Harbor rules alone are saved by the server, with no question for the app", async () => {
    const app = bridge();
    hoisted.patch.mockResolvedValue({
      data: { changes: [], historyId: "h9", editId: null },
    });
    const saved = await saveItemText(HARBOR, "Use vitest only.", [
      { ...HARBOR, id: "h2" },
    ]);
    expect(saved).toEqual({ historyId: "h9" });
    expect(app.applyChanges).not.toHaveBeenCalled();
    expect(hoisted.post).not.toHaveBeenCalled();
  });
});

describe("two saves in a row", () => {
  beforeEach(() => {
    hoisted.patch.mockReset();
    hoisted.post.mockReset();
  });
  afterEach(() => {
    delete window.harbor;
  });

  // CI, 2026-12-09: a second rule of the same CLAUDE.md saved about a second
  // after the first was written was built by Harbor from the file text before
  // the first save's report landed, so the app refused it as out of date.
  it("the second asks Harbor only after the first has reported, so it is built on the first's text", async () => {
    bridge();
    const order: string[] = [];
    let reportFirst: () => void = () => {};
    hoisted.patch.mockImplementation(async (url: string) => {
      order.push(`patch ${url}`);
      return {
        data: {
          changes: twoFiles.slice(0, 1),
          historyId: null,
          editId: url.split("/").pop(),
        },
      };
    });
    hoisted.post.mockImplementation(async (url: string) => {
      order.push(`report ${url}`);
      if (order.length === 2) {
        await new Promise<void>((resolve) => {
          reportFirst = resolve;
        });
      }
      return { data: { historyId: url } };
    });

    const first = saveItemText(CLAUDE, "Use vitest only.");
    const second = saveItemText(CURSOR, "Use vitest only.");
    await vi.waitFor(() => expect(order).toHaveLength(2));
    // The first is still reporting: the second has not asked Harbor yet.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual([
      "patch /knowledge/items/a",
      "report /knowledge/items/edits/a/applied",
    ]);
    reportFirst();
    await Promise.all([first, second]);
    expect(order).toEqual([
      "patch /knowledge/items/a",
      "report /knowledge/items/edits/a/applied",
      "patch /knowledge/items/b",
      "report /knowledge/items/edits/b/applied",
    ]);
  });

  it("a first save that fails does not stop the next one", async () => {
    bridge();
    hoisted.patch
      .mockRejectedValueOnce(new Error("Harbor did not answer"))
      .mockResolvedValueOnce({
        data: { changes: twoFiles.slice(0, 1), historyId: null, editId: "e2" },
      });
    hoisted.post.mockResolvedValue({ data: { historyId: "h2" } });
    const first = saveItemText(CLAUDE, "Use vitest only.");
    const second = saveItemText(CURSOR, "Use vitest only.");
    await expect(first).rejects.toThrow("Harbor did not answer");
    await expect(second).resolves.toEqual({ historyId: "h2" });
  });
});
