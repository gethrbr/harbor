import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CHECK_IN_APP_HINT,
  checkLines,
  type CheckReply,
  type ProjectCheck,
} from "@/components/km/command-check";
import { renderAt } from "@/components/km/test-kit";
import { RESTART_HARBOR } from "@/lib/desktop-ipc";

import { CommandCheck } from "./command-check";

type Ask = (command: string, projectId: string | null) => Promise<CheckReply>;

const STOPPED: ProjectCheck = {
  project: "stocks",
  guardOn: true,
  matches: [
    {
      rule: "git-force-push",
      mode: "block",
      told: "It rewrites what others pulled.\n\nBlocked by the git-force-push guardrail.",
    },
  ],
};
const FREE: ProjectCheck = { project: "shop", guardOn: true, matches: [] };

/** Install a desktop bridge with only the calls a test names. */
function installBridge(calls: Record<string, unknown>): void {
  Object.defineProperty(window, "harbor", {
    value: calls,
    configurable: true,
    writable: true,
  });
}

function open(path = "/guardrails"): void {
  renderAt(path, [
    {
      path: "/guardrails",
      element: (
        <CommandCheck
          nameOf={(rule) =>
            rule === "git-force-push" ? "git push --force" : rule
          }
        />
      ),
    },
  ]);
}

function type(command: string): void {
  fireEvent.change(screen.getByRole("textbox"), { target: { value: command } });
}

const button = (): HTMLButtonElement =>
  screen.getByRole("button", { name: "Check" });

afterEach(() => {
  Reflect.deleteProperty(window, "harbor");
});

describe("Would this be stopped?", () => {
  it("asks the desktop app about the typed command and says which rule stops it", async () => {
    const ask = vi.fn<Ask>(async () => ({ ok: true, projects: [STOPPED] }));
    installBridge({ checkCommand: ask });
    open();
    expect(
      screen.getByPlaceholderText("Type a command, like git push --force"),
    ).toBe(screen.getByRole("textbox", { name: "Would this be stopped?" }));
    type("  git push --force ");
    fireEvent.click(button());
    const status = screen.getByRole("status");
    await waitFor(() =>
      expect(status.textContent).toBe(
        "Stopped by git push --force. The agent is told: It rewrites what others pulled. Blocked by the git-force-push guardrail.",
      ),
    );
    // Every project, since the address names none; the page matches nothing itself.
    expect(ask.mock.calls).toEqual([["git push --force", null]]);
  });

  it("asks about the project picked in the address", async () => {
    const ask = vi.fn<Ask>(async () => ({ ok: true, projects: [FREE] }));
    installBridge({ checkCommand: ask });
    open("/guardrails?project=shop");
    type("ls");
    fireEvent.submit(screen.getByRole("textbox").closest("form")!);
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        "Nothing stops this.",
      ),
    );
    expect(ask.mock.calls).toEqual([["ls", "shop"]]);
  });

  it("names the projects when they answer differently", async () => {
    installBridge({
      checkCommand: async (): Promise<CheckReply> => ({
        ok: true,
        projects: [STOPPED, FREE],
      }),
    });
    open();
    type("git push --force");
    fireEvent.click(button());
    await screen.findByText(/Nothing stops this\./);
    const lines = [...screen.getByRole("status").querySelectorAll("p")].map(
      (line) => line.textContent,
    );
    expect(lines).toEqual([
      "In stocks: Stopped by git push --force. The agent is told: It rewrites what others pulled. Blocked by the git-force-push guardrail.",
      "In shop: Nothing stops this.",
    ]);
  });

  it("drops the answer when the command is edited, and asks nothing for an empty box", async () => {
    const ask = vi.fn<Ask>(async () => ({ ok: true, projects: [FREE] }));
    installBridge({ checkCommand: ask });
    open();
    fireEvent.click(button());
    expect(ask).not.toHaveBeenCalled();
    type("ls");
    fireEvent.click(button());
    await screen.findByText("Nothing stops this.");
    type("ls -la");
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("says what went wrong when the app cannot check, and stays usable", async () => {
    const ask = vi
      .fn<Ask>()
      .mockResolvedValueOnce({
        ok: false,
        error:
          "Harbor has no project to check this in yet. Scan this computer or add a project, then check again.",
      })
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'harbor:check-command': Error: No handler registered for 'harbor:check-command'",
        ),
      );
    installBridge({ checkCommand: ask });
    open();
    type("ls");
    fireEvent.click(button());
    await screen.findByText(/no project to check this in yet/);
    fireEvent.click(button());
    await screen.findByText(RESTART_HARBOR);
    expect(screen.getByRole("status").textContent).not.toMatch(
      /remote method|No handler/,
    );
    expect(button().disabled).toBe(false);
  });

  it("stays visible in a plain browser, with its button off and the reason on hover", async () => {
    open();
    expect(screen.getByRole("textbox")).toBeTruthy();
    expect(button().disabled).toBe(true);
    type("git push --force");
    fireEvent.submit(screen.getByRole("textbox").closest("form")!);
    expect(screen.getByRole("status").textContent).toBe("");
    fireEvent.focus(button().parentElement!);
    fireEvent.pointerMove(button().parentElement!);
    expect(
      (await screen.findAllByText(CHECK_IN_APP_HINT)).length,
    ).toBeGreaterThan(0);
  });

  it("is off, saying to restart, in a desktop app from before this call", () => {
    installBridge({ capabilities: async () => ["doctor"] });
    open();
    expect(button().disabled).toBe(true);
  });
});

describe("the answer's words", () => {
  const lines = (projects: ProjectCheck[]): string[] =>
    checkLines(projects).map(
      (line) =>
        `${line.where === "" ? "" : `In ${line.where}: `}${line.verdict}${line.told === null ? "" : ` The agent is told: ${line.told}`}`,
    );

  it("says a rule that only counts does not stop the command", () => {
    expect(
      lines([
        {
          project: "stocks",
          guardOn: true,
          matches: [{ rule: "npm-publish", mode: "observe", told: "" }],
        },
      ]),
    ).toEqual([
      "Nothing stops this. npm-publish only counts it and lets it run.",
    ]);
  });

  it("says a held command waits for the person, and counts the other rules", () => {
    expect(
      lines([
        {
          project: "stocks",
          guardOn: true,
          matches: [
            { rule: "counted", mode: "observe", told: "" },
            { rule: "terraform-apply", mode: "hold", told: "Ask first." },
            { rule: "no-prod", mode: "block", told: "Never." },
          ],
        },
      ]),
    ).toEqual([
      "Stopped by terraform-apply and 1 more rule until you allow it. The agent is told: Ask first.",
    ]);
  });

  it("never says stopped on a Mac where stopping is turned off", () => {
    expect(lines([{ ...STOPPED, guardOn: false }])).toEqual([
      "Nothing stops this: stopping commands is turned off on this computer. git-force-push would stop it. Run harbor doctor in your terminal for the fix.",
    ]);
  });

  it("is one line when every project agrees, and groups the ones that do not", () => {
    expect(lines([FREE, { ...FREE, project: "blog" }])).toEqual([
      "Nothing stops this.",
    ]);
    const many = ["a", "b", "c", "d"].map((project) => ({ ...FREE, project }));
    expect(lines([STOPPED, ...many])[1]).toBe(
      "In a, b and 2 more: Nothing stops this.",
    );
  });
});
