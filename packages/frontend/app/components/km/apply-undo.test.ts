// The page's half of writing and undoing on this Mac: the Harbor app and the
// server must never part. Made-up data only (the fixtures); no real HOME.
import { createElement, type ReactNode } from "react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Change, HarborBridge } from "@/lib/api/knowledge-contract";

import { applyDecision, saveItemText, useApplyDecision } from "./api";
import { asSentence, needsApp } from "./model";
import { undoHistory } from "./session-store";
import { fakeApi, fixtures } from "./test-kit";

const hoisted = vi.hoisted(() => ({
  api: null as unknown,
  log: [] as string[],
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

type Api = ReturnType<typeof fakeApi>;
const api = (): Api => hoisted.api as Api;

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: Parameters<Api["get"]>) => api().get(...args),
    post: (...args: Parameters<Api["post"]>) => {
      hoisted.log.push(`server ${args[0]}`);
      return api().post(...args);
    },
    patch: (...args: Parameters<Api["patch"]>) => api().patch(...args),
  },
}));
vi.mock("sonner", () => ({ toast: hoisted.toast }));

function installBridge(overrides: Partial<HarborBridge> = {}): HarborBridge {
  const bridge: HarborBridge = {
    scanNow: vi.fn(async () => {}),
    applyChanges: vi.fn(async () => ({ ok: true })),
    undo: vi.fn(async (id: string) => {
      hoisted.log.push(`app undo ${id}`);
      return { ok: true };
    }),
    openPath: vi.fn(),
    ...overrides,
  };
  window.harbor = bridge;
  return bridge;
}

const undoPosts = (): unknown[] =>
  api().calls.filter((c) => c.method === "post" && c.url.endsWith("/undo"));

/** A History entry from the fixtures that put files back on undo. */
function fileEntry(): { id: string } {
  const entry = fixtures
    .views("multi")
    .history.find((h) => h.undo.some(needsApp));
  if (!entry) throw new Error("no file entry in the fixtures");
  return entry;
}

function lastErrorText(): string {
  const call = hoisted.toast.error.mock.calls.at(-1) as
    | [string, { description?: string }]
    | undefined;
  return call ? `${call[0]} ${call[1].description ?? ""}` : "";
}

beforeEach(() => {
  hoisted.api = fakeApi();
  hoisted.log.length = 0;
  vi.clearAllMocks();
});

afterEach(() => {
  delete window.harbor;
});

describe("undoing a change that wrote files", () => {
  it("asks the Harbor app first, and the server only after the app said yes", async () => {
    installBridge();
    const entry = fileEntry();
    await expect(undoHistory(entry.id, true)).resolves.toBe(true);
    expect(hoisted.log).toEqual([
      `app undo ${entry.id}`,
      `server /knowledge/history/${encodeURIComponent(entry.id)}/undo`,
    ]);
  });

  it("asks nothing of the server when the app refuses or the person says no", async () => {
    installBridge({ undo: vi.fn(async () => ({ ok: false })) });
    await expect(undoHistory(fileEntry().id, true)).resolves.toBe(false);
    expect(undoPosts()).toHaveLength(0);
    expect(lastErrorText()).toMatch(/Nothing was undone/);
    expect(lastErrorText()).toMatch(/still in place/);
  });

  it("says plainly that the files are back when the server then fails, and a retry does not touch the files again", async () => {
    const bridge = installBridge();
    const entry = fileEntry();
    const post = api().post;
    let failOnce = true;
    api().post = async (url, body) => {
      if (failOnce && url.endsWith("/undo")) {
        failOnce = false;
        throw new Error("Network Error");
      }
      return post(url, body);
    };
    await expect(undoHistory(entry.id, true)).resolves.toBe(false);
    expect(lastErrorText()).toMatch(/files are back/);
    expect(lastErrorText()).toMatch(/Press Undo in Changes again/);
    expect(lastErrorText()).not.toMatch(/\.\./);

    await expect(undoHistory(entry.id, true)).resolves.toBe(true);
    expect(bridge.undo).toHaveBeenCalledTimes(1);
  });

  it("asks the server once when undo is pressed twice before the first answers", async () => {
    let answer: (value: { ok: boolean }) => void = () => {};
    installBridge({
      undo: vi.fn(
        () =>
          new Promise<{ ok: boolean }>((resolve) => {
            answer = resolve;
          }),
      ),
    });
    const entry = fileEntry();
    const first = undoHistory(entry.id, true);
    await expect(undoHistory(entry.id, true)).resolves.toBe(false);
    answer({ ok: true });
    await expect(first).resolves.toBe(true);
    expect(undoPosts()).toHaveLength(1);
  });

  it("goes straight to the server for a change that wrote nothing on this Mac", async () => {
    const bridge = installBridge();
    await expect(undoHistory("h-harbor-only", false)).resolves.toBe(true);
    expect(bridge.undo).not.toHaveBeenCalled();
    expect(undoPosts()).toHaveLength(1);
  });
});

