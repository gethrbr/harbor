import { describe, expect, it } from "vitest";

import {
  EDIT_PUSHED_STATE,
  isEditPushed,
  resolveEditDeepLink,
} from "./edit-deeplink";
import type { KnowledgeRow } from "./knowledge-rows";

const row = { id: "conv_1" } as KnowledgeRow;

describe("resolveEditDeepLink", () => {
  it("WAITS while the rows are loading: it must not decide against an empty list", () => {
    expect(
      resolveEditDeepLink({ editId: "conv_1", isLoading: true, rows: [] }),
    ).toEqual({ state: "waiting" });
  });

  it("still waits when the rows are loading and PARTIALLY populated", () => {
    // A cache that already holds conventions but not memories is the same
    // situation: any `find` over it can answer "missing" about a row that is
    // still on its way.
    expect(
      resolveEditDeepLink({ editId: "mem_9", isLoading: true, rows: [row] }),
    ).toEqual({ state: "waiting" });
  });

  it("opens the row once they have arrived", () => {
    expect(
      resolveEditDeepLink({ editId: "conv_1", isLoading: false, rows: [row] }),
    ).toEqual({ state: "found", row });
  });

  it("reports MISSING: loaded, and the id is not there", () => {
    // 23 of 184 served convention atoms have no `Convention` row on the measured
    // corpus, so this is the 1-in-7 case, not the impossible one. `missing` and
    // `waiting` must stay different: the caller tells the user about one and
    // says nothing about the other.
    expect(
      resolveEditDeepLink({ editId: "gone", isLoading: false, rows: [row] }),
    ).toEqual({ state: "missing" });
  });

  it("is idle with no param, whatever the rows are doing", () => {
    expect(
      resolveEditDeepLink({ editId: null, isLoading: true, rows: [] }),
    ).toEqual({ state: "idle" });
  });
});

describe("isEditPushed: may the close step Back?", () => {
  it("only after the drawer's own push", () => {
    expect(isEditPushed(EDIT_PUSHED_STATE)).toBe(true);
  });

  it("not after a link, a reload of one, or another page's state", () => {
    for (const state of [
      null,
      undefined,
      "x",
      {},
      { knowledgeDrawer: "yes" },
    ]) {
      expect(isEditPushed(state)).toBe(false);
    }
  });
});
