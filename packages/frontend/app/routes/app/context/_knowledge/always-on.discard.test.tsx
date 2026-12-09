/**
 * *Add an always-on rule* threw the rule away on Escape, the overlay or the X.
 * It asks now when something was typed, and Discard clears the draft so the
 * next open starts empty.
 */
import { useState } from "react";

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AddAlwaysOnRuleDialog } from "./always-on";

vi.mock("@/lib/api/always-on-rules", () => ({
  useCreateAlwaysOnRule: () => ({ mutate: vi.fn(), isPending: false }),
}));

/** Drives the dialog the way `knowledge.tsx` does: mounted, toggled by prop. */
function Page() {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Pin an always-on rule
      </button>
      <AddAlwaysOnRuleDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

const ruleField = () =>
  screen.getByPlaceholderText(/run npx tsc --noEmit/i) as HTMLTextAreaElement;
const pressEscape = () =>
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });
const dialog = () =>
  screen.queryByRole("dialog", { name: "Add an always-on rule" });
const question = () =>
  screen.queryByRole("alertdialog", { name: "Discard this draft?" });

describe("Always-on: closing over a draft", () => {
  it("asks on Escape, and Discard closes and clears", () => {
    render(<Page />);
    fireEvent.change(ruleField(), {
      target: { value: "Run npx tsc --noEmit before you stop." },
    });

    pressEscape();
    expect(question()).toBeInTheDocument();
    expect(
      screen.getByDisplayValue("Run npx tsc --noEmit before you stop."),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(dialog()).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Pin an always-on rule" }),
    );
    expect(ruleField().value).toBe("");
  });

  it("closes an empty dialog from Cancel without asking", () => {
    render(<Page />);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(dialog()).not.toBeInTheDocument();
    expect(question()).not.toBeInTheDocument();
  });
});

describe("Always-on: the minimum is said", () => {
  const addButton = () => screen.getByRole("button", { name: "Add rule" });

  it("says the floor under the field and on the dead Add rule", () => {
    render(<Page />);
    fireEvent.change(ruleField(), { target: { value: "tsc" } });

    expect(screen.getByText("At least 5 characters")).toBeInTheDocument();
    expect(ruleField()).toHaveAttribute(
      "aria-describedby",
      "always-on-body-min",
    );
    expect(addButton()).toBeDisabled();
    expect(addButton().closest("[data-reason]")).toHaveAttribute(
      "data-reason",
      "At least 5 characters",
    );
  });

  it("drops the line once the rule is long enough", () => {
    render(<Page />);
    fireEvent.change(ruleField(), { target: { value: "Run tsc first" } });

    expect(screen.queryByText("At least 5 characters")).not.toBeInTheDocument();
  });
});
