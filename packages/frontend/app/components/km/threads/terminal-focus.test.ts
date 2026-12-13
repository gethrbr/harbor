import { afterEach, describe, expect, it } from "vitest";

import {
  openTerminalFocused,
  setTerminalOpen,
  takeFocusRequest,
  wantsFocus,
} from "./terminal-model";

describe("the drawer's ask for the cursor", () => {
  afterEach(() => {
    takeFocusRequest("t1");
    setTerminalOpen("t1", false);
  });

  it("can be read any number of times and is used up once taken", () => {
    openTerminalFocused("t1");
    // React runs a state initializer twice in development: both see the ask.
    expect(wantsFocus("t1")).toBe(true);
    expect(wantsFocus("t1")).toBe(true);
    expect(wantsFocus("t2")).toBe(false);
    expect(takeFocusRequest("t1")).toBe(true);
    expect(wantsFocus("t1")).toBe(false);
  });
});
