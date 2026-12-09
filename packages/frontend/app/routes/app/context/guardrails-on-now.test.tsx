import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderAt } from "@/components/km/test-kit";
import type { Guardrail } from "@/lib/api/guardrails";

import { GuardrailsTable } from "./guardrails";

const hoisted = vi.hoisted(() => ({ setMode: vi.fn() }));

vi.mock("@/lib/api/guardrails", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/guardrails")>()),
  useSetGuardrailMode: () => ({ mutate: hoisted.setMode }),
}));

const PUSH_FORCE: Guardrail = {
  id: "g1",
  workspaceId: "w1",
  spaceId: null,
  title: "This overwrites the remote branch.",
  matcher: {
    id: "git-push-force",
    program: "git",
    argv: ["push"],
    flags: ["--force"],
  },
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

function openTable(): void {
  renderAt("/guardrails", [
    {
      path: "/guardrails",
      element: (
        <GuardrailsTable
          rows={[PUSH_FORCE]}
          statByKey={new Map()}
          commandById={new Map([["git-push-force", "git push --force"]])}
        />
      ),
    },
  ]);
}

describe("On now", () => {
  // Roei, 2026-12-09: every row says its state in one place and one form.
  it("says the mode as a dot and a word, and changes it from a menu on the row", async () => {
    openTable();
    const row = screen
      .getByRole("button", { name: `Details for ${PUSH_FORCE.title}` })
      .closest("li") as HTMLElement;
    // No three-part control on the row any more.
    expect(within(row).queryByRole("tablist")).toBeNull();
    const menu = within(row).getByRole("button", {
      name: "Mode for git push --force: Blocking",
    });
    expect(within(menu).getByText("Blocking").parentElement).toHaveClass(
      "text-status-danger",
    );

    fireEvent.pointerDown(menu, { button: 0, ctrlKey: false });
    const options = await screen.findAllByRole("menuitemradio");
    expect(options.map((option) => option.textContent)).toEqual([
      "BlockRefuses it every time.",
      "HoldStops it until a person says yes.",
      "ObserveOnly counts it. Nothing is refused.",
    ]);
    fireEvent.click(options[1]!);
    expect(hoisted.setMode).toHaveBeenCalledWith({
      guardrailId: PUSH_FORCE.id,
      mode: "HOLD",
    });
    // Changing the mode is not opening the row.
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("keeps the group's head to its name and count, with no agents line", () => {
    renderAt("/guardrails", [
      {
        path: "/guardrails",
        element: (
          <GuardrailsTable
            rows={[PUSH_FORCE]}
            statByKey={new Map()}
            commandById={new Map()}
          />
        ),
      },
    ]);
    expect(screen.queryByText(/Each one stops/)).toBeNull();
  });

  it("opens a guardrail in a pane with its Mode, Edit and Delete, and Esc closes it", () => {
    openTable();
    fireEvent.click(
      screen.getByRole("button", { name: `Details for ${PUSH_FORCE.title}` }),
    );
    const pane = screen.getByRole("complementary", { name: PUSH_FORCE.title });
    expect(
      within(pane).getByRole("tablist", {
        name: `Mode for ${PUSH_FORCE.title}`,
      }),
    ).toBeInTheDocument();
    expect(
      within(pane).getByRole("button", { name: /Edit/ }),
    ).toBeInTheDocument();
    expect(
      within(pane).getByRole("button", { name: /Delete/ }),
    ).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("complementary")).toBeNull();
  });
});
