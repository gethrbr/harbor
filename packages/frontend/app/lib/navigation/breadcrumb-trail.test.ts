import { describe, expect, it } from "vitest";

import { resolveTrail } from "./breadcrumb-trail";

describe("the knowledge manager's modules name themselves", () => {
  it.each([
    ["/fix", "To fix"],
    ["/knowledge", "Knowledge"],
    ["/blocked", "Blocked commands"],
    ["/changes", "Changes"],
    ["/handoffs", "Handoffs"],
    ["/skills", "Skills"],
    ["/tools", "Tools"],
    ["/projects", "Projects"],
    ["/agents", "Agents"],
    ["/machines", "Machines"],
  ])("%s reads %s, as in the sidebar", (path, label) => {
    expect(resolveTrail(path)).toEqual([{ label }]);
    expect(resolveTrail(`${path}/?view=graph`)).toEqual([{ label }]);
  });

  it.each([
    ["/projects/harbor", "Projects", "/projects"],
    ["/agents/claude", "Agents", "/agents"],
  ])("%s leaves its last crumb for the page to name", (path, parent, to) => {
    const trail = resolveTrail(path);
    expect(trail[0]).toEqual({ label: parent, to });
    expect(trail[1]?.dynamic).toBe(true);
  });
});
