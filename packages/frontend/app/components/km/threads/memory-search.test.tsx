import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KnowledgeItem } from "@/lib/api/knowledge-contract";
import type { RecallPreview } from "@/lib/api/recall-preview";
import type { Workspace } from "@/lib/types/interfaces";
import { useWorkspaceStore } from "@/stores/workspaces";

import {
  harborCommand,
  menuQuery,
  recallEmpty,
  recallItems,
} from "./composer-help";
import {
  hitReference,
  howToHits,
  type MemoryHit,
  mergeHits,
  recallHits,
  wordHits,
} from "./memory-search";
import { MemorySearchField, MemorySearchResults } from "./memory-search-panel";
import type { AgentThread } from "./model";
import { INSERT_EVENT } from "./scripts-model";

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@/lib/api/axios", () => ({
  default: { post: (...args: unknown[]) => post(...args) },
}));

function item(
  id: string,
  text: string,
  repoId: string | null = "r1",
): KnowledgeItem {
  return {
    id,
    text,
    source: { kind: "harbor", path: `harbor:conv-${id}`, line: null },
    repoId,
    loadedBy: [],
    heading: null,
    writtenAt: null,
  };
}

const ITEMS = [
  item("pnpm", "Use pnpm, never npm, to install packages"),
  item("deploy", "Deploy only from master"),
];

vi.mock("@/components/km/api", () => ({
  useSummary: () => ({ data: { repos: [{ id: "r1", name: "harbor" }] } }),
  useKnowledgeItems: () => ({ data: ITEMS }),
}));
vi.mock("./work-here", async (original) => ({
  ...(await original<typeof import("./work-here")>()),
  useHowTosHere: () => [
    {
      id: "h1",
      title: "Release the CLI",
      whenToUse: "When a version goes to npm",
    },
  ],
}));

function answer(
  rules: Partial<RecallPreview["rules"][number]>[],
  lowSignal = false,
): RecallPreview {
  return {
    rules: rules.map((rule) => ({
      id: "x",
      title: "",
      text: "",
      kind: "CONVENTION",
      scope: "project",
      alwaysOn: false,
      ...rule,
    })),
    total: rules.length,
    lowSignal,
  };
}

describe("search hits, pure", () => {
  it("names a hit in a short line the message can carry", () => {
    expect(hitReference("rule", " Use  pnpm ")).toBe('Harbor rule: "Use pnpm"');
    expect(hitReference("howto", "Release the CLI")).toBe(
      'Harbor how-to: "Release the CLI"',
    );
  });

  it("keeps a standing rule only when it shares a word with the search", () => {
    const hits = recallHits(
      answer([
        { id: "conv-pnpm", text: "Use pnpm, never npm" },
        { id: "a1", text: "Write in plain words", alwaysOn: true },
        { id: "a2", text: "Never npm publish by hand", alwaysOn: true },
      ]),
      ITEMS,
      "harbor",
      "npm packages",
    );
    expect(hits.map((hit) => hit.conventionId)).toEqual(["conv-pnpm", "a2"]);
    // The one the page holds opens on Knowledge; the other on its own sheet.
    expect(hits[0]?.href).toContain("item=pnpm");
    expect(hits[1]?.href).toBe("/library?edit=a2");
    expect(hits[0]?.where).toBe("Rule for harbor");
    expect(JSON.stringify(hits)).not.toMatch(/score/i);
  });

  it("matches by shared words when the recall cannot, with each rule's id", () => {
    const hits = wordHits(ITEMS, "r1", "harbor", "deploy master");
    expect(hits.map((hit) => hit.conventionId)).toEqual(["conv-deploy"]);
  });

  it("finds how-tos by their title or when-line", () => {
    const howTos = [
      {
        id: "h1",
        title: "Release the CLI",
        whenToUse: "When a version goes to npm",
      },
      { id: "h2", title: "Rotate keys", whenToUse: "Every quarter" },
    ];
    expect(howToHits(howTos, "npm").map((hit) => hit.key)).toEqual([
      "howto:h1",
    ]);
    expect(howToHits(howTos, "npm")[0]?.href).toBe("/knowledge/how-tos/h1");
  });
});

