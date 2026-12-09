/**
 * The discard guard, driven through a real Radix Dialog: the dismissals it
 * exists for (Escape, the overlay, the corner X) only reach it the way Radix
 * delivers them, so a test that called the handler directly would prove the
 * wrong thing.
 */
import { useState } from "react";

import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DiscardDraftDialog } from "@/components/shared/discard-draft-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

import { useDiscardGuard } from "./use-discard-guard";

/** A form shaped like the four real ones: it clears its draft on every close. */
function Harness({ onClosed }: { onClosed: () => void }) {
  const [open, setOpen] = useState(true);
  const [text, setText] = useState("");
  const close = (next: boolean) => {
    if (next) return;
    setText("");
    setOpen(false);
    onClosed();
  };
  const guard = useDiscardGuard({ dirty: text !== "", onOpenChange: close });

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <Dialog open={open} onOpenChange={guard.onOpenChange}>
        <DialogContent>
          <DialogTitle>Write a rule</DialogTitle>
          <DialogDescription>A harness.</DialogDescription>
          <textarea
            aria-label="Rule"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <button type="button" onClick={guard.requestClose}>
            Cancel
          </button>
          {/* A save closes through the form's own close, as the real ones do. */}
          <button type="button" onClick={() => close(false)}>
            Save
          </button>
          <DiscardDraftDialog {...guard.confirmProps} />
        </DialogContent>
      </Dialog>
    </>
  );
}

const renderHarness = () => {
  const onClosed = vi.fn();
  render(<Harness onClosed={onClosed} />);
  return { onClosed };
};

const type = (value: string) =>
  fireEvent.change(screen.getByRole("textbox", { name: "Rule" }), {
    target: { value },
  });

/**
 * Radix arms its outside-pointer listener a macrotask after the layer mounts,
 * so a pointer-down in the same tick as the render reaches nothing.
 */
const clickOverlay = async () => {
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  // Stock shadcn's overlay: the full-screen dimmer under the dialog.
  const overlay = document.querySelector(
    '[data-state="open"][class*="bg-black"]',
  );
  if (!overlay) throw new Error("no overlay rendered");
  fireEvent.pointerDown(overlay);
};

const pressEscape = () =>
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });

// By its title, not its role: while the question is up, Radix hides the form
// under it from the accessibility tree, which is the point. It is still there.
const form = () => screen.queryByText("Write a rule");
const question = () =>
  screen.queryByRole("alertdialog", { name: "Discard this draft?" });

describe("useDiscardGuard", () => {
  it("keeps a dirty form open on Escape and asks", () => {
    const { onClosed } = renderHarness();
    type("Never run prisma migrate reset");

    pressEscape();

    expect(onClosed).not.toHaveBeenCalled();
    expect(form()).toBeInTheDocument();
    expect(question()).toBeInTheDocument();
    expect(
      screen.getByDisplayValue("Never run prisma migrate reset"),
    ).toBeInTheDocument();
  });

  it("keeps a dirty form open on an overlay click and asks", async () => {
    const { onClosed } = renderHarness();
    type("draft");

    await clickOverlay();

    expect(onClosed).not.toHaveBeenCalled();
    expect(question()).toBeInTheDocument();
  });

  it("asks on the corner X and on Cancel too", () => {
    const { onClosed } = renderHarness();
    type("draft");

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(question()).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(question()).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(question()).toBeInTheDocument();
    expect(onClosed).not.toHaveBeenCalled();
  });

  it("focuses Keep editing, so a reflex never discards", () => {
    renderHarness();
    type("draft");

    pressEscape();

    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Keep editing" }),
    );
  });

  it("Keep editing returns to the draft, untouched", () => {
    const { onClosed } = renderHarness();
    type("draft");
    pressEscape();

    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));

    expect(question()).not.toBeInTheDocument();
    expect(form()).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Rule" })).toHaveValue("draft");
    expect(onClosed).not.toHaveBeenCalled();
  });

  it("Discard closes and clears", () => {
    const { onClosed } = renderHarness();
    type("draft");
    pressEscape();

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));

    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(form()).not.toBeInTheDocument();
    expect(question()).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    expect(screen.getByRole("textbox", { name: "Rule" })).toHaveValue("");
  });

  it("closes a clean form straight away", () => {
    const { onClosed } = renderHarness();

    pressEscape();

    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(question()).not.toBeInTheDocument();
  });

  // The control for the overlay test above: the same pointer-down really is a
  // dismissal, so "it stayed open" there is the guard and not a dead event.
  it("closes a clean form on an overlay click", async () => {
    const { onClosed } = renderHarness();

    await clickOverlay();

    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it("closes a clean form from Cancel without asking", () => {
    const { onClosed } = renderHarness();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(question()).not.toBeInTheDocument();
  });

  it("never asks on a successful save", () => {
    const { onClosed } = renderHarness();
    type("Every new endpoint ships with its test");

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(question()).not.toBeInTheDocument();
  });
});
