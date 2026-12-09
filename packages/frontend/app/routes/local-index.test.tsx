// `/`: where the app opens.
import { describe, expect, it } from "vitest";

import { startPath } from "./local-index";

describe("where the app opens", () => {
  it("opens First look the first time there is a scan", () => {
    expect(startPath({ findingsOpen: 3 }, false)).toBe("/first-open");
  });

  it("then opens To fix, whether or not anything is waiting", () => {
    expect(startPath({ findingsOpen: 3 }, true)).toBe("/fix");
    expect(startPath({ findingsOpen: 0 }, true)).toBe("/fix");
  });

  it("opens Instructions when the summary cannot be read", () => {
    expect(startPath(null, false)).toBe("/instructions");
    expect(startPath(undefined, true)).toBe("/instructions");
  });
});
