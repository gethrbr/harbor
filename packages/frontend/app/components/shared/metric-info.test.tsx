/**
 * A metric's definition opens on a tap. It was a tooltip, which opens on
 * hover and focus, and a tap sends neither.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { MetricInfo } from "./metric-info";

const DEFINITION = "Rules an agent quoted back in its answer.";

function renderInfo() {
  render(
    <div>
      <MetricInfo tooltip={DEFINITION} label="What Cited counts" />
      <button type="button">Elsewhere</button>
    </div>,
  );
  return screen.getByRole("button", { name: "What Cited counts" });
}

/** The bubble, which carries the words for the eye. */
const bubble = () => screen.queryByRole("dialog", { hidden: true });
const liveRegion = () => screen.getByRole("status");

describe("MetricInfo opens on a tap, a click or Enter", () => {
  it("opens on a press and says the definition", () => {
    const trigger = renderInfo();

    fireEvent.click(trigger);

    expect(bubble()).toHaveTextContent(DEFINITION);
    expect(liveRegion()).toHaveTextContent(DEFINITION);
    // Focus stays put: reading a definition is not leaving the page.
    expect(document.activeElement).not.toBe(bubble());
  });

  it("does not open on a touch landing on it, only on the tap itself", () => {
    const trigger = renderInfo();

    fireEvent.pointerEnter(trigger, { pointerType: "touch" });

    expect(bubble()).toBeNull();
    expect(liveRegion()).toHaveTextContent("");
  });

  it("closes on Escape", () => {
    const trigger = renderInfo();
    fireEvent.click(trigger);

    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });

    expect(bubble()).toBeNull();
    expect(liveRegion()).toHaveTextContent("");
  });

  it("closes on a press outside it", async () => {
    const trigger = renderInfo();
    fireEvent.click(trigger);
    // Radix starts listening for outside presses a tick after it opens.
    await new Promise((resolve) => setTimeout(resolve, 0));

    fireEvent.pointerDown(screen.getByRole("button", { name: "Elsewhere" }));

    expect(bubble()).toBeNull();
  });

  it("closes on a second press", () => {
    const trigger = renderInfo();
    fireEvent.click(trigger);

    fireEvent.click(trigger);

    expect(bubble()).toBeNull();
  });
});

// A toggletip announces; it is not a disclosure to walk into, and a table
// head carrying one must not read as something to expand.
it("is a plain button, not an expandable one", () => {
  const trigger = renderInfo();
  fireEvent.click(trigger);

  expect(trigger).not.toHaveAttribute("aria-expanded");
  expect(trigger).not.toHaveAttribute("aria-haspopup");
});

it("wraps a long definition at 280px on every screen", () => {
  const trigger = renderInfo();
  fireEvent.click(trigger);

  const widths = (bubble()?.className ?? "")
    .split(/\s+/)
    .filter((name) => /(^|:)max-w-/.test(name));
  expect(widths).toEqual(["max-w-[280px]"]);
});

describe("MetricInfo still shows on hover for a mouse", () => {
  it("opens while the mouse rests on it and closes when it leaves", () => {
    const trigger = renderInfo();

    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    expect(bubble()).toHaveTextContent(DEFINITION);

    fireEvent.pointerLeave(trigger, { pointerType: "mouse" });
    expect(bubble()).toBeNull();
  });

  it("stays open after a click, even when the mouse leaves", () => {
    const trigger = renderInfo();

    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    fireEvent.click(trigger);
    fireEvent.pointerLeave(trigger, { pointerType: "mouse" });

    expect(bubble()).toHaveTextContent(DEFINITION);
  });
});
