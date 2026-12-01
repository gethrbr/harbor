import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { SegmentedGroup, segmentedOptionClass } from "./segmented-group";

/** The chosen option's fill. Exactly one per group, inside the chosen button. */
function pillsIn(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll("[data-segmented-pill]"));
}

const OPTIONS = [
  { key: "watch", label: "Watch" },
  {
    key: "stop",
    label: "Stop",
    tone: "destructive" as const,
    title: "Stops it",
  },
];

describe("SegmentedGroup", () => {
  it("draws one pill, in the chosen option, in that option's tone", () => {
    const { container, rerender } = render(
      <SegmentedGroup active="watch" onSelect={vi.fn()} options={OPTIONS} />,
    );
    const watch = screen.getByRole("button", { name: "Watch" });
    expect(pillsIn(container)).toHaveLength(1);
    expect(watch).toContainElement(pillsIn(container)[0]!);
    expect(pillsIn(container)[0]).toHaveClass("bg-control-thumb");

    rerender(
      <SegmentedGroup active="stop" onSelect={vi.fn()} options={OPTIONS} />,
    );
    const stop = screen.getByRole("button", { name: "Stop" });
    // Moved, not duplicated: still one pill, now in Stop.
    expect(pillsIn(container)).toHaveLength(1);
    expect(stop).toContainElement(pillsIn(container)[0]!);
    expect(pillsIn(container)[0]).toHaveClass(
      "bg-mode-block/[0.12]",
      "border-mode-block/40",
    );
    expect(pillsIn(container)[0]).not.toHaveClass("bg-control-thumb");
    expect(pillsIn(container)[0]!.className).not.toMatch(
      /\bbg-(destructive|mode-block)(\s|$)/,
    );
    expect(stop).toHaveClass("text-mode-block-foreground");
    expect(stop).toHaveAttribute("title", "Stops it");
  });

  it("draws its own bordered track, unless it is bare", () => {
    const { container, rerender } = render(
      <SegmentedGroup active="watch" onSelect={vi.fn()} options={OPTIONS} />,
    );
    const track = container.firstElementChild!;
    expect(track).toHaveClass(
      "rounded-xl",
      "border",
      "border-border",
      "bg-control-track",
      "p-0.5",
    );
    expect(screen.getByRole("button", { name: "Watch" })).toHaveClass(
      "h-[26px]",
    );

    rerender(
      <SegmentedGroup
        active="watch"
        bare
        onSelect={vi.fn()}
        options={OPTIONS}
      />,
    );
    expect(container.firstElementChild).not.toHaveClass("bg-control-track");
    expect(container.firstElementChild).not.toHaveClass("border");
    expect(screen.getByRole("button", { name: "Watch" })).toHaveClass("h-7");
  });

  it("puts `raised` on the thumb surface", () => {
    const { container } = render(
      <SegmentedGroup
        active="watch"
        onSelect={vi.fn()}
        options={OPTIONS}
        tone="raised"
      />,
    );
    expect(pillsIn(container)[0]).toHaveClass(
      "bg-control-thumb",
      "border-border",
    );
  });

  it("leaves the borrowed class string with its fill on, and no pill", () => {
    // Multi-select rows (working days, a choice of Spaces) wear this on their own
    // buttons, so the chosen fill must stay ON the class.
    expect(segmentedOptionClass(true, "raised")).toContain("bg-control-thumb");
    expect(segmentedOptionClass(true)).toContain("bg-control-thumb");
    expect(segmentedOptionClass(true)).toContain("border-border");
    expect(segmentedOptionClass(false)).toContain("hover:bg-neutral-100/50");
  });

  it("is a named group only when given a label", () => {
    const { rerender } = render(
      <SegmentedGroup active="watch" onSelect={vi.fn()} options={OPTIONS} />,
    );
    expect(screen.queryByRole("group")).toBeNull();

    rerender(
      <SegmentedGroup
        active="watch"
        label="Mode"
        onSelect={vi.fn()}
        options={OPTIONS}
      />,
    );
    expect(screen.getByRole("group", { name: "Mode" })).toBeInTheDocument();
  });

  it("does nothing while disabled", () => {
    const onSelect = vi.fn();
    render(
      <SegmentedGroup
        active="watch"
        disabled
        onSelect={onSelect}
        options={OPTIONS}
      />,
    );
    const stop = screen.getByRole("button", { name: "Stop" });

    expect(stop).toBeDisabled();
    fireEvent.click(stop);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
