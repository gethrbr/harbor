import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionRule } from "@/lib/api/session-rules";
import type { Workspace } from "@/lib/types/interfaces";
import { useWorkspaceStore } from "@/stores/workspaces";

import { agentSaidLine, markRules, RulesItGotList } from "./rules-it-got";
import { rulesSentAt, SentRulesLine, sessionAt } from "./sent-rules";
import type { SwitchGroup } from "./switches";

const { get, switched } = vi.hoisted(() => ({
  get: vi.fn(),
  switched: { groups: [] as SwitchGroup[] },
}));
vi.mock("@/lib/api/axios", () => ({
  default: { get: (...args: unknown[]) => get(...args) },
}));
vi.mock("@/components/km/api", () => ({
  useKnowledgeItems: () => ({ data: [] }),
}));
vi.mock("./switches", async (original) => ({
  ...(await original<typeof import("./switches")>()),
  useSwitchGroups: () => switched.groups,
}));

/** Where the page is, so a test can see which chat a click opened. */
function Where(): React.ReactElement {
  const { search } = useLocation();
  return <span data-testid="where">{search}</span>;
}

function rule(over: Partial<SessionRule> = {}): SessionRule {
  return {
    atomId: "ka_c1",
    conventionId: "c1",
    text: "Never force push to master",
    alwaysOn: false,
    timesSent: 1,
    firstSentAt: "2026-12-11T09:00:01.000Z",
    status: "unchecked",
    signals: [],
    checkedBy: null,
    guardKeys: [],
    agentSaid: null,
    ...over,
  };
}

const START = "2026-12-11T09:00:00.000Z";
const UPDATE = "2026-12-11T09:30:00.000Z";

describe("rulesSentAt", () => {
  const rules = [
    rule(),
    rule({
      atomId: "ka_c2",
      conventionId: "c2",
      firstSentAt: "2026-12-11T09:30:02.000Z",
    }),
    rule({
      atomId: "ka_c3",
      conventionId: "c3",
      firstSentAt: "2026-12-11T08:59:58.000Z",
    }),
  ];

  it("puts each rule under the send that first carried it", () => {
    expect(
      rulesSentAt(rules, [START, UPDATE], START).map((r) => r.conventionId),
    ).toEqual(["c1", "c3"]);
    expect(
      rulesSentAt(rules, [START, UPDATE], UPDATE).map((r) => r.conventionId),
    ).toEqual(["c2"]);
  });

  it("lists nothing for a time that is not one of the sends", () => {
    expect(rulesSentAt(rules, [START], UPDATE)).toEqual([]);
  });

  it("lists a rule at each agent's send in a chat that moved agents", () => {
    const CLAUDE_SEND = "2026-12-11T10:00:00.000Z";
    const CODEX_SEND = "2026-12-11T10:05:00.000Z";
    const both = rule({
      firstSentAt: CLAUDE_SEND,
      firstSentAtBySession: { s1: CLAUDE_SEND, s2: CODEX_SEND },
      sessions: ["s1", "s2"],
    });
    const codexOnly = rule({
      atomId: "ka_c2",
      conventionId: "c2",
      firstSentAt: CODEX_SEND,
      firstSentAtBySession: { s2: CODEX_SEND },
      sessions: ["s2"],
    });
    const sends = [CLAUDE_SEND, CODEX_SEND];
    const ids = (session: string, at: string): string[] =>
      rulesSentAt([both, codexOnly], sends, at, session).map(
        (r) => r.conventionId,
      );
    expect(ids("s1", CLAUDE_SEND)).toEqual(["c1"]);
    expect(ids("s2", CODEX_SEND)).toEqual(["c1", "c2"]);
  });

  it("finds the session a send went to from when the chat moved", () => {
    const group: SwitchGroup = {
      id: "s1",
      segments: [
        { sessionId: "s1", vendor: "claude", at: "" },
        { sessionId: "s2", vendor: "codex", at: "2026-12-11T10:04:00.000Z" },
      ],
    };
    expect(sessionAt(group, "2026-12-11T10:00:00.000Z")).toBe("s1");
    expect(sessionAt(group, "2026-12-11T10:05:00.000Z")).toBe("s2");
    expect(sessionAt(null, START)).toBeNull();
  });
});

