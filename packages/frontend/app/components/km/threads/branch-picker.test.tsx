import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { filterBranches, WorktreePicker } from "./branch-picker";

const BRANCHES = [
  { name: "feature/cart", remote: false },
  { name: "origin/main", remote: true },
  { name: "main", remote: false },
  { name: "origin/feature/cart", remote: true },
];

function setup(
  on: boolean,
  base: string | null = null,
): {
  onChange: ReturnType<typeof vi.fn>;
  asked: string[];
} {
  const asked: string[] = [];
  window.harbor = {
    worktreeBranches: async ({ cwd }: { cwd: string }) => {
      asked.push(cwd);
      return { ok: true, current: "main", branches: BRANCHES };
    },
  } as unknown as typeof window.harbor;
  const onChange = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorktreePicker
        folder="/work/shop"
        on={on}
        base={base}
        onChange={onChange}
        agent="Claude Code"
      />
    </QueryClientProvider>,
  );
  return { onChange, asked };
}

afterEach(() => {
  delete window.harbor;
});

describe("the worktree control", () => {
  it("reads Same folder when off, and its switch turns it on", async () => {
    const { onChange, asked } = setup(false);
    const trigger = screen.getByRole("button", {
      name: "Separate copy: off, works in this folder",
    });
    expect(trigger.textContent).toBe("Same folder");
    // Off, it does not read the repo's branches until opened.
    expect(asked).toEqual([]);
    fireEvent.click(trigger);
    expect(
      await screen.findByText(/^Claude Code works on its own branch in a copy/),
    ).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("switch", { checked: false }));
    expect(onChange).toHaveBeenCalledWith({ worktree: true, base: null });
  });

  it("on, it names the branch it starts from, and picking another sets it", async () => {
    const { onChange, asked } = setup(true);
    const trigger = await screen.findByRole("button", {
      name: "Separate copy: on, from main",
    });
    expect(trigger.textContent).toBe("Separate copy");
    expect(trigger.title).toMatch(/starting from main$/);
    expect(asked).toEqual(["/work/shop"]);
    fireEvent.click(trigger);
    const search = await screen.findByRole("combobox", {
      name: "Search branches",
    });
    // Local branches before the remotes'.
    const names = screen
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(names[0]).toMatch(/^feature\/cart/);
    expect(names[2]).toMatch(/^origin\/main/);
    fireEvent.change(search, { target: { value: "cart" } });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith({
      worktree: true,
      base: "origin/feature/cart",
    });
  });

  it("picking the current branch goes back to no base, and the switch turns it off", async () => {
    const { onChange } = setup(true, "feature/cart");
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Separate copy: on, from feature/cart",
      }),
    );
    fireEvent.click(await screen.findByText("main"));
    expect(onChange).toHaveBeenCalledWith({ worktree: true, base: null });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Separate copy: on, from feature/cart",
      }),
    );
    fireEvent.click(await screen.findByRole("switch", { checked: true }));
    expect(onChange).toHaveBeenLastCalledWith({ worktree: false, base: null });
  });

  it("finds branches by their words, local first", () => {
    expect(filterBranches(BRANCHES, "MAIN").map((b) => b.name)).toEqual([
      "main",
      "origin/main",
    ]);
    expect(filterBranches(BRANCHES, "").map((b) => b.remote)).toEqual([
      false,
      false,
      true,
      true,
    ]);
  });
});
