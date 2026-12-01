/** Vitest global setup: jest-dom matchers + DOM cleanup between tests. */
import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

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
