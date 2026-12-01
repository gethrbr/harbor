import { describe, expect, it } from "vitest";

import { safeHttpUrl } from "./safe-http-url";

describe("safeHttpUrl", () => {
  it.each(["https://github.com/acme/api", "http://gitlab.internal/group/app"])(
    "keeps %s",
    (raw) => {
      expect(safeHttpUrl(raw)).toBe(raw);
    },
  );

  it.each([
    "javascript://%0aalert(document.domain)",
    "javascript:alert(1)",
    " JavaScript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "ssh://git@github.com/acme/api",
    "github.com/acme/api",
    "",
    null,
    undefined,
  ])("refuses %s", (raw) => {
    expect(safeHttpUrl(raw)).toBeNull();
  });
});
