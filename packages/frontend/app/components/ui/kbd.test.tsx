/**
 * `Kbd`, the one key cap.
 *
 * The rules these tests pin:
 *   every shape sits on the 11px floor (`text-2xs`), never `text-[10px]`
 *   `cap` and `badge` draw a 4px `rounded` box; `bare` draws no box
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { Kbd } from "./kbd";

describe("Kbd", () => {
  it("draws a cap on the type floor and the key-cap radius", () => {
    render(<Kbd>Esc</Kbd>);
    const cap = screen.getByText("Esc");

    expect(cap.tagName).toBe("KBD");
    expect(cap.className).toContain("text-2xs");
    expect(cap.className.split(/\s+/)).toContain("rounded");
    expect(cap.className).toContain("border");
  });

  it("draws no box when bare", () => {
    render(<Kbd variant="bare">E</Kbd>);
    const cap = screen.getByText("E");

    expect(cap.className).toContain("text-2xs");
    expect(cap.className).not.toContain("border");
    expect(cap.className).not.toContain("rounded");
  });
});
