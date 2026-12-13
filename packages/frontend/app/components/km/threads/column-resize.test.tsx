import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";

import {
  clampWidth,
  type ColumnLimits,
  ResizeHandle,
  useColumnWidth,
} from "./column-resize";

const LIMITS: ColumnLimits = { min: 240, max: 480 };

function Column({ edge }: { edge: "left" | "right" }): React.ReactElement {
  const column = useColumnWidth("list", 320, LIMITS);
  return (
    <div data-testid="column" style={{ width: column.width }}>
      <ResizeHandle
        edge={edge}
        column={column}
        limits={LIMITS}
        label="Resize"
      />
    </div>
  );
}

const width = (): string => screen.getByTestId("column").style.width;
const edge = (): HTMLElement => screen.getByRole("button", { name: /^Resize/ });

describe("a resizable column", () => {
  beforeEach(() => window.localStorage.clear());

  it("keeps a width inside its limits", () => {
    expect(clampWidth(100, LIMITS)).toBe(240);
    expect(clampWidth(900, LIMITS)).toBe(480);
    expect(clampWidth(300.4, LIMITS)).toBe(300);
  });

  it("starts at its own width, and arrow keys move a right edge", () => {
    render(<Column edge="right" />);
    expect(width()).toBe("320px");
    fireEvent.keyDown(edge(), { key: "ArrowRight" });
    expect(width()).toBe("336px");
    fireEvent.keyDown(edge(), { key: "ArrowLeft", shiftKey: true });
    expect(width()).toBe("272px");
  });

  it("widens a left edge when it moves left, and stops at the limit", () => {
    render(<Column edge="left" />);
    for (let i = 0; i < 20; i += 1) {
      fireEvent.keyDown(edge(), { key: "ArrowLeft", shiftKey: true });
    }
    expect(width()).toBe("480px");
  });

  it("keeps the width for the next visit, and Enter or a double-click resets it", () => {
    const { unmount } = render(<Column edge="right" />);
    fireEvent.keyDown(edge(), { key: "ArrowRight" });
    unmount();
    render(<Column edge="right" />);
    expect(width()).toBe("336px");
    fireEvent.keyDown(edge(), { key: "Enter" });
    expect(width()).toBe("320px");
    fireEvent.keyDown(edge(), { key: "ArrowRight" });
    fireEvent.doubleClick(edge());
    expect(width()).toBe("320px");
  });
});
