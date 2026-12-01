import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CharBudget } from "@/lib/api/context-overview";

import { InjectionBudgetTab } from "./injection-budget-tab";

const get = vi.hoisted(() => vi.fn());
const put = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/axios", () => ({ default: { get, put } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/stores/workspaces", () => ({
  useWorkspaceStore: (selector: (state: unknown) => unknown) =>
    selector({ activeWorkspace: { id: "w1" } }),
}));

const onDefault: CharBudget = {
  budget: null,
  effectiveBudget: 2000,
  min: 500,
  max: 8000,
  default: 2000,
};

const custom: CharBudget = {
  ...onDefault,
  budget: 4000,
  effectiveBudget: 4000,
};

function renderTab() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <InjectionBudgetTab />
    </QueryClientProvider>,
  );
}

const budgetInput = () => screen.getByLabelText("Characters per lookup");
const saveButton = () => screen.getByRole("button", { name: /^save$/i });

beforeEach(() => {
  get.mockReset();
  put.mockReset();
  get.mockResolvedValue({ data: { data: onDefault } });
  put.mockResolvedValue({ data: { data: custom } });
});

describe("Knowledge per lookup", () => {
  it("shows the server's default and range, and does not offer Reset", async () => {
    renderTab();

    expect(await screen.findByText("Knowledge per lookup")).toBeTruthy();
    expect(
      screen.getByText(/Using the default of 2,000 characters/),
    ).toBeTruthy();
    expect(screen.getByText(/Allowed: 500 to 8,000/)).toBeTruthy();
    // Nothing to reset TO while the workspace is already on the default.
    expect(screen.queryByRole("button", { name: /reset/i })).toBeNull();
  });

  it("keeps Save inert until the value actually changes", async () => {
    renderTab();
    await screen.findByText("Knowledge per lookup");

    expect(saveButton()).toBeDisabled();

    fireEvent.change(budgetInput(), { target: { value: "3000" } });
    await waitFor(() => expect(saveButton()).not.toBeDisabled());
    fireEvent.click(saveButton());

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put).toHaveBeenCalledWith(
      "/workspaces/w1/context/overview/char-budget",
      { budget: 3000 },
    );
  });

  it("keeps its one Save at the foot of the card, not beside the field", async () => {
    renderTab();
    await screen.findByText("Knowledge per lookup");

    const card = budgetInput().closest("section")?.lastElementChild;
    expect(card?.lastElementChild).toContainElement(saveButton());
    expect(card?.lastElementChild).not.toContainElement(budgetInput());
    expect(card?.lastElementChild).toHaveClass("justify-end");
  });

  it("refuses a value outside the server's range", async () => {
    renderTab();
    await screen.findByText("Knowledge per lookup");

    fireEvent.change(budgetInput(), { target: { value: "50000" } });
    await waitFor(() =>
      expect(screen.getByText(/between 500 and 8,000/)).toBeTruthy(),
    );
    expect(saveButton()).toBeDisabled();

    // The control: the same field one keystroke inside the range saves fine, so
    // the assertion above is about the RANGE and not about a dead button.
    fireEvent.change(budgetInput(), { target: { value: "8000" } });
    await waitFor(() => expect(saveButton()).not.toBeDisabled());
    expect(screen.queryByText(/between 500 and 8,000/)).toBeNull();
  });

  it("says the budget could not load instead of spinning", async () => {
    get.mockRejectedValue(new Error("Request failed with status code 500"));
    renderTab();

    expect(
      await screen.findByText(/Couldn't load the knowledge per lookup setting/),
    ).toBeTruthy();
    expect(screen.queryByText("Knowledge per lookup")).toBeNull();

    // The control: Try again reads it again and the card comes back.
    get.mockResolvedValue({ data: { data: onDefault } });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Knowledge per lookup")).toBeTruthy();
  });

  it("resets to the server default with a null budget, not with its number", async () => {
    get.mockResolvedValue({ data: { data: custom } });
    put.mockResolvedValue({ data: { data: onDefault } });
    renderTab();

    expect(await screen.findByText(/Set to 4,000 characters/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /reset/i }));

    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put).toHaveBeenCalledWith(
      "/workspaces/w1/context/overview/char-budget",
      { budget: null },
    );
  });
});
