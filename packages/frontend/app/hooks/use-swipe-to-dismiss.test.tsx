import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { useSwipeToDismiss } from "./use-swipe-to-dismiss";

/** jsdom has no `PointerEvent`: a `MouseEvent` with the fields read. */
class TestPointerEvent extends MouseEvent {
  readonly pointerId = 1;
  readonly pointerType = "touch";
}

beforeAll(() => {
  HTMLElement.prototype.setPointerCapture = (): void => {};
});

function Harness({ onDismiss }: { onDismiss: () => void }): React.ReactElement {
  const { sheetRef, handleProps } =
    useSwipeToDismiss<HTMLDivElement>(onDismiss);
  return (
    <div ref={sheetRef} data-testid="sheet">
      <div data-testid="handle" {...handleProps} />
    </div>
  );
}

const fire = (
  target: HTMLElement,
  type: "pointerdown" | "pointermove" | "pointerup",
  y: number,
  time: number,
): void => {
  const event = new TestPointerEvent(type, {
    bubbles: true,
    clientX: 100,
    clientY: y,
  });
  Object.defineProperty(event, "timeStamp", { value: time });
  fireEvent(target, event);
};

/** A pull from y=100, through `path` (y, ms), released at the last point. */
const pull = (path: Array<[number, number]>): HTMLElement => {
  const handle = screen.getByTestId("handle");
  fire(handle, "pointerdown", 100, 0);
  for (const [y, t] of path) fire(handle, "pointermove", y, t);
  const [y, t] = path[path.length - 1];
  fire(handle, "pointerup", y, t + 16);
  return screen.getByTestId("sheet");
};

const mount = (): ReturnType<typeof vi.fn> => {
  const onDismiss = vi.fn();
  render(<Harness onDismiss={onDismiss} />);
  vi.spyOn(
    screen.getByTestId("sheet"),
    "getBoundingClientRect",
  ).mockReturnValue({ height: 400 } as DOMRect);
  return onDismiss;
};

describe("useSwipeToDismiss", () => {
  it("tracks the finger, and springs back from a short, slow pull", () => {
    const onDismiss = mount();
    const handle = screen.getByTestId("handle");

    fire(handle, "pointerdown", 100, 0);
    fire(handle, "pointermove", 110, 100);
    fire(handle, "pointermove", 160, 300);
    // 1:1 from where it was grabbed.
    expect(screen.getByTestId("sheet").style.transform).toBe(
      "translateY(60px)",
    );
    fire(handle, "pointerup", 160, 316);

    expect(onDismiss).not.toHaveBeenCalled();
    expect(screen.getByTestId("sheet").style.transform).toBe("");
  });

  it("closes past a third of the sheet's height", () => {
    const onDismiss = mount();

    pull([
      [120, 100],
      [240, 400],
      [250, 600],
    ]);

    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("closes on a short downward flick", () => {
    const onDismiss = mount();

    // 40px in 40ms: 1px per ms, well short of a third of 400px.
    pull([
      [110, 10],
      [140, 40],
    ]);

    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("ignores a pull upward, which is not a dismissal", () => {
    const onDismiss = mount();

    const sheet = pull([
      [80, 10],
      [0, 40],
    ]);

    expect(onDismiss).not.toHaveBeenCalled();
    expect(sheet.style.transform).toBe("");
  });
});
