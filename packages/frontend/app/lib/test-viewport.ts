/**
 * The height a ScrollArea's viewport reports in tests (see `vitest.setup.ts`).
 * jsdom lays nothing out, so without it a virtual list draws no rows. The
 * default is tall enough for every row of the shared fixtures; a test about
 * virtualizing sets it lower, and the setup puts it back after each test.
 * Test-only: nothing in the app imports this.
 */
const DEFAULT_HEIGHT = 20_000;

let height = DEFAULT_HEIGHT;

/** The viewport height tests see now, in px. */
export function testViewportHeight(): number {
  return height;
}

/** Make every ScrollArea viewport this tall, until the test ends. */
export function setTestViewportHeight(px: number): void {
  height = px;
}

/** Back to the default; the setup calls this after each test. */
export function resetTestViewportHeight(): void {
  height = DEFAULT_HEIGHT;
}