describe("the chat's sent line", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({ activeWorkspace: { id: "ws1" } as Workspace });
    get.mockImplementation((url: string) =>
      Promise.resolve({
        data: {
          success: true,
          data: url.includes("session-rules")
            ? { rules: [rule()], truncated: false }
            : [],
        },
      }),
    );
  });
  afterEach(() => {
    vi.clearAllMocks();
    switched.groups = [];
    useWorkspaceStore.setState({ activeWorkspace: null });
  });

  it("opens to the rules it sent, each with its menu", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <SentRulesLine at={START} scope={{ threadId: "t1", sends: [START] }}>
            sent your rules with the first prompt
          </SentRulesLine>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /1 rule/ }));
    const list = screen.getByRole("list", { name: "Rules sent here" });
    expect(list).toHaveTextContent("Never force push to master");
    expect(screen.getByRole("button", { name: "Rule actions" })).toBeTruthy();
    expect(get).toHaveBeenCalledWith("/workspaces/ws1/context/session-rules", {
      params: { sessionIds: "t1" },
    });
  });

  it("says which agent got how many rules, and that one was learned in another agent's chat", async () => {
    get.mockImplementation((url: string) =>
      Promise.resolve({
        data: {
          success: true,
          data: url.includes("session-rules")
            ? {
                rules: [
                  rule({
                    sessions: ["t1"],
                    matched: ["force", "push"],
                    learnedIn: {
                      sessionId: "claude-chat",
                      at: "2026-12-09T12:00:00.000Z",
                    },
                  }),
                ],
                truncated: false,
              }
            : [],
        },
      }),
    );
    const client = new QueryClient();
    client.setQueryData(
      ["km", "threads"],
      [
        { id: "t1", vendor: "codex" },
        { id: "claude-chat", vendor: "claude" },
      ],
    );
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/threads?thread=t1"]}>
          <SentRulesLine
            at={START}
            kind="start"
            scope={{ threadId: "t1", sends: [START], vendor: "codex" }}
          >
            sent your rules with the first prompt
          </SentRulesLine>
          <Where />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const row = await screen.findByRole("button", {
      name: /Harbor gave Codex 1 rule/,
    });
    // Where it was learned is said in the opened list, never on the row.
    expect(row).not.toHaveTextContent("Learned in");
    fireEvent.click(row);
    const list = screen.getByRole("list", { name: "Rules sent here" });
    expect(list).toHaveTextContent('Your prompt said "force" and "push"');
    fireEvent.click(
      within(list).getByRole("button", {
        name: /Learned in Claude Code on Dec 9/,
      }),
    );
    expect(screen.getByTestId("where")).toHaveTextContent("thread=claude-chat");
  });

  it("names no other agent for a rule learned in this same chat", async () => {
    get.mockImplementation((url: string) =>
      Promise.resolve({
        data: {
          success: true,
          data: url.includes("session-rules")
            ? {
                rules: [
                  rule({
                    alwaysOn: true,
                    sessions: ["t1"],
                    learnedIn: { sessionId: "t1", at: START },
                  }),
                ],
                truncated: false,
              }
            : [],
        },
      }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <SentRulesLine
            at={START}
            scope={{ threadId: "t1", sends: [START], vendor: "claude" }}
          >
            sent your rules
          </SentRulesLine>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const row = await screen.findByRole("button", {
      name: /Harbor gave Claude Code 1 rule/,
    });
    expect(row).not.toHaveTextContent("Learned in");
    fireEvent.click(row);
    expect(
      screen.getByRole("list", { name: "Rules sent here" }),
    ).toHaveTextContent("Sent with every prompt");
  });

  it("gives Codex's first send after a switch the rule Claude Code got first, with the carried mark", async () => {
    const CLAUDE_SEND = "2026-12-11T10:00:00.000Z";
    const CODEX_SEND = "2026-12-11T10:05:00.000Z";
    switched.groups = [
      {
        id: "s1",
        segments: [
          { sessionId: "s1", vendor: "claude", at: "" },
          { sessionId: "s2", vendor: "codex", at: "2026-12-11T10:04:00.000Z" },
        ],
      },
    ];
    get.mockImplementation((url: string) =>
      Promise.resolve({
        data: {
          success: true,
          data: url.includes("session-rules")
            ? {
                rules: [
                  rule({
                    firstSentAt: CLAUDE_SEND,
                    firstSentAtBySession: { s1: CLAUDE_SEND, s2: CODEX_SEND },
                    sessions: ["s1", "s2"],
                    learnedIn: {
                      sessionId: "s1",
                      at: "2026-12-09T12:00:00.000Z",
                    },
                  }),
                ],
                truncated: false,
              }
            : [],
        },
      }),
    );
    const client = new QueryClient();
    client.setQueryData(
      ["km", "threads"],
      [
        { id: "s1", vendor: "claude" },
        { id: "s2", vendor: "codex" },
      ],
    );
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <SentRulesLine
            at={CODEX_SEND}
            scope={{
              threadId: "s2",
              sends: [CLAUDE_SEND, CODEX_SEND],
              vendor: "codex",
            }}
          >
            sent your rules with the first prompt
          </SentRulesLine>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const row = await screen.findByRole("button", {
      name: /Harbor gave Codex 1 rule/,
    });
    expect(row).not.toHaveTextContent("Learned in");
    fireEvent.click(row);
    expect(
      screen.getByRole("list", { name: "Rules sent here" }),
    ).toHaveTextContent("Learned in Claude Code on Dec 9");
  });

  it("puts no carried mark on any send's row, and says it opened", async () => {
    const learned = {
      sessionId: "claude-chat",
      at: "2026-12-09T12:00:00.000Z",
    };
    get.mockImplementation((url: string) =>
      Promise.resolve({
        data: {
          success: true,
          data: url.includes("session-rules")
            ? {
                rules: [
                  rule({ sessions: ["t1"], learnedIn: learned }),
                  rule({
                    atomId: "ka_c2",
                    conventionId: "c2",
                    text: "Run the tests before a push",
                    firstSentAt: "2026-12-11T09:30:01.000Z",
                    sessions: ["t1"],
                    learnedIn: learned,
                  }),
                ],
                truncated: false,
              }
            : [],
        },
      }),
    );
    const client = new QueryClient();
    client.setQueryData(
      ["km", "threads"],
      [
        { id: "t1", vendor: "antigravity" },
        { id: "claude-chat", vendor: "claude" },
      ],
    );
    const scope = {
      threadId: "t1",
      sends: [START, UPDATE],
      vendor: "antigravity",
    };
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <SentRulesLine at={START} kind="start" scope={scope}>
            sent your rules with the first prompt
          </SentRulesLine>
          <SentRulesLine at={UPDATE} kind="update" scope={scope}>
            sent an update as the work moved
          </SentRulesLine>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const [first, later] = await screen.findAllByRole("button", {
      name: /Harbor gave Antigravity 1 rule/,
    });
    if (!first || !later) throw new Error("both sends should be rows");
    expect(later).toHaveTextContent("as the work moved");
    expect(first).not.toHaveTextContent("Learned in");
    expect(later).not.toHaveTextContent("Learned in");
    // Opened, a send says where its rule was learned.
    fireEvent.click(later);
    expect(
      screen.getByRole("list", { name: "Rules sent here" }),
    ).toHaveTextContent("Learned in Claude Code on Dec 9");
  });

  it("is the plain line outside a chat", () => {
    render(<SentRulesLine at={START}>sent your rules</SentRulesLine>);
    expect(screen.getByText("sent your rules")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("Rules it got: what the agent said", () => {
  it("shows the agent's harbor-applied word beside a mark that rests on a check", () => {
    const [marked] = markRules(
      [
        rule({
          status: "ok",
          checkedBy: "guard",
          guardKeys: ["g1"],
          agentSaid: "applied",
        }),
      ],
      [],
      [],
    );
    expect(agentSaidLine(marked!)).toBe("Agent says it used it");
    render(<RulesItGotList marked={[marked!]} />);
    expect(screen.getByText("Agent says it used it")).toBeTruthy();
  });

  it("says it once when the mark's own line already does", () => {
    const [marked] = markRules([rule({ agentSaid: "applied" })], [], []);
    expect(agentSaidLine(marked!)).toBeNull();
  });

  it("says nothing when the agent said nothing", () => {
    const [marked] = markRules(
      [rule({ status: "ok", guardKeys: ["g1"] })],
      [],
      [],
    );
    expect(agentSaidLine(marked!)).toBeNull();
  });
});
