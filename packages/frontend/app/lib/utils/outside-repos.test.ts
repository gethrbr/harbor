import { describe, expect, it } from "vitest";

import {
  isOutsideReposOrigin,
  OUTSIDE_REPOS_LABEL,
  OUTSIDE_REPOS_ORIGIN,
  OUTSIDE_REPOS_SETTINGS_PATH,
} from "./outside-repos";

describe("isOutsideReposOrigin", () => {
  it("knows the reserved key in every form an origin reaches the screen in", () => {
    expect(isOutsideReposOrigin(OUTSIDE_REPOS_ORIGIN)).toBe(true);
    expect(isOutsideReposOrigin("https://outside-repos.harbor.invalid/")).toBe(
      true,
    );
    expect(isOutsideReposOrigin("outside-repos.harbor.invalid")).toBe(true);
    expect(isOutsideReposOrigin(" HTTPS://Outside-Repos.Harbor.Invalid ")).toBe(
      true,
    );
  });

  it("is false for a real repo, a lookalike path and nothing at all", () => {
    expect(isOutsideReposOrigin("https://github.com/acme/api")).toBe(false);
    // The host is the key, so a repo named after it on a real host is a repo.
    expect(
      isOutsideReposOrigin("https://github.com/outside-repos.harbor.invalid"),
    ).toBe(false);
    expect(
      isOutsideReposOrigin("https://outside-repos.harbor.invalid.com"),
    ).toBe(false);
    expect(isOutsideReposOrigin(null)).toBe(false);
    expect(isOutsideReposOrigin(undefined)).toBe(false);
    expect(isOutsideReposOrigin("")).toBe(false);
  });

  it("names it for people and links to the section that changes it", () => {
    expect(OUTSIDE_REPOS_LABEL).toBe("Folders outside a repo");
    expect(OUTSIDE_REPOS_SETTINGS_PATH).toBe(
      "/settings/workspace/spaces#outside-repos",
    );
  });
});
