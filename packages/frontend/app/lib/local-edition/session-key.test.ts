import { afterEach, describe, expect, it } from "vitest";

import { forgetLocalSessionKey, takeLocalSessionKey } from "./session-key";

const KEY = "k".repeat(43);

function setUrl(url: string): void {
  // eslint-disable-next-line no-restricted-syntax -- sets jsdom's URL in a test with no router to desync; vitest gives each test file its own window.
  window.history.replaceState(null, "", url);
}

afterEach(() => {
  window.localStorage.clear();
  setUrl("/");
});

describe("the local session key", () => {
  it("takes the key the sign-in redirect left in the fragment, and clears the address bar", () => {
    setUrl(`/knowledge?tab=rules#harbor-session-key=${KEY}`);
    expect(takeLocalSessionKey()).toBe(KEY);
    expect(window.location.hash).toBe("");
    expect(window.location.pathname).toBe("/knowledge");
    expect(window.location.search).toBe("?tab=rules");
  });

  it("keeps it for the next page load of this origin", () => {
    setUrl(`/#harbor-session-key=${KEY}`);
    takeLocalSessionKey();
    expect(takeLocalSessionKey()).toBe(KEY);
  });

  it("leaves another fragment alone", () => {
    setUrl("/#section-2");
    expect(takeLocalSessionKey()).toBeNull();
    expect(window.location.hash).toBe("#section-2");
  });

  it("forgets it on sign-out", () => {
    setUrl(`/#harbor-session-key=${KEY}`);
    takeLocalSessionKey();
    forgetLocalSessionKey();
    expect(takeLocalSessionKey()).toBeNull();
  });
});
