import { describe, expect, it } from "vitest";

import { headers } from "./root";

// `headers()` takes a Route.HeadersArgs it does not read.
const served = (): Record<string, string> =>
  (headers as unknown as () => Record<string, string>)();

describe("document security headers", () => {
  it("denies framing in BOTH mechanisms, so neither one carries it alone", () => {
    const h = served();
    expect(h["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    // The legacy control, for anything that ignores frame-ancestors.
    expect(h["X-Frame-Options"]).toBe("DENY");
  });

  it("enforces only directives this app provably satisfies", () => {
    const enforced = served()["Content-Security-Policy"];
    expect(enforced).toContain("object-src 'none'");
    expect(enforced).toContain("base-uri 'self'");
    expect(enforced).not.toContain("script-src");
    expect(enforced).not.toContain("default-src");
    // `form-action` is deliberately report-only until someone proves no auth
    // flow POSTs cross-origin. See the note on CSP_ENFORCED.
    expect(enforced).not.toContain("form-action");
  });

  it("keeps observing the rest, so the burn-in still has something to report", () => {
    const reportOnly = served()["Content-Security-Policy-Report-Only"];
    expect(reportOnly).toContain("default-src 'self'");
    expect(reportOnly).toContain("script-src");
    expect(reportOnly).toContain("connect-src");
  });

  it("allows Google Picker origins only with the edition plug", () => {
    const directives =
      served()["Content-Security-Policy-Report-Only"].split("; ");
    const script = directives.find((entry) => entry.startsWith("script-src "));
    const connect = directives.find((entry) =>
      entry.startsWith("connect-src "),
    );
    const frame = directives.find((entry) => entry.startsWith("frame-src "));

    if (process.env.HARBOR_EDITION === "local") {
      expect(script).not.toContain("https://apis.google.com");
      expect(connect).not.toContain("https://content.googleapis.com");
      expect(frame).toBe("frame-src 'none'");
    } else {
      expect(script).toContain("https://apis.google.com");
      expect(connect).toContain("https://content.googleapis.com");
      expect(frame).toContain("https://drive.google.com");
    }
  });

  it("still sets the two headers that were already here", () => {
    const h = served();
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
    expect(h["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
  });
});
