// QA: the page side of applying and undoing, when the Harbor app or the
// server misbehaves. The two sides (files on the Mac, the server's record)
// must never part: a write the server never hears about, or an undo the
// server records while the files stay changed, is the bug.
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Finding, HarborBridge } from "@/lib/api/knowledge-contract";
import HistoryRoute from "@/routes/app/km/history";

import { applyDecision } from "./api";
import { undoHistory } from "./session-store";
import { fakeApi, fixtures, renderAt } from "./test-kit";

const hoisted = vi.hoisted(() => ({
  api: null as unknown,
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

type Api = ReturnType<typeof fakeApi>;
const api = (): Api => hoisted.api as Api;

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: Parameters<Api["get"]>) => api().get(...args),
    post: (...args: Parameters<Api["post"]>) => api().post(...args),
    patch: (...args: Parameters<Api["patch"]>) => api().patch(...args),
  },
}));
vi.mock("sonner", () => ({ toast: hoisted.toast }));

function installBridge(overrides: Partial<HarborBridge> = {}): HarborBridge {
  const bridge: HarborBridge = {
    scanNow: vi.fn(async () => {}),
    applyChanges: vi.fn(async () => ({ ok: true })),
    undo: vi.fn(async () => ({ ok: true })),
    openPath: vi.fn(),
    ...overrides,
  };
  window.harbor = bridge;
  return bridge;
}

const posts = (): { url: string; body?: unknown }[] =>
  api().calls.filter((c) => c.method === "post");

/** A finding from the fixtures whose suggested option edits a file. */
function fileFinding(): { finding: Finding; optionIndex: number } {
  for (const finding of fixtures.findings("multi")) {
    const optionIndex = finding.options.findIndex((o) =>
      o.changes.some((c) => c.type === "file-edit"),
    );
    if (optionIndex >= 0) return { finding, optionIndex };
  }
  throw new Error("no file-edit finding in the fixtures");
}

beforeEach(() => {
  hoisted.api = fakeApi();
  vi.clearAllMocks();
});

afterEach(() => {
  delete window.harbor;
});

describe("applying a choice when the Harbor app fails", () => {
  it("tells the server the write failed when applyChanges throws, so the Harbor side is taken back", async () => {
    installBridge({
      applyChanges: vi.fn(async () => {
        throw new Error("The Harbor app closed");
      }),
    });
    const { finding, optionIndex } = fileFinding();
    await expect(
      applyDecision(finding, finding.options[optionIndex]!),
    ).rejects.toBeDefined();
    const applied = posts().filter((p) => p.url.endsWith("/applied"));
    expect(applied).toHaveLength(1);
    expect(applied[0]!.body).toEqual(expect.objectContaining({ ok: false }));
  });
});

describe("undo when the Harbor app cannot put the files back", () => {
  it("does not leave the server saying undone while the files still hold Harbor's change", async () => {
    installBridge({ undo: vi.fn(async () => ({ ok: false })) });
    const entry = fixtures
      .views("multi")
      .history.find((h) => h.undo.length > 0);
    expect(entry).toBeDefined();
    const ok = await undoHistory(entry!.id, true);
    expect(ok).toBe(false);
    // Either the server was never asked (the app goes first), or it was told
    // to restore the entry. A lone POST /undo leaves History saying "undone".
    const undos = posts().filter((p) => p.url.endsWith("/undo"));
    expect(undos).toHaveLength(0);
  });

  it("when applyChanges for an undo throws, the page still reports a failure and does not crash", async () => {
    installBridge({
      undo: vi.fn(async () => {
        throw new Error("IPC gone");
      }),
    });
    const entry = fixtures
      .views("multi")
      .history.find((h) => h.undo.length > 0)!;
    await expect(undoHistory(entry.id, true)).resolves.toBe(false);
    expect(hoisted.toast.error).toHaveBeenCalled();
  });
});

describe("History screen", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-12-06T12:00:00Z"),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a double click on Undo asks the server once", async () => {
    installBridge();
    renderAt("/changes", [{ path: "/changes", element: <HistoryRoute /> }]);
    const buttons = await screen.findAllByRole("button", { name: "Undo" });
    fireEvent.click(buttons[0]!);
    fireEvent.click(buttons[0]!);
    await waitFor(() =>
      expect(
        posts().filter((p) => p.url.endsWith("/undo")).length,
      ).toBeGreaterThan(0),
    );
    expect(posts().filter((p) => p.url.endsWith("/undo"))).toHaveLength(1);
  });

  it("without the Harbor app, a file undo asks nothing of the server", async () => {
    renderAt("/changes", [{ path: "/changes", element: <HistoryRoute /> }]);
    // The file undo stays in place, turned off, so a click cannot reach the server.
    const undos = await screen.findAllByRole("button", { name: "Undo" });
    const locked = undos.filter((b) => (b as HTMLButtonElement).disabled);
    expect(locked.length).toBeGreaterThan(0);
    for (const button of locked) fireEvent.click(button);
    expect(posts().filter((p) => p.url.endsWith("/undo"))).toHaveLength(0);
  });

  it("shows an error with a retry when Changes cannot load", async () => {
    const failing = fakeApi();
    const get = failing.get;
    failing.get = async (url: string) => {
      if (url === "/knowledge/history") throw new Error("Network Error");
      return get(url);
    };
    hoisted.api = failing;
    renderAt("/changes", [{ path: "/changes", element: <HistoryRoute /> }]);
    expect(
      await screen.findByRole(
        "button",
        { name: /try again|retry/i },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
  });
});
