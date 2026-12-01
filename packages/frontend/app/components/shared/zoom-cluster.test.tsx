/**
 * `ZoomCluster`, the zoom pill both canvases draw (/graph and /distribution).
 *
 * The rules these tests pin:
 *   every button is named, because each one is only an icon
 *   the readout says where you are, as a whole percentage
 *   an extra control (the graph's full screen) joins the pill and says
 *   whether it is on
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ZoomCluster, ZoomClusterButton } from "./zoom-cluster";

describe("ZoomCluster", () => {
  it("names each control and calls it once", () => {
    const onZoomIn = vi.fn();
    const onZoomOut = vi.fn();
    const onFit = vi.fn();
    render(
      <ZoomCluster
        zoom={1}
        onZoomIn={onZoomIn}
        onZoomOut={onZoomOut}
        onFit={onFit}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));
    fireEvent.click(screen.getByRole("button", { name: "Fit to view" }));

    expect(onZoomIn).toHaveBeenCalledTimes(1);
    expect(onZoomOut).toHaveBeenCalledTimes(1);
    expect(onFit).toHaveBeenCalledTimes(1);
  });

  it("reads the scale as a whole percentage", () => {
    render(
      <ZoomCluster
        zoom={0.4567}
        onZoomIn={vi.fn()}
        onZoomOut={vi.fn()}
        onFit={vi.fn()}
      />,
    );

    expect(screen.getByTestId("canvas-zoom-level")).toHaveTextContent("46%");
  });

  it("takes an extra toggle that says whether it is on", () => {
    render(
      <ZoomCluster
        zoom={1}
        onZoomIn={vi.fn()}
        onZoomOut={vi.fn()}
        onFit={vi.fn()}
      >
        <ZoomClusterButton label="Exit full screen" pressed onClick={vi.fn()}>
          <span />
        </ZoomClusterButton>
      </ZoomCluster>,
    );

    expect(
      screen
        .getByRole("button", { name: "Exit full screen" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
  });
});
