// The key every knowledge-manager screen shares: ⌘Z takes back the last
// decision through the Harbor app. ⌘K is the app shell's
// (`components/km/search-palette.test.tsx`).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ScanState } from "@/components/km/launch-scan";
import { useDecisions } from "@/components/km/session-store";
import { fakeApi } from "@/components/km/test-kit";
import type { HarborBridge } from "@/lib/api/knowledge-contract";

import KnowledgeRoute from "./knowledge";
import KnowledgeManagerLayout from "./layout";
import OverviewRoute from "./setup";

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

/** To fix with the pane open on its first card, as a `?finding=` link opens it. */
function renderShell(path = "/fix?finding=conflict-tests"): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<KnowledgeManagerLayout />}>
            <Route path="/fix" element={<OverviewRoute />} />
            <Route path="/knowledge" element={<KnowledgeRoute />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** The open card's question, in the pane beside Needs you. */
const question = (): string =>
  within(screen.getByRole("region", { name: "Decision" })).getByRole(
    "heading",
    { level: 2 },
  ).textContent ?? "";

beforeEach(() => {
  hoisted.api = fakeApi();
  useDecisions.setState({ done: new Set(), last: null });
  vi.clearAllMocks();
});

afterEach(() => {
  delete window.harbor;
});

describe("knowledge manager ⌘Z", () => {
  it("⌘Z takes the last decision back on the server, and puts the card back", async () => {
    const bridge: HarborBridge = {
      scanNow: vi.fn(async () => {}),
      applyChanges: vi.fn(async () => ({ ok: true })),
      undo: vi.fn(async () => ({ ok: true })),
      openPath: vi.fn(),
    };
    window.harbor = bridge;
    renderShell();
    await screen.findByRole("radiogroup", { name: "Choices" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    // The next card after the disagreement, in the cards' order (`harmRank`).
    await waitFor(
      () => expect(question()).toMatch(/only some of your agents/),
      {
        timeout: 2500,
      },
    );
    expect(useDecisions.getState().done.has("conflict-tests")).toBe(true);

    fireEvent.keyDown(document.body, { key: "z", metaKey: true });
    await waitFor(() =>
      expect(useDecisions.getState().done.has("conflict-tests")).toBe(false),
    );
    expect(
      api().calls.some(
        (c) =>
          c.method === "post" &&
          c.url === "/knowledge/history/h-conflict-tests/undo",
      ),
    ).toBe(true);
    expect(hoisted.toast.success).toHaveBeenCalledWith("Undone: Use vitest", {
      id: "km-decision",
      position: "top-right",
    });
  });

  it("⌘Z on a Harbor-only decision works without the Harbor app", async () => {
    renderShell();
    await screen.findByRole("radiogroup", { name: "Choices" });
    // The broken rule leads the cards, one before the disagreement.
    fireEvent.keyDown(document.body, { key: "k" });
    await waitFor(() => expect(question()).toMatch(/ran npm install 4 times/));
    fireEvent.keyDown(document.body, { key: "Enter" });
    await waitFor(() => expect(useDecisions.getState().done.size).toBe(1));
    fireEvent.keyDown(document.body, { key: "z", metaKey: true });
    await waitFor(() => expect(useDecisions.getState().done.size).toBe(0));
  });

  it("⌘Z on a decision that wrote files, without the Harbor app, says where undo runs and asks nothing of the server", async () => {
    renderShell();
    await screen.findByRole("radiogroup", { name: "Choices" });
    useDecisions.setState({
      done: new Set(["conflict-tests"]),
      last: {
        findingId: "conflict-tests",
        historyId: "h-conflict-tests",
        label: "Use vitest and pnpm",
        wroteFiles: true,
      },
    });
    fireEvent.keyDown(document.body, { key: "z", metaKey: true });
    await waitFor(() =>
      expect(hoisted.toast.error).toHaveBeenCalledWith(
        "Undo runs in the Harbor app",
        expect.anything(),
      ),
    );
    expect(api().calls.some((c) => c.url.endsWith("/undo"))).toBe(false);
    expect(useDecisions.getState().done.has("conflict-tests")).toBe(true);
  });
});

describe("knowledge manager scan", () => {
  it("a scan that finishes while Rules is open fetches the rules again", async () => {
    let tell:
      | ((state: {
          seq: number;
          state: "done";
          agents: Record<string, number>;
        }) => void)
      | null = null;
    const bridge: HarborBridge = {
      scanNow: vi.fn(async () => {}),
      applyChanges: vi.fn(async () => ({ ok: true })),
      undo: vi.fn(async () => ({ ok: true })),
      openPath: vi.fn(),
      onScan: (listener: (state: ScanState) => void) => {
        tell = listener as typeof tell;
        return () => {
          tell = null;
        };
      },
    } as HarborBridge;
    window.harbor = bridge;
    renderShell("/knowledge");
    await waitFor(() => expect(tell).not.toBeNull());
    const reads = (): number =>
      api().calls.filter(
        (c) => c.method === "get" && c.url === "/knowledge/items",
      ).length;
    await waitFor(() => expect(reads()).toBeGreaterThan(0));
    const before = reads();
    tell!({ seq: 2, state: "done", agents: {} });
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });
});
