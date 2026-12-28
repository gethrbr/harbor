import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  Finding,
  HarborBridge,
  KnowledgeItemView,
} from "@/lib/api/knowledge-contract";

import { MemoryVault, type MemoryVaultProps } from "./memory-vault";
import { buildVaultTree, fileTitleOf } from "./vault-model";

function makeItem(
  over: Partial<KnowledgeItemView> & { id: string; text: string },
): KnowledgeItemView {
  return {
    source: { kind: "claude-md", path: "/Users/dev/sway/CLAUDE.md", line: 1 },
    repoId: "sway",
    loadedBy: ["claude"],
    heading: null,
    writtenAt: "2026-12-20T00:00:00.000Z",
    topic: "Other",
    usedCount: null,
    brokenCount: 0,
    ...over,
  };
}

const SAMPLE_ITEMS: KnowledgeItemView[] = [
  makeItem({
    id: "global-learning",
    text: "Always prefer small focused PRs",
    source: { kind: "harbor", path: "harbor:r1", line: null },
    repoId: null,
    loadedBy: ["claude", "codex", "antigravity"],
    topic: "Workflow",
    usedCount: 7,
  }),
  makeItem({
    id: "sway-claude-1",
    text: "Use pnpm instead of npm in sway",
    source: { kind: "claude-md", path: "/Users/dev/sway/CLAUDE.md", line: 4 },
    repoId: "sway",
    loadedBy: ["claude"],
    topic: "Tooling",
  }),
  makeItem({
    id: "sway-claude-2",
    text: "Run vitest before pushing",
    source: { kind: "claude-md", path: "/Users/dev/sway/CLAUDE.md", line: 12 },
    repoId: "sway",
    loadedBy: ["claude"],
    topic: "Testing",
  }),
  makeItem({
    id: "sway-note-1",
    text: "Marketing copy uses plain Hebrew",
    source: {
      kind: "claude-memory",
      path: "/Users/dev/.claude/projects/-Users-dev-sway/memory/tone.md",
      line: 1,
    },
    repoId: "sway",
    loadedBy: ["claude"],
    topic: "Copy",
  }),
  makeItem({
    id: "web-agents-1",
    text: "Never commit .env files",
    source: {
      kind: "agents-md",
      path: "/Users/dev/web/.cursor/rules/security.mdc",
      line: 2,
    },
    repoId: "web",
    loadedBy: ["codex", "cursor"],
    topic: "Security",
  }),
];

const CONFLICT_FINDING: Finding = {
  id: "f-conflict",
  kind: "conflict",
  repoId: "sway",
  short: "Two rules disagree",
  question: "Which package manager?",
  why: "Conflicting rules",
  evidence: [
    {
      text: "Use pnpm instead of npm in sway",
      path: "/Users/dev/sway/CLAUDE.md",
      line: 4,
      loadedBy: ["claude"],
    },
    {
      text: "Use yarn in sway",
      path: "/Users/dev/sway/AGENTS.md",
      line: 1,
      loadedBy: ["codex"],
    },
  ],
  proof: null,
  thinker: null,
  options: [],
  status: "open",
};

const REPO_NAMES = new Map([
  ["sway", "sway"],
  ["web", "web"],
]);

function renderVault(over: Partial<MemoryVaultProps> = {}) {
  const props: MemoryVaultProps = {
    items: SAMPLE_ITEMS,
    findings: [CONFLICT_FINDING],
    repoNames: REPO_NAMES,
    solo: false,
    pickedRepo: null,
    preferredKind: null,
    selectedId: null,
    busy: false,
    canDelete: () => true,
    onSelectItem: vi.fn(),
    onEditItem: vi.fn(),
    onAddRule: vi.fn(),
    onDeleteItem: vi.fn(),
    onOpenGraph: vi.fn(),
    ...over,
  };
  return {
    props,
    ...render(
      <MemoryRouter>
        <MemoryVault {...props} />
      </MemoryRouter>,
    ),
  };
}

afterEach(() => {
  delete window.harbor;
});

describe("vault-model", () => {
  it("shortens disk paths while preserving dot-folder rule paths", () => {
    expect(fileTitleOf("/Users/dev/sway/CLAUDE.md")).toBe("CLAUDE.md");
    expect(fileTitleOf("/Users/dev/web/.cursor/rules/security.mdc")).toBe(
      ".cursor/rules/security.mdc",
    );
    expect(
      fileTitleOf("/Users/dev/sway/docs/CLAUDE.md", "/Users/dev/sway"),
    ).toBe("docs/CLAUDE.md");
  });

  it("groups items into Global + sorted project folders and counts problems", () => {
    const { folders } = buildVaultTree({
      items: SAMPLE_ITEMS,
      findings: [CONFLICT_FINDING],
      repoNames: REPO_NAMES,
    });
    expect(folders.map((f) => f.label)).toEqual(["Global", "sway", "web"]);
    expect(folders[0]?.docs.map((d) => d.title)).toEqual(["Learnings"]);
    expect(folders[1]?.docs.map((d) => d.title)).toEqual([
      "CLAUDE.md",
      "tone.md",
    ]);
    expect(folders[1]?.docs[0]?.problemCount).toBe(1);
  });

  it("puts the picked project first and hides unrelated projects", () => {
    const { folders } = buildVaultTree({
      items: SAMPLE_ITEMS,
      findings: [],
      repoNames: REPO_NAMES,
      pickedRepo: "web",
    });
    expect(folders.map((f) => f.label)).toEqual(["web", "Global"]);
  });
});

