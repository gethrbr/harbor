import { describe, expect, it } from "vitest";

import {
  type CreatedKnowledgeSite,
  describeCreatedSite,
  type KnowledgeSource,
} from "./knowledge-sources";

const site = (
  added: number,
  skipped: CreatedKnowledgeSite["skipped"] = [],
  foundTotal = added + skipped.length,
): CreatedKnowledgeSite => ({
  sources: Array.from(
    { length: added },
    (_, i) => ({ id: `s${i}` }) as KnowledgeSource,
  ),
  skipped,
  foundTotal,
});

describe("describeCreatedSite", () => {
  it("says how many pages were added, and nothing more when all were", () => {
    expect(describeCreatedSite(site(12))).toEqual({ title: "Added 12 pages" });
    expect(describeCreatedSite(site(1))).toEqual({ title: "Added 1 page" });
  });

  it("names the first skipped page and its reason", () => {
    expect(
      describeCreatedSite(
        site(11, [
          { url: "https://acme.dev/docs/old", reason: "answered 404" },
        ]),
      ),
    ).toEqual({
      title: "Added 11 pages",
      description: "1 skipped. https://acme.dev/docs/old: answered 404",
    });
  });

  it("says when the page limit left pages out", () => {
    expect(describeCreatedSite(site(30, [], 41)).description).toBe(
      "11 more under this address were past the page limit.",
    );
  });
});