describe("writing through the Harbor app", () => {
  function fileFinding(): ReturnType<typeof fixtures.findings>[number] {
    const finding = fixtures
      .findings("multi")
      .find((f) => f.options.some((o) => o.changes.some(needsApp)));
    if (!finding) throw new Error("no file finding in the fixtures");
    return finding;
  }

  it("joins the app's reason into one clean sentence, never a double full stop", async () => {
    installBridge({
      applyChanges: vi.fn(async () => ({
        ok: false,
        error: "CLAUDE.md changed since the scan, so Harbor is not certain.",
      })),
    });
    const finding = fileFinding();
    const option = finding.options.find((o) => o.changes.some(needsApp))!;
    const error = await applyDecision(finding, option).catch(
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "The files were not changed. CLAUDE.md changed since the scan, so Harbor is not certain. Nothing else changed in them; try again, or pick another choice.",
    );
  });

  it("tells the server the write failed when the app throws while saving a rule's wording", async () => {
    installBridge({
      applyChanges: vi.fn(async () => {
        throw new Error("IPC gone");
      }),
    });
    const item = fixtures
      .views("multi")
      .items.find((i) => i.source.kind !== "harbor");
    if (!item) throw new Error("no file rule in the fixtures");
    await expect(saveItemText(item, "Use vitest.")).rejects.toThrow(
      /The file was not changed\. The Harbor app stopped answering \(IPC gone\)\. The rule still reads as before/,
    );
    const applied = api().calls.filter((c) =>
      c.url.endsWith("/items/edits/e1/applied"),
    );
    expect(applied).toHaveLength(1);
    expect(applied[0]!.body).toEqual({
      ok: false,
      error: "The Harbor app stopped answering (IPC gone)",
    });
  });
});

