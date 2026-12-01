import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { SpaceReachResponse } from "@/lib/api/space-reach";

import { reachOf, ReachSentence } from "./reach-sentence";

const PLATFORM = "p_platform";
const FRONTEND = "p_frontend";
const EMPTY_SPACE = "p_empty";
const MOBILE = "p_mobile";

const DATA: SpaceReachResponse = {
  spaces: [
    { id: PLATFORM, name: "Platform", repos: 9 },
    { id: FRONTEND, name: "Frontend", repos: 3 },
    { id: MOBILE, name: "Mobile", repos: 3 },
    { id: EMPTY_SPACE, name: "Design", repos: 0 },
  ],
  totalRepos: 46,
  unreachableRepos: 2,
  rescopeSentence: "This changes what these atoms reach, from now on.",
};

describe("the sentence", () => {
  it("names the Spaces, and no longer counts the repos", () => {
    render(
      <ReachSentence
        value={{ scopeLevel: "PROJECT", spaceIds: [PLATFORM, FRONTEND] }}
        data={DATA}
      />,
    );

    expect(screen.getByText("applies to Platform and Frontend")).toBeTruthy();
    expect(screen.queryByText(/of 46 repos/)).toBeNull();
  });

  it("says the re-scope is a rewrite, in the server's words", () => {
    render(
      <ReachSentence
        value={{ scopeLevel: "PROJECT", spaceIds: [PLATFORM] }}
        data={DATA}
      />,
    );

    expect(screen.getByText(DATA.rescopeSentence)).toBeTruthy();
  });

  it("stays quiet while the picker still matches what is stored", () => {
    render(
      <ReachSentence
        value={{ scopeLevel: "PROJECT", spaceIds: [PLATFORM] }}
        before={{ scopeLevel: "PROJECT", spaceIds: [PLATFORM] }}
        data={DATA}
      />,
    );

    expect(screen.queryByText(DATA.rescopeSentence)).toBeNull();
  });

  it("speaks up on a same-size swap, where the delta is 0 but the set changed", () => {
    render(
      <ReachSentence
        value={{ scopeLevel: "PROJECT", spaceIds: [FRONTEND] }}
        before={{ scopeLevel: "PROJECT", spaceIds: [MOBILE] }}
        data={DATA}
      />,
    );

    expect(screen.queryByText(/repos\)/)).toBeNull();
    expect(screen.getByText(DATA.rescopeSentence)).toBeTruthy();
  });

  it("renders nothing rather than an invented number when the counts are unread", () => {
    const { container } = render(
      <ReachSentence
        value={{ scopeLevel: "PROJECT", spaceIds: [PLATFORM] }}
        data={undefined}
      />,
    );

    expect(container.textContent).toBe("");
  });
});

describe("the numbers the picker alone cannot show", () => {
  it("a Space with no repos still names itself and claims no reach", () => {
    render(
      <ReachSentence
        value={{ scopeLevel: "PROJECT", spaceIds: [EMPTY_SPACE] }}
        data={DATA}
      />,
    );

    expect(screen.getByText("applies to Design")).toBeTruthy();
    expect(screen.queryByText(/of 46 repos/)).toBeNull();
  });

  it("calls out the repos no Space reaches: widening by Space does not fix them", () => {
    render(
      <ReachSentence
        value={{ scopeLevel: "PROJECT", spaceIds: [PLATFORM] }}
        data={DATA}
      />,
    );

    expect(
      screen.getByText(
        "2 repos are in no Space, so only a workspace-wide rule reaches them.",
      ),
    ).toBeTruthy();
  });

  it("workspace-wide reaches everything, and drops the unreachable note", () => {
    render(
      <ReachSentence
        value={{ scopeLevel: "WORKSPACE", spaceIds: [] }}
        data={DATA}
      />,
    );

    expect(screen.getByText("applies everywhere")).toBeTruthy();
    expect(screen.queryByText(/46 repos/)).toBeNull();
    expect(screen.queryByText(/resolve to no Space/)).toBeNull();
  });
});

describe("beside a picker that names the selection", () => {
  it("drops the applies line and keeps the repos no Space reaches", () => {
    render(
      <ReachSentence
        value={{ scopeLevel: "PROJECT", spaceIds: [PLATFORM, FRONTEND] }}
        before={null}
        data={DATA}
        showApplies={false}
      />,
    );

    expect(screen.queryByText(/^applies/)).toBeNull();
    expect(screen.getByText(/2 repos are in no Space/)).toBeTruthy();
  });

  it("keeps the consequence once the picker moves", () => {
    render(
      <ReachSentence
        value={{ scopeLevel: "WORKSPACE", spaceIds: [] }}
        before={{ scopeLevel: "PROJECT", spaceIds: [PLATFORM] }}
        data={DATA}
        showApplies={false}
      />,
    );

    expect(screen.queryByText("applies everywhere")).toBeNull();
    expect(screen.getByText(DATA.rescopeSentence)).toBeTruthy();
  });

  // Nothing left to say: no empty block holding a gap in the drawer.
  it("renders nothing at rest on a workspace-wide rule", () => {
    const { container } = render(
      <ReachSentence
        value={{ scopeLevel: "WORKSPACE", spaceIds: [] }}
        before={{ scopeLevel: "WORKSPACE", spaceIds: [] }}
        data={DATA}
        showApplies={false}
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });
});

describe("reachOf", () => {
  it("never claims more repos than the workspace has", () => {
    const overlapping: SpaceReachResponse = {
      ...DATA,
      spaces: [
        { id: PLATFORM, name: "Platform", repos: 40 },
        { id: FRONTEND, name: "Frontend", repos: 40 },
      ],
    };

    expect(
      reachOf(
        { scopeLevel: "PROJECT", spaceIds: [PLATFORM, FRONTEND] },
        overlapping,
      )?.repos,
    ).toBe(46);
  });

  it("ignores a selected id the workspace does not have", () => {
    expect(
      reachOf(
        { scopeLevel: "PROJECT", spaceIds: [PLATFORM, "p_deleted"] },
        DATA,
      ),
    ).toEqual({ repos: 9, totalRepos: 46, names: ["Platform"] });
  });
});