describe("/recall in the box", () => {
  it("opens the search menu after /recall or /memory and a space", () => {
    expect(menuQuery("/recall npm", 11)).toEqual({
      kind: "recall",
      query: "npm",
    });
    expect(menuQuery("/memory ", 8)).toEqual({ kind: "recall", query: "" });
    expect(menuQuery("/recall", 7)).toEqual({ kind: "slash", query: "recall" });
  });

  it("is Harbor's own command, never sent to the agent", () => {
    expect(harborCommand("/recall npm rules")).toEqual({
      kind: "recall",
      text: "npm rules",
    });
    expect(harborCommand("/memory")).toEqual({ kind: "recall", text: "" });
  });

  it("puts rules holding the typed words first, then new recall picks", () => {
    const rule = (key: string, conventionId: string | null): MemoryHit => ({
      key,
      kind: "rule",
      conventionId,
      text: key,
      where: "Rule for harbor",
      href: "/library",
      reference: key,
    });
    const byWord = [rule("rule:item-zoho", "c-zoho")];
    const byMeaning = [
      rule("rule:c-leads", "c-leads"),
      rule("rule:c-zoho", "c-zoho"),
    ];
    expect(mergeHits(byWord, byMeaning).map((hit) => hit.key)).toEqual([
      "rule:item-zoho",
      "rule:c-leads",
    ]);
  });

  it("lists each hit with the line it adds and where Open goes", () => {
    const hit: MemoryHit = {
      key: "rule:c1",
      kind: "rule",
      conventionId: "c1",
      text: "Use pnpm",
      where: "Rule for harbor",
      href: "/library?edit=c1",
      reference: 'Harbor rule: "Use pnpm"',
    };
    expect(recallItems([hit])).toEqual([
      {
        key: "rule:c1",
        label: "Use pnpm",
        hint: "Rule for harbor",
        kind: "recall",
        insert: 'Harbor rule: "Use pnpm"',
        href: "/library?edit=c1",
      },
    ]);
    expect(recallEmpty({ state: "ready", hits: [] })).toBe(
      "Nothing in Harbor's memory matches those words.",
    );
  });
});

const THREAD = {
  id: "t1",
  vendor: "claude",
  cwd: "/Users/me/harbor",
  repo: "harbor",
} as AgentThread;

function showField(): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <MemorySearchField thread={THREAD} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("the Memory panel's search", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({ activeWorkspace: { id: "ws1" } as Workspace });
    post.mockResolvedValue({
      data: {
        success: true,
        data: answer([{ id: "conv-pnpm", text: "Use pnpm, never npm" }]),
      },
    });
  });
  afterEach(() => {
    vi.clearAllMocks();
    useWorkspaceStore.setState({ activeWorkspace: null });
  });

  it("asks Harbor's recall as an agent's prompt does, and adds a hit to the chat's box", async () => {
    showField();
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search Harbor's memory" }),
      {
        target: { value: "npm" },
      },
    );
    // The folder's rule holding the word comes first, and the recall's copy
    // of the same rule is not listed again.
    expect(
      await screen.findByText("Use pnpm, never npm, to install packages"),
    ).toBeTruthy();
    expect(screen.queryByText("Use pnpm, never npm")).toBeNull();
    expect(post).toHaveBeenCalledWith(
      "/workspaces/ws1/context/recall-preview",
      { taskContext: "npm", agent: "claude", repoId: "r1" },
      expect.anything(),
    );
    // The how-to that shares the word comes after the rules.
    expect(screen.getByText("Release the CLI")).toBeTruthy();
    const inserted: string[] = [];
    const listen = (event: Event): void => {
      inserted.push((event as CustomEvent<{ text: string }>).detail.text);
      event.preventDefault();
    };
    window.addEventListener(INSERT_EVENT, listen);
    fireEvent.click(
      screen.getAllByRole("button", { name: "Add to message" })[0]!,
    );
    window.removeEventListener(INSERT_EVENT, listen);
    expect(inserted).toEqual([
      'Harbor rule: "Use pnpm, never npm, to install packages"',
    ]);
    expect(screen.getByText("Added to your message.")).toBeTruthy();
    expect(
      screen
        .getByRole("link", {
          name: "Open Use pnpm, never npm, to install packages",
        })
        .getAttribute("href"),
    ).toContain("item=pnpm");
  });

  it("falls back to shared words when the words are too thin to rank", async () => {
    post.mockResolvedValue({
      data: { success: true, data: answer([], true) },
    });
    showField();
    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "deploy" },
    });
    await waitFor(() =>
      expect(screen.getByText("Deploy only from master")).toBeTruthy(),
    );
  });

  it("says when nothing matches", () => {
    render(
      <MemoryRouter>
        <MemorySearchResults
          search={{ state: "ready", hits: [] }}
          onAdd={() => undefined}
        />
      </MemoryRouter>,
    );
    expect(
      screen.getByText("Nothing in Harbor's memory matches those words."),
    ).toBeTruthy();
  });
});
