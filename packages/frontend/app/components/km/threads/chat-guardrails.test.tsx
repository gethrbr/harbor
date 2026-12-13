import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Guardrail } from "@/lib/api/guardrails";

import {
  type ChatGuardrails,
  ChatGuardrailsContext,
  commandToGuard,
  GuardrailsHere,
  guardrailsHere,
  ruleOfBlock,
  rulePagePath,
  spaceOfThread,
  StoppedActions,
} from "./chat-guardrails";
import { ChatToolLine } from "./chat-parts";
import type { ThreadBlock } from "./model";

const mutate = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api/guardrails", async (original) => ({
  ...(await original<typeof import("@/lib/api/guardrails")>()),
  useSetGuardrailMode: () => ({ mutate, isPending: false }),
}));

function rule(over: Partial<Guardrail> = {}): Guardrail {
  return {
    id: "g1",
    workspaceId: "w1",
    spaceId: null,
    space: null,
    title: "Releases go through CI",
    matcher: { id: "npm-publish", program: "npm", argv: ["publish"] },
    mode: "BLOCK",
    origin: "AUTHORED",
    evidence: null,
    remedy: null,
    matcherChangedAt: null,
    conventionId: null,
    convention: null,
    promotedAt: null,
    createdAt: "2026-12-11T10:00:00.000Z",
    updatedAt: "2026-12-11T10:00:00.000Z",
    _count: { fires: 0 },
    ...over,
  };
}

const block = (over: Partial<ThreadBlock> = {}): ThreadBlock => ({
  at: "2026-12-11T10:05:00.000Z",
  outcome: "denied",
  mode: "block",
  via: "command",
  subject: "npm publish",
  ruleId: "npm-publish",
  rule: "Releases go through CI",
  code: "K7Q2MX",
  messageIndex: 0,
  ...over,
});

const guard = vi.fn();

function value(over: Partial<ChatGuardrails> = {}): ChatGuardrails {
  return {
    rules: [rule()],
    failed: false,
    spaceId: null,
    projectId: null,
    guard,
    ...over,
  };
}

function draw(
  node: React.ReactNode,
  given: ChatGuardrails = value(),
): ReturnType<typeof render> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ChatGuardrailsContext.Provider value={given}>
          {node}
        </ChatGuardrailsContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mutate.mockClear();
  guard.mockClear();
});

afterEach(() => {
  delete (window as { harbor?: unknown }).harbor;
});

describe("the pieces a chat guards with", () => {
  it("guards the first command of a line, without its settings", () => {
    expect(commandToGuard("npm publish --tag next")).toBe(
      "npm publish --tag next",
    );
    expect(commandToGuard("CI=1 NODE_ENV=prod npm publish && echo ok")).toBe(
      "npm publish",
    );
    expect(commandToGuard("git log | head")).toBe("git log");
    expect(commandToGuard("a\nb")).toBeNull();
    expect(commandToGuard("   ")).toBeNull();
    expect(commandToGuard(`echo ${"x".repeat(400)}`)).toBeNull();
  });

  it("lists every-project rules and the chat's Space's, strongest first", () => {
    const rules = [
      rule({ id: "a", title: "Watch it", mode: "OBSERVE" }),
      rule({ id: "b", title: "Hold it", mode: "HOLD" }),
      rule({ id: "c", title: "Other Space", spaceId: "s2" }),
      rule({ id: "d", title: "This Space", spaceId: "s1" }),
    ];
    expect(guardrailsHere(rules, "s1").map((each) => each.id)).toEqual([
      "d",
      "b",
      "a",
    ]);
    expect(guardrailsHere(rules, null).map((each) => each.id)).toEqual([
      "b",
      "a",
    ]);
  });

  it("finds the rule behind a stop, the chat's Space, and the rule's own pane", () => {
    expect(ruleOfBlock([rule()], "npm-publish")?.id).toBe("g1");
    expect(ruleOfBlock([rule()], "rm-recursive")).toBeNull();
    expect(
      spaceOfThread({ originUrl: "git@github.com:me/shop.git" }, [
        {
          id: "b1",
          originUrl: "github.com/me/shop",
          displayName: null,
          spaceId: "s1",
        },
      ]),
    ).toBe("s1");
    expect(spaceOfThread({ originUrl: null }, [])).toBeNull();
    expect(rulePagePath(rule())).toBe("/blocked?rule=g1");
    expect(rulePagePath(null)).toBe("/blocked");
  });
});

