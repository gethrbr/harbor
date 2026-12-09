import { describe, expect, it } from "vitest";

import {
  type CommandMatcher,
  type Guardrail,
  targetWords,
} from "@/lib/api/guardrails";

import { catchesCommand, coverOf, guardrailCommand } from "./covers";

const forcePush: CommandMatcher = {
  id: "proof-git-push-force",
  program: "git",
  argv: ["push"],
  anyFlags: ["--force", "-f"],
};

function guardrail(
  matcher: CommandMatcher,
  extra: Partial<Guardrail> = {},
): Guardrail {
  return {
    id: matcher.id,
    title: matcher.id,
    matcher,
    mode: "BLOCK",
    spaceId: null,
    servedToMachines: true,
    ...extra,
  } as Guardrail;
}

describe("whether a guardrail already refuses a library command", () => {
  // proof, 2026-12-07: "git push --force -f" from a 0.7.7 page left the
  // library's "git push --force" reading Off.
  it("matches the same command spelled by another rule", () => {
    expect(catchesCommand(forcePush, "git push --force")).toBe(true);
    expect(catchesCommand(forcePush, "git push --delete")).toBe(false);
    expect(catchesCommand(forcePush, "git reset --hard")).toBe(false);
  });

  it("reads flags as the hook does: every flag, a short one inside a cluster", () => {
    const rm: CommandMatcher = { id: "rm", program: "rm", flags: ["-r"] };
    expect(catchesCommand(rm, "rm -r")).toBe(true);
    expect(catchesCommand(rm, "rm -rf <files>")).toBe(true);
    expect(catchesCommand(rm, "rm -R <files>")).toBe(true);
    const both: CommandMatcher = {
      id: "rf",
      program: "rm",
      flags: ["-r", "-f"],
    };
    expect(catchesCommand(both, "rm -r")).toBe(false);
  });

  it("names the guardrail that covers it, and the words to show", () => {
    const cover = coverOf("git push --force", [
      guardrail({ id: "other", program: "npm", argv: ["publish"] }),
      guardrail(forcePush),
    ]);
    expect(cover?.kind).toBe("covers");
    expect(cover && guardrailCommand(cover.guardrail)).toBe(
      "git push --force -f",
    );
    expect(coverOf("git clean -f", [guardrail(forcePush)])).toBeNull();
  });

  it("counts Hold as stopping it, like Block", () => {
    expect(
      coverOf("git push --force", [guardrail(forcePush, { mode: "HOLD" })])
        ?.kind,
    ).toBe("covers");
  });

  // team-lead, 2026-12-07: a rule that stops less than Add would must not
  // hide Add or say it refuses the command.
  it("does not count a rule in Observe: it watches, it does not stop", () => {
    expect(
      coverOf("git push --force", [guardrail(forcePush, { mode: "OBSERVE" })]),
    ).toEqual({
      kind: "partly",
      guardrail: expect.anything(),
      hint: "A blocked command on git push --force -f watches this in Observe; it does not stop it.",
    });
  });

  it("does not count a rule only one Space gets", () => {
    const scoped = guardrail(forcePush, {
      spaceId: "s1",
      space: { id: "s1", name: "Payments" },
    });
    expect(coverOf("git push --force", [scoped])).toMatchObject({
      kind: "partly",
      hint: "A blocked command on git push --force -f stops this only in the Payments Space.",
    });
  });

  it("does not count a rule no machine is served", () => {
    const unserved = guardrail(forcePush, { servedToMachines: false });
    expect(coverOf("git push --force", [unserved])).toMatchObject({
      kind: "partly",
      hint: "A blocked command on git push --force -f matches this, but no machine gets it until its pattern is edited.",
    });
  });

  it("does not count a rule narrowed to some targets", () => {
    const narrowed = guardrail({ ...forcePush, targetClass: ["source"] });
    expect(coverOf("git push --force", [narrowed])).toMatchObject({
      kind: "partly",
      hint: "A blocked command on git push --force -f stops this only when it points at source folders (src/, app/, packages/).",
    });
  });

  it("prefers a rule that stops it over one that only watches", () => {
    const cover = coverOf("git push --force", [
      guardrail({ ...forcePush, id: "watch" }, { mode: "OBSERVE" }),
      guardrail(forcePush),
    ]);
    expect(cover).toMatchObject({
      kind: "covers",
      guardrail: { id: "proof-git-push-force" },
    });
  });
});

describe("the words for where a rule applies", () => {
  // The hook's `source` is a path through src/, app/, packages/ and the like
  // (`_target-class.mjs`), not every file in a repo.
  it("names each place, never the bucket's id", () => {
    expect(targetWords(["source", "scratch"])).toBe(
      "source folders (src/, app/, packages/) or scratch folders (/tmp/)",
    );
  });
});
