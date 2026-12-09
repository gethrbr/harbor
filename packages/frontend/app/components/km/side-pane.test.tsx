// The one side pane: it opens beside the list, one at a time; closing leaves
// a still copy that plays the exit; switching panes leaves no copy; Esc
// closes it unless a field has the key; on its own it draws where it stands.
import { useState } from "react";

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SidePane, SidePaneLayout, SidePaneSlot } from "./side-pane";

/** Lets the pane's queued close (a microtask) and its frame run. */
async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

function Page({
  initial = null,
  onClose = vi.fn(),
}: {
  initial?: string | null;
  onClose?: () => void;
}): React.ReactElement {
  const [open, setOpen] = useState<string | null>(initial);
  return (
    <SidePaneLayout>
      <div>
        <button type="button" onClick={() => setOpen("a")}>
          Open A
        </button>
        <button type="button" onClick={() => setOpen("b")}>
          Open B
        </button>
        <input aria-label="Search" />
      </div>
      {open && (
        <SidePane
          key={open}
          label={`Pane ${open}`}
          kind="Rule"
          onClose={() => {
            onClose();
            setOpen(null);
          }}
        >
          <p>Body of {open}</p>
        </SidePane>
      )}
    </SidePaneLayout>
  );
}

/** Copies left behind to play an exit: hidden from the person, still in the page. */
function exitCopies(): Element[] {
  return [...document.querySelectorAll('[aria-hidden="true"][inert]')];
}

describe("SidePaneLayout and SidePane", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens a pane beside the list and marks the layout open", async () => {
    const { container } = render(<Page />);
    expect(container.querySelector("[data-pane]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open A" }));
    await settle();
    expect(screen.getByText("Body of a")).toBeInTheDocument();
    expect(container.querySelector("[data-pane]")).not.toBeNull();
  });

  it("closing leaves one still copy for the exit, then removes it and the column", async () => {
    const { container } = render(<Page initial="a" />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    await settle();
    expect(screen.queryByText("Body of a", { ignore: "[inert] *" })).toBeNull();
    expect(exitCopies()).toHaveLength(1);
    expect(container.querySelector("[data-pane]")).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(exitCopies()).toHaveLength(0);
    expect(container.querySelector("[data-pane]")).toBeNull();
  });

  it("switching to another pane makes no exit copy and keeps one pane", async () => {
    render(<Page initial="a" />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Open B" }));
    await settle();
    expect(screen.getByText("Body of b")).toBeInTheDocument();
    expect(screen.queryByText("Body of a")).toBeNull();
    expect(exitCopies()).toHaveLength(0);
    expect(screen.getAllByRole("button", { name: /close/i })).toHaveLength(1);
  });

  it("a second pane opened beside the first closes the first", async () => {
    const closeA = vi.fn();
    const closeB = vi.fn();
    render(
      <SidePaneLayout>
        <div />
        <SidePane label="A" kind="Rule" onClose={closeA}>
          <p>A</p>
        </SidePane>
        <SidePane label="B" kind="Rule" onClose={closeB}>
          <p>B</p>
        </SidePane>
      </SidePaneLayout>,
    );
    await settle();
    expect(closeA).toHaveBeenCalled();
    expect(closeB).not.toHaveBeenCalled();
  });

  it("Esc closes the pane, but not while a field has the key", async () => {
    const onClose = vi.fn();
    render(<Page initial="a" onClose={onClose} />);
    await settle();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search" }), {
      key: "Escape",
    });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("a page re-rendering with a new onClose never gives the column back", async () => {
    const closes: number[] = [];
    function Rerendering(): React.ReactElement {
      const [tick, setTick] = useState(0);
      return (
        <SidePaneLayout>
          <button type="button" onClick={() => setTick((n) => n + 1)}>
            Tick
          </button>
          <SidePane label="A" kind="Rule" onClose={() => closes.push(tick)}>
            <p>Tick {tick}</p>
          </SidePane>
        </SidePaneLayout>
      );
    }
    render(<Rerendering />);
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Tick" }));
    fireEvent.click(screen.getByRole("button", { name: "Tick" }));
    await settle();
    expect(closes).toEqual([]);
    expect(exitCopies()).toHaveLength(0);
    // The newest onClose is the one Esc calls.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(closes).toEqual([2]);
  });
});

describe("SidePaneSlot without a layout", () => {
  it("draws its pane where it stands, and Esc still closes it", () => {
    const onClose = vi.fn();
    render(
      <SidePaneSlot onClose={onClose}>
        <p>Standalone</p>
      </SidePaneSlot>,
    );
    expect(screen.getByText("Standalone")).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("with escape off, Esc is left to its own dialog", () => {
    const onClose = vi.fn();
    render(
      <SidePaneSlot onClose={onClose} escape={false}>
        <p>Standalone</p>
      </SidePaneSlot>,
    );
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });
});
