import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Guardrail } from "@/lib/api/guardrails";
import {
  disputeBody,
  disputeReason,
  guardrailOfRule,
} from "@/lib/api/rule-actions";
import type { Workspace } from "@/lib/types/interfaces";
import { useWorkspaceStore } from "@/stores/workspaces";

import { openPathOf, RuleMenu } from "./rule-menu";

const { get, post, patch, del, toast } = vi.hoisted(() => {
  const success = vi.fn();
  const error = vi.fn();
  return {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    del: vi.fn(),
    toast: { success, error },
  };
});

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: unknown[]) => get(...args),
    post: (...args: unknown[]) => post(...args),
    patch: (...args: unknown[]) => patch(...args),
    delete: (...args: unknown[]) => del(...args),
  },
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/components/km/api", () => ({
  useKnowledgeItems: () => ({
    data: [
      {
        id: "item-c1",
        text: "Never force push",
        source: { kind: "harbor", path: "harbor:c1", line: null },
        repoId: "r1",
        loadedBy: [],
        heading: null,
        writtenAt: null,
      },
    ],
  }),
}));

const WS = "ws1";

function guardrail(over: Partial<Guardrail> = {}): Guardrail {
  return {
    id: "g1",
    conventionId: "c1",
    matcher: { id: "git-force-push" },
    ...over,
  } as Guardrail;
}

function show(rule: Parameters<typeof RuleMenu>[0]["rule"]): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RuleMenu rule={rule} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function openMenu(): void {
  fireEvent.pointerDown(screen.getByRole("button", { name: "Rule actions" }), {
    button: 0,
    ctrlKey: false,
  });
}

beforeEach(() => {
  useWorkspaceStore.setState({ activeWorkspace: { id: WS } as Workspace });
  get.mockImplementation((url: string) =>
    url.endsWith("/context/guardrails")
      ? Promise.resolve({ data: { success: true, data: [guardrail()] } })
      : Promise.resolve({ data: { success: true, data: [] } }),
  );
  post.mockResolvedValue({ data: { success: true, data: { id: "d1" } } });
  patch.mockResolvedValue({ data: { success: true, data: { id: "c1" } } });
  del.mockResolvedValue({ data: { success: true, data: { id: "c1" } } });
});

afterEach(() => {
  vi.clearAllMocks();
  useWorkspaceStore.setState({ activeWorkspace: null });
});

describe("rule actions, pure", () => {
  it("finds the guardrail made from a rule, or none", () => {
    expect(guardrailOfRule([guardrail()], "c1")?.id).toBe("g1");
    expect(guardrailOfRule([guardrail()], "c2")).toBeNull();
    expect(guardrailOfRule(undefined, "c1")).toBeNull();
  });

  it("files the dispute as `harbor dispute` does, with what kind it is", () => {
    expect(
      disputeBody(guardrail(), "out-of-date", "  moved  to\nship "),
    ).toEqual({
      candidateKey: "git-force-push",
      guardrailId: "g1",
      reason: "Out of date: moved to ship",
    });
    expect(disputeReason("wrong", "x".repeat(600))).toHaveLength(500);
  });

  it("opens the rule on Knowledge when the page holds it, else its own sheet", () => {
    const items = new Map([["harbor:c1", "item-c1"]]);
    expect(openPathOf({ conventionId: "c1" }, items)).toContain("item=item-c1");
    expect(openPathOf({ conventionId: "c9" }, items)).toBe("/library?edit=c9");
    expect(openPathOf({ conventionId: null, itemId: "f1" }, items)).toContain(
      "item=f1",
    );
    expect(openPathOf({ conventionId: null }, items)).toBeNull();
  });
});

describe("RuleMenu", () => {
  it("offers every action on a Harbor rule with a guardrail", async () => {
    show({ conventionId: "c1", text: "Never force push" });
    openMenu();
    for (const name of ["Open", "Edit...", "Turn off everywhere"]) {
      expect(await screen.findByRole("menuitem", { name })).toBeTruthy();
    }
    expect(
      await screen.findByRole("menuitem", { name: "Wrong here..." }),
    ).toBeTruthy();
    expect(
      screen.getByRole("menuitem", { name: "Out of date..." }),
    ).toBeTruthy();
  });

  it("only opens a rule in a file", async () => {
    show({ conventionId: null, text: "Run the tests", itemId: "f1" });
    openMenu();
    expect(await screen.findByRole("menuitem", { name: "Open" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Edit..." })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Turn off/ })).toBeNull();
  });

  it("leaves out Wrong here on a rule no guardrail was made from", async () => {
    get.mockResolvedValue({ data: { success: true, data: [] } });
    show({ conventionId: "c2", text: "Use pnpm" });
    openMenu();
    expect(
      await screen.findByRole("menuitem", { name: "Edit..." }),
    ).toBeTruthy();
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(
      screen.queryByRole("menuitem", { name: "Wrong here..." }),
    ).toBeNull();
  });

  it("saves new words through the rule's own route", async () => {
    show({ conventionId: "c1", text: "Never force push" });
    openMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit..." }));
    const box = await screen.findByRole("textbox", { name: "Rule" });
    fireEvent.change(box, { target: { value: "Never force push to master" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        `/workspaces/${WS}/context/conventions/c1`,
        { body: "Never force push to master" },
      ),
    );
  });

  it("files Wrong here with the reason against the rule's guardrail", async () => {
    show({ conventionId: "c1", text: "Never force push" });
    openMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Wrong here..." }),
    );
    const box = await screen.findByRole("textbox", { name: "Why" });
    const send = screen.getByRole("button", { name: "Send" });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(box, {
      target: { value: "The release branch allows it" },
    });
    fireEvent.click(send);
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        `/workspaces/${WS}/context/guardrails/disputes`,
        {
          candidateKey: "git-force-push",
          guardrailId: "g1",
          reason: "Wrong here: The release branch allows it",
        },
      ),
    );
  });

  it("turns the rule off, and Undo turns it back on", async () => {
    show({ conventionId: "c1", text: "Never force push" });
    openMenu();
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Turn off everywhere" }),
    );
    await waitFor(() =>
      expect(del).toHaveBeenCalledWith(
        `/workspaces/${WS}/context/conventions/c1`,
      ),
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    const options = toast.success.mock.calls[0]?.[1] as {
      action: { onClick: () => void };
    };
    options.action.onClick();
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        `/workspaces/${WS}/context/conventions/c1`,
        { status: "ACTIVE" },
      ),
    );
  });
});
