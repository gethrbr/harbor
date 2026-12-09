/**
 * `Kbd`, the stock shadcn key cap.
 *
 * The rules these tests pin:
 *   it renders a `<kbd>` tagged `data-slot="kbd"` on the stock muted cap
 *   a caller's `className` is merged onto the stock classes
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Kbd } from "./kbd";

describe("Kbd", () => {
  it("draws the stock muted cap", () => {
    render(<Kbd>Esc</Kbd>);
    const cap = screen.getByText("Esc");

    expect(cap.tagName).toBe("KBD");
    expect(cap.dataset.slot).toBe("kbd");
    expect(cap.className).toContain("bg-muted");
    expect(cap.className).toContain("text-xs");
    expect(cap.className.split(/\s+/)).toContain("rounded-sm");
  });

  it("merges a caller's className", () => {
    render(<Kbd className="flex-none">E</Kbd>);
    const cap = screen.getByText("E");

    expect(cap.className).toContain("flex-none");
    expect(cap.className).toContain("bg-muted");
  });
});
