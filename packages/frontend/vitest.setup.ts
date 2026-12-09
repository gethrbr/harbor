/** Vitest global setup: jest-dom matchers + DOM cleanup between tests. */
import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

import {
  resetTestViewportHeight,
  testViewportHeight,
} from "./app/lib/test-viewport";

afterEach(() => {
  cleanup();
});

/**
 * jsdom implements neither of these, and both are hard dependencies of UI
 * primitives the app uses everywhere: `cmdk` (the ⌘K-style command list inside
 * every Popover picker) constructs a `ResizeObserver` on mount, and Radix
 * scrolls the active item into view. Without them a component test fails on the
 * library rather than on the component, which reads as a product bug.
 */
if (!("ResizeObserver" in globalThis)) {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
/**
 * Guarded on `Element` itself, not just on the method: this global setup also
 * runs for `@vitest-environment node` suites, where a bare `Element.prototype`
 * would throw a `ReferenceError`.
 */
if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

/**
 * `IntersectionObserver` stub. The page title and toolbar watch the `<h1>` with
 * one (`stores/breadcrumb.ts`, `components/navigation/app-header-bar.tsx`).
 * It never invokes the callback: a synthesised "intersecting" entry would
 * assert a layout jsdom has not computed. Not firing leaves the store at the
 * value the mount published, which matches an unscrolled page.
 */
if (!("IntersectionObserver" in globalThis)) {
  globalThis.IntersectionObserver = class {
    readonly root = null;
    readonly rootMargin = "";
    readonly thresholds: readonly number[] = [];
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): IntersectionObserverEntry[] {
      return [];
    }
  };
}

/**
 * jsdom lays nothing out, so every element is 0px tall, and a virtual list
 * (the Knowledge list, `@tanstack/react-virtual` over a ScrollArea) would
 * draw no rows at all. A ScrollArea's viewport reports a height instead:
 * `testViewportHeight()` (app/lib/test-viewport.ts), tall enough by default
 * for every row of the shared fixtures. A test about virtualizing sets it
 * lower, and it resets after each test. Only viewports answer; every other
 * element stays 0, as before.
 */
const VIEWPORT = "[data-radix-scroll-area-viewport]";
if (typeof HTMLElement !== "undefined") {
  const sized = (dimension: "clientHeight" | "clientWidth"): void => {
    const own = Object.getOwnPropertyDescriptor(Element.prototype, dimension);
    Object.defineProperty(HTMLElement.prototype, dimension, {
      configurable: true,
      get(this: HTMLElement): number {
        if (!this.matches(VIEWPORT)) return own?.get?.call(this) ?? 0;
        return dimension === "clientHeight" ? testViewportHeight() : 800;
      },
    });
  };
  sized("clientHeight");
  sized("clientWidth");
  // How far a viewport can scroll: its content's height, which jsdom cannot
  // compute, so it is read from the inline height a virtual list declares.
  const ownScrollHeight = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "scrollHeight",
  );
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement): number {
      if (!this.matches(VIEWPORT)) return ownScrollHeight?.get?.call(this) ?? 0;
      const declared = [...this.querySelectorAll<HTMLElement>("[style]")].map(
        (el) => parseFloat(el.style.height) || 0,
      );
      return Math.max(this.clientHeight, ...declared);
    },
  });
  afterEach(() => {
    resetTestViewportHeight();
  });
}

/**
 * jsdom has no `Element.scrollTo`. This one moves `scrollTop` and fires
 * `scroll`, as a browser does, so code that scrolls a row into view (a
 * virtual list's `scrollToIndex`) can be tested by where it lands.
 */
if (typeof Element !== "undefined" && !Element.prototype.scrollTo) {
  Element.prototype.scrollTo = function scrollTo(
    this: Element,
    options?: ScrollToOptions | number,
    y?: number,
  ): void {
    const top = typeof options === "number" ? y : options?.top;
    if (top === undefined) return;
    Object.defineProperty(this, "scrollTop", {
      configurable: true,
      writable: true,
      value: top,
    });
    this.dispatchEvent(new Event("scroll"));
  } as Element["scrollTo"];
}