describe("a To fix choice written and reported by the Harbor app", () => {
  function fileFinding(): ReturnType<typeof fixtures.findings>[number] {
    const finding = fixtures
      .findings("multi")
      .find((f) => f.options.some((o) => o.changes.some(needsApp)));
    if (!finding) throw new Error("no file finding in the fixtures");
    return finding;
  }
  const appliedPosts = (): unknown[] =>
    api().calls.filter(
      (c) => c.method === "post" && c.url.endsWith("/applied"),
    );

  it("lets the app report, so the page never posts /applied itself", async () => {
    const applyFinding = vi.fn(async () => ({
      ok: true,
      applied: { status: "done" as const, historyId: "h-app" },
    }));
    const bridge = installBridge({ applyFinding });
    const finding = fileFinding();
    const option = finding.options.find((o) => o.changes.some(needsApp))!;
    const outcome = await applyDecision(finding, option);
    expect(applyFinding).toHaveBeenCalledWith(finding.id, expect.any(Array));
    expect(bridge.applyChanges).not.toHaveBeenCalled();
    expect(appliedPosts()).toHaveLength(0);
    expect(outcome).toMatchObject({
      status: "done",
      historyId: "h-app",
      wroteFiles: true,
    });
  });

  it("reports from the page when the app wrote but could not reach Harbor", async () => {
    installBridge({
      applyFinding: vi.fn(async () => ({ ok: true, applied: null })),
    });
    const finding = fileFinding();
    const option = finding.options.find((o) => o.changes.some(needsApp))!;
    await applyDecision(finding, option);
    expect(
      api().calls.filter(
        (c) => c.method === "post" && c.url.endsWith("/applied"),
      ),
    ).toEqual([expect.objectContaining({ body: { ok: true } })]);
  });

  it("shows a Cancel as a Cancel, with nothing posted from the page", async () => {
    installBridge({
      applyFinding: vi.fn(async () => ({
        ok: false,
        error: "You chose Cancel",
        cancelled: true as const,
        applied: { status: "open" as const, historyId: null },
      })),
    });
    const finding = fileFinding();
    const option = finding.options.find((o) => o.changes.some(needsApp))!;
    const error = await applyDecision(finding, option).catch((e: unknown) => e);
    expect((error as Error).name).toBe("CancelledError");
    expect(appliedPosts()).toHaveLength(0);
  });

  it("falls back to the page path on an app too old to answer, where nothing was written", async () => {
    const bridge = installBridge({
      applyFinding: vi.fn(async () => {
        throw new Error(
          "Error invoking remote method 'harbor:apply-finding': Error: No handler registered for 'harbor:apply-finding'",
        );
      }),
    });
    const finding = fileFinding();
    const option = finding.options.find((o) => o.changes.some(needsApp))!;
    await applyDecision(finding, option);
    expect(bridge.applyChanges).toHaveBeenCalledTimes(1);
    expect(appliedPosts()).toHaveLength(1);
  });

  it("posts nothing when the app stops answering mid-way, so a write that landed is not taken back", async () => {
    installBridge({
      applyFinding: vi.fn(async () => {
        throw new Error("IPC gone");
      }),
    });
    const finding = fileFinding();
    const option = finding.options.find((o) => o.changes.some(needsApp))!;
    await expect(applyDecision(finding, option)).rejects.toThrow(
      /The Harbor app stopped answering \(IPC gone\)\. Restart Harbor/,
    );
    expect(appliedPosts()).toHaveLength(0);
  });
});

describe("pressing apply twice", () => {
  it("asks the server once while the first is still in flight", async () => {
    installBridge();
    const client = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }): ReactNode =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useApplyDecision(), { wrapper });
    const finding = fixtures.findings("multi")[0]!;
    const option = finding.options[0]!;
    result.current.mutate({ finding, option });
    result.current.mutate({ finding, option });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const decisions = api().calls.filter((c) => c.url.endsWith("/decision"));
    expect(decisions).toHaveLength(1);

    result.current.mutate({ finding, option });
    await waitFor(() =>
      expect(
        api().calls.filter((c) => c.url.endsWith("/decision")),
      ).toHaveLength(2),
    );
  });
});

describe("needsApp", () => {
  const settingChange: Change = {
    type: "skill-setting",
    path: "/made/up/.claude/settings.json",
    skill: "deploy",
    value: null,
    before: null,
  };

  it("counts files and a skill's setting as the Harbor app's to write", () => {
    expect(needsApp(settingChange)).toBe(true);
    expect(
      needsApp({
        type: "file-delete",
        path: "/made/up/CLAUDE.md",
        before: "x",
      } as Change),
    ).toBe(true);
    expect(needsApp({ type: "none" })).toBe(false);
  });
});

describe("asSentence", () => {
  it("ends a reason with exactly one full stop and a capital", () => {
    expect(asSentence("harbor is not certain.")).toBe("Harbor is not certain.");
    expect(asSentence("no reason ")).toBe("No reason.");
    expect(asSentence("  ")).toBe("");
  });
});
