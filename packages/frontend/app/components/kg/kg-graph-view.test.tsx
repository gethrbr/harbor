import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { KgAtom } from "@/lib/api/kg";

let phone = false;
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => phone }));

import { KgGraphView } from "./kg-graph-view";

const BODY = "Spacing is a 4px scale.";

const ATOM: KgAtom = {
  id: "a1",
  type: "convention",
  tags: [],
  body: BODY,
  confidence: 0.9,
  lastAccessedAt: "2026-10-01T00:00:00Z",
  reverted: false,
  edges: [],
};

/** jsdom has no `PointerEvent`: a `MouseEvent` with the two fields read. */
class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.pointerType = init.pointerType ?? "mouse";
  }
}

beforeAll(() => {
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
  HTMLElement.prototype.setPointerCapture = (): void => {};
  HTMLElement.prototype.releasePointerCapture = (): void => {};
  HTMLElement.prototype.hasPointerCapture = (): boolean => false;
  // jsdom logs "not implemented" for a 2D context; the render loop bails on null.
  HTMLCanvasElement.prototype.getContext = (() =>
    null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  // The canvas lays out only once it has been measured.
  globalThis.ResizeObserver = class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(): void {
      this.callback(
        [{ contentRect: { width: 800, height: 600 } } as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      );
    }
    unobserve(): void {}
    disconnect(): void {}
  };
});

beforeEach(() => {
  phone = false;
});

const renderGraph = (search = ""): HTMLCanvasElement => {
  const { container } = render(
    <MemoryRouter>
      <KgGraphView atoms={[ATOM]} search={search} onSearchChange={() => {}} />
    </MemoryRouter>,
  );
  const canvas = container.querySelector("canvas");
  if (!canvas) throw new Error("no canvas");
  return canvas;
};

type Point = { x: number; y: number; id?: number };

const press = (
  canvas: HTMLElement,
  pointerType: "mouse" | "touch",
  path: Point[],
): void => {
  const [first, ...rest] = path;
  const at = (p: Point): PointerEventInit => ({
    clientX: p.x,
    clientY: p.y,
    pointerId: p.id ?? 1,
    pointerType,
  });
  fireEvent.pointerDown(canvas, at(first));
  for (const p of rest) fireEvent.pointerMove(canvas, at(p));
  fireEvent.pointerUp(canvas, at(rest.at(-1) ?? first));
};

const zoomLevel = (): string =>
  screen.getByTestId("canvas-zoom-level").textContent ?? "";

describe("KgGraphView on touch", () => {
  it("a tap on a dot opens its card", () => {
    const canvas = renderGraph();
    expect(screen.queryByText(BODY)).toBeNull();

    press(canvas, "touch", [{ x: 400, y: 300 }]);

    expect(screen.getByText(BODY)).toBeInTheDocument();
  });

  it("a fingertip that wobbles under the slop is still a tap", () => {
    const canvas = renderGraph();

    press(canvas, "touch", [
      { x: 400, y: 300 },
      { x: 405, y: 303 },
    ]);

    expect(screen.getByText(BODY)).toBeInTheDocument();
  });

  it("a drag past the slop moves the dot and opens nothing", () => {
    const canvas = renderGraph();

    press(canvas, "touch", [
      { x: 400, y: 300 },
      { x: 410, y: 300 },
      { x: 430, y: 300 },
    ]);

    expect(screen.queryByText(BODY)).toBeNull();
  });

  it("a mouse keeps its own 4px threshold", () => {
    const canvas = renderGraph();

    // 5px is a tap for a finger and a drag for a mouse.
    press(canvas, "mouse", [
      { x: 400, y: 300 },
      { x: 405, y: 300 },
    ]);
    expect(screen.queryByText(BODY)).toBeNull();

    press(canvas, "mouse", [{ x: 400, y: 300 }]);
    expect(screen.getByText(BODY)).toBeInTheDocument();
  });

  it("two fingers pinch the zoom around their centre, and select nothing", () => {
    const canvas = renderGraph();
    // A single point framed at `fitToView`'s ceiling.
    expect(zoomLevel()).toBe("150%");

    const touch = (x: number, id: number): PointerEventInit => ({
      clientX: x,
      clientY: 300,
      pointerId: id,
      pointerType: "touch",
    });
    fireEvent.pointerDown(canvas, touch(350, 1));
    fireEvent.pointerDown(canvas, touch(450, 2));
    // The spread doubles: 100px apart, then 200px.
    fireEvent.pointerMove(canvas, touch(300, 1));
    fireEvent.pointerMove(canvas, touch(500, 2));
    expect(zoomLevel()).toBe("300%");

    fireEvent.pointerUp(canvas, touch(300, 1));
    fireEvent.pointerUp(canvas, touch(500, 2));
    expect(screen.queryByText(BODY)).toBeNull();
  });
});

describe("KgGraphView's card below md", () => {
  it("opens in a bottom sheet, not the floating card", () => {
    phone = true;
    const canvas = renderGraph();

    press(canvas, "touch", [{ x: 400, y: 300 }]);

    const sheet = screen.getByRole("dialog");
    expect(within(sheet).getByText(BODY)).toBeInTheDocument();
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("a mouse press keeps the floating card", () => {
    const canvas = renderGraph();

    press(canvas, "mouse", [{ x: 400, y: 300 }]);

    expect(
      within(screen.getByRole("complementary")).getByText(BODY),
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("pulling the sheet down closes it and clears the selection", () => {
    phone = true;
    const canvas = renderGraph();
    press(canvas, "touch", [{ x: 400, y: 300 }]);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    const handle = screen.getByTestId("graph-sheet-handle");
    press(handle, "touch", [
      { x: 200, y: 400 },
      { x: 200, y: 420 },
      { x: 200, y: 600 },
    ]);

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(BODY)).toBeNull();
  });

  it("its close button clears the selection too", () => {
    phone = true;
    const canvas = renderGraph();
    press(canvas, "touch", [{ x: 400, y: 300 }]);

    // The card's own ×, in the grab strip. The sheet's own × is hidden by a
    // class jsdom does not apply.
    fireEvent.click(
      within(screen.getByTestId("graph-sheet-handle")).getByRole("button", {
        name: "Close",
      }),
    );

    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("KgGraphView's search", () => {
  const field = () => screen.getByRole("textbox", { name: "Search items" });

  it("opens with the words the URL brought", () => {
    renderGraph("spacing");
    expect(field()).toHaveValue("spacing");
    expect(
      screen.getByRole("button", { name: "Search items", expanded: true }),
    ).toBeInTheDocument();
  });

  it("Enter opens the best match's card", () => {
    renderGraph("spacing");
    expect(screen.queryByText(BODY)).toBeNull();

    fireEvent.keyDown(field(), { key: "Enter" });

    expect(
      within(screen.getByRole("complementary")).getByText(BODY),
    ).toBeInTheDocument();
  });

  it("Enter with no match opens nothing", () => {
    renderGraph("typography");
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(screen.queryByText(BODY)).toBeNull();
  });
});
