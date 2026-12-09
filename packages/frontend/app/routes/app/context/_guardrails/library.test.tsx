import { fireEvent, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SEARCH_FIELD } from "@/components/km/page-frame";
import { renderAt } from "@/components/km/test-kit";
import type {
  Guardrail,
  LibraryEntry,
  SuggestionList,
} from "@/lib/api/guardrails";

import { GuardrailLibrary } from "./library";
import { GuardrailsTable } from "../guardrails";

const hoisted = vi.hoisted(() => ({
  add: vi.fn(async () => ({ created: [] })),
}));

const ENTRIES: LibraryEntry[] = [
  {
    id: "git-push-force",
    command: "git push --force",
    why: "This overwrites the remote branch.",
    severity: "irreversible",
    shelf: "git",
    tools: [],
    remedy: null,
  },
  {
    id: "git-reset-hard",
    command: "git reset --hard",
    why: "This discards every uncommitted change.",
    severity: "irreversible",
    shelf: "git",
    tools: [],
    remedy: null,
  },
];

vi.mock("@/lib/api/guardrails", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/guardrails")>()),
  useGuardrailLibrary: () => ({
    data: ENTRIES,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useAddGuardrail: () => ({ mutateAsync: hoisted.add }),
  useSetGuardrailMode: () => ({ mutate: vi.fn() }),
  useGuardrailDraftsAvailable: () => false,
}));

vi.mock("@/components/km/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/km/api")>()),
  useApplyDecision: () => ({ mutateAsync: vi.fn() }),
}));

vi.mock("./stopped-agents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./stopped-agents")>()),
  useStoppedAgents: () => null,
}));

function openLibrary(guardrails: Guardrail[] = []): void {
  renderAt("/guardrails", [
    {
      path: "/guardrails",
      element: (
        <GuardrailLibrary
          guardrails={guardrails}
          feed={{ data: undefined, reading: false, failed: false }}
        />
      ),
    },
  ]);
}