describe("Guardrails here, in the Memory panel", () => {
  it("shows what applies here with its state, the check box and the way to the page", () => {
    draw(
      <GuardrailsHere />,
      value({
        rules: [
          rule(),
          rule({ id: "g2", title: "Other Space", spaceId: "s9" }),
          rule({
            id: "g3",
            title: "Ask before a force push",
            mode: "HOLD",
            matcher: {
              id: "git-push-force",
              program: "git",
              argv: ["push"],
              flags: ["--force"],
            },
          }),
        ],
      }),
    );
    const section = screen.getByRole("region", { name: "Guardrails here" });
    expect(within(section).getByText("Releases go through CI")).toBeTruthy();
    expect(within(section).getByText("npm publish")).toBeTruthy();
    expect(within(section).queryByText("Other Space")).toBeNull();
    expect(
      within(section).getByRole("button", {
        name: "Mode for Releases go through CI: Blocking",
      }),
    ).toBeTruthy();
    expect(
      within(section).getByRole("button", {
        name: "Mode for Ask before a force push: Holding",
      }),
    ).toBeTruthy();
    expect(within(section).getByText("Would this be stopped?")).toBeTruthy();
    expect(
      within(section)
        .getByRole("link", { name: "All blocked commands" })
        .getAttribute("href"),
    ).toBe("/blocked");
  });

  it("says so when none apply, and draws nothing without the page's guardrails", () => {
    draw(<GuardrailsHere />, value({ rules: [] }));
    expect(screen.getByText(/None apply here yet/)).toBeTruthy();
    const client = new QueryClient();
    const { container } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <GuardrailsHere />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(container.textContent).toBe("");
  });
});

describe("a Harbor stopped line", () => {
  it("links its rule and turns it off through the page's mode change", () => {
    draw(<StoppedActions block={block()} />);
    expect(
      screen.getByRole("link", { name: "See rule" }).getAttribute("href"),
    ).toBe("/blocked?rule=g1");
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(mutate).toHaveBeenCalledWith({ guardrailId: "g1", mode: "OBSERVE" });
  });

  it("says a rule that is off only counts, and offers no Turn off for a built-in rule", () => {
    draw(
      <StoppedActions block={block()} />,
      value({ rules: [rule({ mode: "OBSERVE" })] }),
    );
    expect(screen.getByText(/Turned off/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
  });

  it("allows the call once with a reason, through harbor allow-once", async () => {
    const allowOnce = vi
      .fn()
      .mockResolvedValue({ ok: true, subject: "npm publish", minutes: 10 });
    (window as { harbor?: unknown }).harbor = { allowOnce };
    draw(<StoppedActions block={block()} />);
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    const allow = screen.getByRole("button", { name: "Allow" });
    expect((allow as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Why let it through/), {
      target: { value: "Hotfix release" },
    });
    await act(async () => {
      fireEvent.click(allow);
    });
    expect(allowOnce).toHaveBeenCalledWith("K7Q2MX", "Hotfix release");
    expect(
      screen.getByText(/Allowed once for the next 10 minutes/),
    ).toBeTruthy();
  });

  it("says why when Harbor did not let it through", async () => {
    (window as { harbor?: unknown }).harbor = {
      allowOnce: vi.fn().mockResolvedValue({
        ok: false,
        error: "Harbor did not let it through: No refusal with code K7Q2MX.",
      }),
    };
    draw(<StoppedActions block={block()} />);
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    fireEvent.change(screen.getByLabelText(/Why let it through/), {
      target: { value: "x" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    });
    expect(screen.getByRole("alert").textContent).toMatch(
      /No refusal with code/,
    );
  });

  it("offers no Allow once without a code, a held call, or the desktop app", () => {
    (window as { harbor?: unknown }).harbor = { allowOnce: vi.fn() };
    const { unmount } = draw(<StoppedActions block={block({ code: null })} />);
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    unmount();
    const held = draw(<StoppedActions block={block({ outcome: "asked" })} />);
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    held.unmount();
    delete (window as { harbor?: unknown }).harbor;
    draw(<StoppedActions block={block()} />);
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
  });
});

describe("a command the agent ran", () => {
  it("can be made one Harbor asks about or stops, and a file read cannot", async () => {
    draw(
      <>
        <ChatToolLine name="Bash" detail="CI=1 npm publish && echo done" />
        <ChatToolLine name="Read" detail="/w/a.ts" />
      </>,
    );
    const menus = screen.getAllByRole("button", { name: /^Guard / });
    expect(menus).toHaveLength(1);
    expect(menus[0]?.getAttribute("aria-label")).toBe("Guard npm publish");
    fireEvent.pointerDown(menus[0] as HTMLElement, {
      button: 0,
      ctrlKey: false,
    });

    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Always ask me first" }),
    );
    expect(guard).toHaveBeenCalledWith("npm publish", "HOLD");
  });
});