describe("MemoryVault", () => {
  it("renders Obsidian-style folder explorer and switches documents cleanly", () => {
    renderVault();
    const explorer = screen.getByRole("complementary", {
      name: "Vault explorer",
    });
    expect(within(explorer).getByText("Global")).toBeInTheDocument();
    expect(within(explorer).getByText("sway")).toBeInTheDocument();
    expect(within(explorer).getByText("web")).toBeInTheDocument();

    // Opens on the first document (Global / Learnings).
    expect(
      screen.getByText("Always prefer small focused PRs"),
    ).toBeInTheDocument();
    expect(screen.getByText("Used 7×")).toBeInTheDocument();

    // Clicking CLAUDE.md in sway opens its rules and shows the conflict badge.
    fireEvent.click(
      within(explorer).getByRole("button", { name: /CLAUDE\.md/ }),
    );
    expect(
      screen.getByText("Use pnpm instead of npm in sway"),
    ).toBeInTheDocument();
    expect(screen.getByText("Run vitest before pushing")).toBeInTheDocument();
    expect(screen.getByText("disagrees with Codex")).toBeInTheDocument();
  });

  it("filters folders and entries live via search", () => {
    renderVault();
    const input = screen.getByRole("searchbox", { name: "Search vault" });
    fireEvent.change(input, { target: { value: "vitest" } });

    const explorer = screen.getByRole("complementary", {
      name: "Vault explorer",
    });
    expect(within(explorer).queryByText("web")).toBeNull();
    expect(within(explorer).getByText("sway")).toBeInTheDocument();
    expect(screen.getByText("Run vitest before pushing")).toBeInTheDocument();
    expect(screen.queryByText("Use pnpm instead of npm in sway")).toBeNull();
  });

  it("triggers select, edit, delete, add rule, open graph, and desktop openPath", () => {
    const openPath = vi.fn();
    window.harbor = {
      scanNow: vi.fn(async () => {}),
      applyChanges: vi.fn(async () => ({ ok: true })),
      undo: vi.fn(async () => ({ ok: true })),
      openPath,
    } satisfies HarborBridge;

    const { props } = renderVault({ preferredKind: "rules" });

    // Preferred kind "rules" lands directly on CLAUDE.md.
    expect(
      screen.getByText("Use pnpm instead of npm in sway"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByText("Use pnpm instead of npm in sway"));
    expect(props.onSelectItem).toHaveBeenCalledWith(SAMPLE_ITEMS[1]);

    const editButtons = screen.getAllByRole("button", { name: "Edit rule" });
    fireEvent.click(editButtons[0]!);
    expect(props.onEditItem).toHaveBeenCalledWith(SAMPLE_ITEMS[1]);

    const deleteButtons = screen.getAllByRole("button", {
      name: "Delete rule",
    });
    fireEvent.click(deleteButtons[0]!);
    expect(props.onDeleteItem).toHaveBeenCalledWith(SAMPLE_ITEMS[1]);

    fireEvent.click(screen.getByRole("button", { name: "Open file" }));
    expect(openPath).toHaveBeenCalledWith("/Users/dev/sway/CLAUDE.md");

    fireEvent.click(screen.getByRole("button", { name: "Graph" }));
    expect(props.onOpenGraph).toHaveBeenCalledWith("sway");

    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    expect(props.onAddRule).toHaveBeenCalledWith({
      repoId: "sway",
      where: "file",
      initialText: "",
    });
  });

  it("allows switching documents while a rule is selected", () => {
    renderVault({ selectedId: "global-learning" });
    const explorer = screen.getByRole("complementary", {
      name: "Vault explorer",
    });
    expect(
      screen.getByText("Always prefer small focused PRs"),
    ).toBeInTheDocument();

    fireEvent.click(
      within(explorer).getByRole("button", { name: /CLAUDE\.md/ }),
    );
    expect(
      screen.getByText("Use pnpm instead of npm in sway"),
    ).toBeInTheDocument();
  });

  it("renders a clean empty state when no items exist", () => {
    const { props } = renderVault({ items: [], findings: [] });
    expect(screen.getByText("Your memory vault is empty")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New rule" }));
    expect(props.onAddRule).toHaveBeenCalledWith({
      repoId: null,
      where: "harbor",
      initialText: "",
    });
  });
});