describe("The guardrail library", () => {
  beforeEach(() => hoisted.add.mockClear());

  it("is read as a table: each row says whether it is on, and an off row turns on from the row", async () => {
    openLibrary();
    // The pane's Add is not drawn until a row is opened.
    expect(screen.queryByRole("button", { name: /^Add / })).toBeNull();
    const row = screen
      .getByRole("button", { name: "Details for git push --force" })
      .closest("li");
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).getByText("Off")).toBeInTheDocument();
    // Turn on is the pane's Add, on the row: the same call, and no pane.
    const turnOn = within(row as HTMLElement).getByRole("button", {
      name: "Turn on git push --force",
    });
    expect(turnOn).toHaveTextContent(/^Turn on$/);
    fireEvent.click(turnOn);
    expect(hoisted.add).toHaveBeenCalledTimes(1);
    expect(hoisted.add).toHaveBeenCalledWith(
      expect.objectContaining({ command: "git push --force" }),
    );
    expect(screen.queryByRole("complementary")).toBeNull();
    // Flush the add's promise, so its state lands inside the test.
    await screen.findByRole("button", { name: "Turn on git push --force" });
  });

  it("the search is a bordered field, with the Category filter right after it", () => {
    openLibrary();
    const field = screen.getByLabelText("Search commands").parentElement;
    expect(field).toHaveClass(...SEARCH_FIELD.split(" "));
    expect(field?.nextElementSibling).toHaveTextContent("Category");
  });

  it("opens a command in a pane beside the table, where Add is, and Esc closes it", () => {
    openLibrary();
    fireEvent.click(
      screen.getByRole("button", { name: "Details for git push --force" }),
    );
    const pane = screen.getByRole("complementary", {
      name: "git push --force",
    });
    // The table stays: another row is still there to open.
    expect(
      screen.getByRole("button", { name: "Details for git reset --hard" }),
    ).toBeInTheDocument();
    fireEvent.click(
      within(pane).getByRole("button", { name: "Turn on git push --force" }),
    );
    expect(hoisted.add).toHaveBeenCalledWith(
      expect.objectContaining({ command: "git push --force" }),
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  // Blank-user test F12, 2026-12-07: Add was below the fold and the pane led
  // with raw shell. Add is in the pane's bar now, which does not scroll.
  it("keeps Add in the pane's bar, out of the scrolling body, and the offered command behind a click", () => {
    ENTRIES[0] = {
      ...ENTRIES[0]!,
      remedy: { run: "git push --force-with-lease", does: "Pushes safely." },
    };
    openLibrary();
    fireEvent.click(
      screen.getByRole("button", { name: "Details for git push --force" }),
    );
    const pane = screen.getByRole("complementary", {
      name: "git push --force",
    });
    const add = within(pane).getByRole("button", {
      name: "Turn on git push --force",
    });
    const told = within(pane).getByText("What the agent is told");
    const body = pane.querySelector("[data-radix-scroll-area-viewport]");
    expect(body).toContainElement(told);
    expect(body).not.toContainElement(add);
    expect(add.closest("footer")).not.toBeNull();
    expect(within(pane).getByText("Pushes safely.")).toBeVisible();
    const command = within(pane).getByText("git push --force-with-lease");
    expect(command.closest("details")).not.toHaveAttribute("open");
    ENTRIES[0] = { ...ENTRIES[0]!, remedy: null };
  });

  // proof, 2026-12-07: a 0.7.7 page made "git push --force -f"; the library's
  // "git push --force" read Off with an Add that would make a second rule.
  it("counts a command as on when another guardrail already refuses it", () => {
    const made = {
      id: "g1",
      title: "No force push",
      matcher: {
        id: "custom-force-push",
        program: "git",
        argv: ["push"],
        anyFlags: ["--force", "-f"],
      },
      mode: "BLOCK",
      spaceId: null,
    } as Guardrail;
    openLibrary([made]);
    const row = screen
      .getByRole("button", { name: "Details for git push --force" })
      .closest("li") as HTMLElement;
    expect(
      within(row).getByText("Blocking, as git push --force -f"),
    ).toBeInTheDocument();
    const other = screen
      .getByRole("button", { name: "Details for git reset --hard" })
      .closest("li") as HTMLElement;
    expect(within(other).getByText("Off")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Details for git push --force" }),
    );
    const pane = screen.getByRole("complementary", {
      name: "git push --force",
    });
    expect(
      within(pane).queryByRole("button", { name: /^Turn on / }),
    ).toBeNull();
  });

  it("keeps Add, with what it does, when the rule only watches", () => {
    const watching = {
      id: "g2",
      title: "Watch force pushes",
      matcher: {
        id: "custom-force-push",
        program: "git",
        argv: ["push"],
        anyFlags: ["--force", "-f"],
      },
      mode: "OBSERVE",
      spaceId: null,
    } as Guardrail;
    openLibrary([watching]);
    const row = screen
      .getByRole("button", { name: "Details for git push --force" })
      .closest("li") as HTMLElement;
    expect(within(row).getByText("Off")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Details for git push --force" }),
    );
    const pane = screen.getByRole("complementary", {
      name: "git push --force",
    });
    expect(
      within(pane).getByRole("button", { name: "Turn on git push --force" }),
    ).toBeInTheDocument();
    expect(
      within(pane).getByText(/watches this in Observe; it does not stop it/),
    ).toBeInTheDocument();
  });

  // Decided 2026-12-07: one frame and the same paddings on every page. The page is the
  // app's one frame: a search row, one quiet line, one list. No second
  // title, no intro paragraph, and the key hint is the list's last line.
  describe("as the page's one list", () => {
    const ON: Guardrail = {
      id: "g-on",
      workspaceId: "w1",
      spaceId: null,
      title: "Never delete the main branch.",
      matcher: { id: "custom-branch", program: "git", argv: ["branch", "-D"] },
      mode: "BLOCK",
      origin: "AUTHORED",
      evidence: null,
      remedy: null,
      matcherChangedAt: null,
      conventionId: null,
      convention: null,
      promotedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      _count: { fires: 0 },
    };

    function openPage(): void {
      renderAt("/guardrails", [
        {
          path: "/guardrails",
          element: (
            <GuardrailLibrary
              guardrails={[ON]}
              feed={{
                data: {
                  suggestions: [],
                  undrafted: 2,
                } as unknown as SuggestionList,
                reading: false,
                failed: true,
              }}
              note={<p>1 on now.</p>}
              lead={({ query }) =>
                query === "" ? (
                  <GuardrailsTable
                    rows={[ON]}
                    statByKey={new Map()}
                    commandById={new Map()}
                  />
                ) : null
              }
              tail={<p>Tool servers go here</p>}
            />
          ),
        },
      ]);
    }

    it("opens on the search, the count and the note, with no title or intro of its own", () => {
      openPage();
      const search = screen.getByRole("searchbox", {
        name: "Search commands",
      });
      expect(screen.queryByRole("heading", { name: "Library" })).toBeNull();
      expect(screen.queryByText(/Ready-made/)).toBeNull();
      const note = screen.getByText("1 on now.");
      const first = screen.getByRole("heading", { name: "On now" });
      expect(
        search.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        note.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    it("lists On now first, then the library, then the page's tail and the key hint last", () => {
      openPage();
      const order = [
        screen.getByRole("heading", { name: "On now" }),
        screen.getByRole("heading", { name: "Git" }),
        screen.getByText("Tool servers go here"),
        screen.getByText(/Optional: with your own OpenAI key/),
      ];
      order.slice(1).forEach((node, at) => {
        expect(
          order[at]!.compareDocumentPosition(node) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
      });
    });

    it("keeps one pane beside the list: opening a library row closes the open On now row", () => {
      openPage();
      fireEvent.click(
        screen.getByRole("button", { name: `Details for ${ON.title}` }),
      );
      expect(
        screen.getByRole("complementary", { name: ON.title }),
      ).toBeInTheDocument();
      fireEvent.click(
        screen.getByRole("button", { name: "Details for git push --force" }),
      );
      expect(screen.getAllByRole("complementary")).toHaveLength(1);
      expect(
        screen.getByRole("complementary", { name: "git push --force" }),
      ).toBeInTheDocument();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("complementary")).toBeNull();
    });

    it("says nothing matches only when On now has no match either", () => {
      openPage();
      fireEvent.change(
        screen.getByRole("searchbox", { name: "Search commands" }),
        { target: { value: "zzz" } },
      );
      expect(screen.getByText("Nothing here matches “zzz”.")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Show everything" }));
      expect(
        screen.getByRole("heading", { name: "On now" }),
      ).toBeInTheDocument();
    });
  });

  // Decided 2026-12-09: it must be clear what is on. The list opens
  // on what is on, with On, Suggested and All one click apart.
  describe("On, Suggested and All", () => {
    const ON: Guardrail = {
      id: "g-on",
      title: "This overwrites the remote branch.",
      matcher: { id: "git-push-force", program: "git", argv: ["push"] },
      mode: "BLOCK",
      spaceId: null,
    } as Guardrail;

    function openWith(onCount: number, at = "/guardrails"): void {
      renderAt(at, [
        {
          path: "/guardrails",
          element: (
            <GuardrailLibrary
              guardrails={onCount > 0 ? [ON] : []}
              onCount={onCount}
              feed={{ data: undefined, reading: false, failed: false }}
              lead={() =>
                onCount > 0 ? (
                  <GuardrailsTable
                    rows={[ON]}
                    statByKey={new Map()}
                    commandById={
                      new Map([["git-push-force", "git push --force"]])
                    }
                  />
                ) : null
              }
            />
          ),
        },
      ]);
    }

    const segment = (name: RegExp): HTMLElement =>
      within(screen.getByRole("group", { name: "Show" })).getByRole("button", {
        name,
      });

    it("opens on what is on, with a count on each choice", () => {
      openWith(1);
      expect(segment(/^On/)).toHaveAttribute("aria-pressed", "true");
      expect(segment(/^On/)).toHaveTextContent("On1");
      expect(segment(/^All/)).toHaveTextContent("All2");
      expect(
        screen.getByRole("heading", { name: "On now" }),
      ).toBeInTheDocument();
      // The library's own groups wait behind Suggested and All.
      expect(screen.queryByRole("heading", { name: "Git" })).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Details for git reset --hard" }),
      ).toBeNull();
    });

    it("All lists every command, each row saying On or Off in the same place", () => {
      openWith(1);
      fireEvent.click(segment(/^All/));
      expect(segment(/^All/)).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("heading", { name: "Git" })).toBeInTheDocument();
      const off = screen
        .getByRole("button", { name: "Details for git reset --hard" })
        .closest("li") as HTMLElement;
      expect(within(off).getByText("Off")).toBeInTheDocument();
    });

    it("with nothing on, opens on the suggestions", () => {
      openWith(0);
      expect(segment(/^Suggested/)).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByText("Nothing suggested right now.")).toBeVisible();
    });

    it("says how to start when On is chosen and nothing is on", () => {
      openWith(0, "/guardrails?show=on");
      expect(screen.getByText(/^None on yet\./)).toBeVisible();
      fireEvent.click(
        screen.getByRole("button", { name: "See what is suggested" }),
      );
      expect(segment(/^Suggested/)).toHaveAttribute("aria-pressed", "true");
    });
  });
});
