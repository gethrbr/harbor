/**
 * *New memory* refused to save under 3, 5 and 10 characters (name,
 * description, content) without a word. Each field now says its floor while it
 * is unmet, and the dead Save names the field it is waiting on.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const createMutate = vi.fn();
vi.mock("@/lib/api/facts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useCreateFact: () => ({ mutate: createMutate, isPending: false }),
  useUpdateFact: () => ({ mutate: vi.fn(), isPending: false }),
  useArchiveFact: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/lib/api/archive-undo", () => ({ useArchiveUndo: () => vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key.split(".").pop() ?? key }),
}));
vi.mock("./owner-picker", () => ({ OwnerPicker: () => null }));
vi.mock("./origin-block", () => ({ OriginBlock: () => null }));

const { MemoryDetailDrawer } = await import("./memory-detail-drawer");

function renderDrawer() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <MemoryDetailDrawer open onOpenChange={vi.fn()} memory={null} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const field = (id: string) => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`no #${id}`);
  return element as HTMLInputElement;
};
const type = (id: string, value: string) =>
  fireEvent.change(field(id), { target: { value } });
const save = () => screen.getByRole("button", { name: "Create fact" });

beforeEach(() => createMutate.mockReset());

describe("New memory: the minimums are said", () => {
  it("says each field's floor under it while it is unmet", () => {
    renderDrawer();

    expect(screen.getByText("At least 3 characters")).toBeInTheDocument();
    expect(screen.getByText("At least 5 characters")).toBeInTheDocument();
    expect(screen.getByText("At least 10 characters")).toBeInTheDocument();
    expect(field("memory-name")).toHaveAttribute(
      "aria-describedby",
      "memory-name-min",
    );
  });

  it("names the first short field on the dead Save", () => {
    renderDrawer();
    type("memory-name", "PR review");
    type("memory-description", "When");

    expect(save()).toHaveAttribute("aria-disabled", "true");
    fireEvent.focus(save());
    expect(
      screen.getAllByText("descriptionField needs at least 5 characters")
        .length,
    ).toBeGreaterThan(0);

    fireEvent.click(save());
    expect(createMutate).not.toHaveBeenCalled();
  });

  it("drops every line and saves once each field is long enough", () => {
    renderDrawer();
    type("memory-name", "PR review");
    type("memory-description", "When opening a PR");
    type("memory-content", "Two approvals, then squash.");

    expect(screen.queryByText(/^At least \d+ characters$/)).toBeNull();
    expect(save()).not.toHaveAttribute("aria-disabled");
    fireEvent.click(save());
    expect(createMutate).toHaveBeenCalledTimes(1);
  });
});
