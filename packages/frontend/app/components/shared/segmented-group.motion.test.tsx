import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const reduced = vi.hoisted(() => ({ value: false }));

vi.mock("framer-motion", () => ({
  useReducedMotion: () => reduced.value,
  motion: {
    span: ({
      layoutId,
      transition: _transition,
      ...props
    }: React.HTMLAttributes<HTMLSpanElement> & {
      layoutId?: string;
      transition?: unknown;
    }) => <span data-layout-id={layoutId} {...props} />,
  },
}));

import { SegmentedGroup } from "./segmented-group";

const OPTIONS = [
  { key: "a", label: "A" },
  { key: "b", label: "B" },
];

function pills(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll("[data-segmented-pill]"));
}

beforeEach(() => {
  reduced.value = false;
});

describe("the chosen pill", () => {
  it("slides within its own group, never into another one", () => {
    // Framer matches a `layoutId` across the whole page, so two groups (one
    // per guardrail row) sharing one would trade a single pill between rows.
    const { container } = render(
      <>
        <SegmentedGroup active="a" onSelect={vi.fn()} options={OPTIONS} />
        <SegmentedGroup active="b" onSelect={vi.fn()} options={OPTIONS} />
      </>,
    );
    const [first, second] = pills(container);

    expect(first?.dataset.layoutId).toMatch(/^segmented-pill-/);
    expect(second?.dataset.layoutId).toMatch(/^segmented-pill-/);
    expect(first?.dataset.layoutId).not.toBe(second?.dataset.layoutId);
  });

  it("appears without travelling under reduced motion", () => {
    reduced.value = true;
    const { container } = render(
      <SegmentedGroup active="a" onSelect={vi.fn()} options={OPTIONS} />,
    );

    expect(pills(container)).toHaveLength(1);
    expect(pills(container)[0]).not.toHaveAttribute("data-layout-id");
  });
});
