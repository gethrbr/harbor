import { describe, expect, it } from "vitest";

import { overallPercent, uploadProgressLabel } from "./upload-progress";

describe("uploadProgressLabel", () => {
  it("says one file's percent", () => {
    expect(uploadProgressLabel({ done: 0, total: 1, current: 40 })).toBe(
      "Uploading, 40%",
    );
  });

  it("does not say 100% while the server is still taking the file in", () => {
    expect(uploadProgressLabel({ done: 0, total: 1, current: 100 })).toBe(
      "Uploaded, finishing up",
    );
  });

  it("counts a batch and gives the whole batch's percent", () => {
    // Two whole files and 40% of the third, out of five: 240 / 5.
    expect(uploadProgressLabel({ done: 2, total: 5, current: 40 })).toBe(
      "2 of 5 uploaded, 48%",
    );
  });
});

describe("overallPercent", () => {
  it("stays inside 0 to 100", () => {
    expect(overallPercent({ done: 0, total: 0, current: 50 })).toBe(0);
    expect(overallPercent({ done: 3, total: 3, current: 100 })).toBe(100);
  });
});
