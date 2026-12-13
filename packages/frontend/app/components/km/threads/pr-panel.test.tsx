import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentThread, ThreadPr } from "./model";
import {
  canMerge,
  didWords,
  failureMessage,
  groupChecks,
  type PrBridge,
  type PrCheck,
  prEntries,
  prHeading,
  type PullRequestSummary,
  summaryLine,
  type ThreadPrsReply,
} from "./pr-model";
import { PrPanel } from "./pr-panel";
import { ThreadSidePanel } from "./side-panel";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const FOLDER = "/work/shop";

function check(overrides: Partial<PrCheck> = {}): PrCheck {
  return {
    name: "test",
    workflow: "CI",
    bucket: "pass",
    state: "SUCCESS",
    link: "https://github.com/acme/shop/actions/runs/1/job/2",
    description: "",
    startedAt: "2026-12-11T10:00:00Z",
    completedAt: "2026-12-11T10:01:30Z",
    ...overrides,
  };
}

const CHECKS: PrCheck[] = [
  check({ name: "lint" }),
  check({
    name: "e2e",
    bucket: "pending",
    state: "IN_PROGRESS",
    completedAt: null,
  }),
  check({
    name: "unit",
    bucket: "fail",
    state: "FAILURE",
    link: "https://github.com/acme/shop/actions/runs/1/job/9",
  }),
  check({ name: "build" }),
  check({ name: "docs", bucket: "skipping", state: "SKIPPED" }),
];

const LISTED: ThreadPrsReply = {
  ok: true,
  state: "prs",
  repo: "acme/shop",
  branch: "feat/cart",
  head: "feat/cart",
  pushed: true,
  onDefault: false,
  prs: [
    {
      number: 12,
      title: "Cart totals",
      state: "open",
      url: "https://github.com/acme/shop/pull/12",
      review: "changes",
      mergeState: "BLOCKED",
      head: "feat/cart",
      base: "main",
      updatedAt: "2026-12-11T10:00:00Z",
      mergedAt: null,
    },
  ],
};

function installBridge(
  prs: ThreadPrsReply = LISTED,
  checks: PrCheck[] = CHECKS,
): Required<PrBridge> {
  const bridge: Required<PrBridge> = {
    threadPullRequests: vi.fn(async () => prs),
    threadPrChecks: vi.fn(async () => ({ ok: true as const, checks })),
    threadCheckLog: vi.fn(async () => ({
      ok: true as const,
      lines: [
        "FAIL cart.test.ts",
        "##[error]Process completed with exit code 1.",
      ],
      cut: false,
    })),
    gitOpenPullRequest: vi.fn(async () => ({ ok: true as const })),
    threadMergePullRequest: vi.fn(async () => ({
      ok: true as const,
      method: "squash" as const,
    })),
    threadPullRequest: vi.fn(
      async (request: { cwd: string; repo: string; number: number }) => ({
        ok: true as const,
        pr: summary({
          number: request.number,
          title: `Chat work ${request.number}`,
          state: "merged",
          url: `https://github.com/${request.repo}/pull/${request.number}`,
        }),
      }),
    ),
  };
  (window as { harbor?: unknown }).harbor = bridge;
  return bridge;
}

function summary(
  overrides: Partial<PullRequestSummary> = {},
): PullRequestSummary {
  return {
    number: 1,
    title: "",
    state: "open",
    url: "",
    review: null,
    mergeState: null,
    head: "fix/todo",
    base: "main",
    updatedAt: null,
    mergedAt: null,
    ...overrides,
  };
}

function chatPr(overrides: Partial<ThreadPr> = {}): ThreadPr {
  const repo = overrides.repo ?? "acme/shop";
  const number = overrides.number ?? 289;
  return {
    repo,
    number,
    url: `https://github.com/${repo}/pull/${number}`,
    firstAt: "2026-12-12T20:01:00.000Z",
    lastAt: "2026-12-12T20:09:00.000Z",
    did: ["opened", "checked", "merged"],
    ...overrides,
  };
}

function renderPanel(
  onSendToChat?: (text: string) => boolean,
  chatPrs: readonly ThreadPr[] | null = null,
): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <PrPanel cwd={FOLDER} chatPrs={chatPrs} onSendToChat={onSendToChat} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  delete (window as { harbor?: unknown }).harbor;
});

describe("the PR model", () => {
  it("sorts failing first, then running, passing, skipped", () => {
    const groups = groupChecks(CHECKS);
    expect(groups.failing.map((each) => each.name)).toEqual(["unit"]);
    expect(groups.running.map((each) => each.name)).toEqual(["e2e"]);
    expect(groups.passing.map((each) => each.name)).toEqual(["build", "lint"]);
    expect(groups.quiet.map((each) => each.name)).toEqual(["docs"]);
  });

  it("sums the checks up in one line", () => {
    expect(summaryLine(groupChecks(CHECKS))).toBe(
      "1 failing, 2 passing, 1 running",
    );
    expect(summaryLine(groupChecks([check(), check({ name: "b" })]))).toBe(
      "All 2 checks passed",
    );
    expect(summaryLine(groupChecks([]))).toBe("No checks on this pull request");
  });

  it("writes a failure for the agent, fenced past any backticks in the log", () => {
    const text = failureMessage(
      { number: 12, title: "Cart totals" },
      check({ name: "unit" }),
      ["a ``` b"],
      true,
    );
    expect(text).toContain(
      'The CI check "unit" (CI) failed on pull request #12',
    );
    expect(text).toContain("````\na ``` b\n````");
    expect(text).toContain("the last 1 lines");
    expect(text).not.toContain("—");
  });
});

describe("the PR panel", () => {
  it("says to open the app in a plain browser", () => {
    renderPanel();
    expect(
      screen.getByText(
        "Open the Harbor app to see this branch's pull requests.",
      ),
    ).toBeInTheDocument();
  });

  it("shows the pull request, the summary, and failing checks first", async () => {
    const bridge = installBridge();
    renderPanel();
    expect(
      await screen.findByText("1 failing, 2 passing, 1 running"),
    ).toBeInTheDocument();
    expect(screen.getByText("Cart totals")).toBeInTheDocument();
    expect(screen.getByText("Changes requested")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Open #12 on GitHub" }),
    ).toHaveAttribute("href", "https://github.com/acme/shop/pull/12");
    const order = [...document.querySelectorAll("[data-bucket]")].map((each) =>
      each.getAttribute("data-bucket"),
    );
    expect(order).toEqual(["fail", "pending"]);
    // Passing and skipped are one folded row until it is opened.
    const folded = screen.getByRole("button", {
      name: "2 passing, 1 skipped or cancelled",
    });
    fireEvent.click(folded);
    expect(
      [...document.querySelectorAll("[data-bucket]")].map((each) =>
        each.getAttribute("data-bucket"),
      ),
    ).toEqual(["fail", "pending", "pass", "pass", "skipping"]);
    expect(bridge.threadPrChecks).toHaveBeenCalledWith({
      cwd: FOLDER,
      repo: "acme/shop",
      number: 12,
    });
  });

  it("opens a failed check to its log and sends it to the chat", async () => {
    const bridge = installBridge();
    const onSendToChat = vi.fn(() => true);
    renderPanel(onSendToChat);
    fireEvent.click(
      await screen.findByRole("button", {
        name: /unit, failed\. Show the log/,
      }),
    );
    expect(await screen.findByText(/FAIL cart\.test\.ts/)).toBeInTheDocument();
    expect(bridge.threadCheckLog).toHaveBeenCalledWith({
      cwd: FOLDER,
      link: "https://github.com/acme/shop/actions/runs/1/job/9",
    });
    fireEvent.click(screen.getByRole("button", { name: "Send to chat" }));
    expect(onSendToChat).toHaveBeenCalledTimes(1);
    const [text] = onSendToChat.mock.calls[0] as unknown as [string];
    expect(text).toContain('"unit" (CI) failed on pull request #12');
    expect(text).toContain("FAIL cart.test.ts");
    expect(
      screen.getByRole("button", { name: "Added to the box" }),
    ).toBeInTheDocument();
  });

  it.each([
    ["no-gh", "Install GitHub's gh tool to see pull requests here."],
    ["signed-out", /Run gh auth login in a terminal/],
    ["no-github-remote", /no remote on GitHub/],
    ["not-a-repo", /not a git repo/],
  ] as const)("says %s in one calm line", async (state, words) => {
    installBridge({ ok: true, state });
    renderPanel();
    expect(await screen.findByText(words)).toBeInTheDocument();
  });

  it("offers GitHub's form when the branch is pushed and has no pull request", async () => {
    const bridge = installBridge({ ...LISTED, prs: [] } as ThreadPrsReply);
    renderPanel();
    expect(
      await screen.findByText("No pull request for feat/cart yet."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open pull request" }));
    await waitFor(() =>
      expect(bridge.gitOpenPullRequest).toHaveBeenCalledWith({ cwd: FOLDER }),
    );
  });

  it("says to push first when the branch is not pushed", async () => {
    installBridge({ ...LISTED, prs: [], pushed: false } as ThreadPrsReply);
    renderPanel();
    expect(
      await screen.findByText(/Push the branch first/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Open pull request" }),
    ).toBeNull();
  });

  it("puts a desktop error in words with Try again", async () => {
    installBridge({
      ok: false,
      error:
        "Harbor could not read the pull requests: GitHub could not be reached.",
    });
    renderPanel();
    expect(
      await screen.findByText(/GitHub could not be reached/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
  });
});

describe("the PR tab", () => {
  const THREAD: AgentThread = {
    id: "t1",
    vendor: "claude",
    originUrl: null,
    repo: "shop",
    branch: "feat/cart",
    cwd: FOLDER,
    at: "2026-12-10T11:10:00.000Z",
    prompts: [{ text: "fix the cart", at: "2026-12-10T11:00:00.000Z" }],
    reply: null,
    delivery: { start: 1, updates: 0, afterCompact: 0, nothingNew: 0 },
  };

  it("is the last tab and carries the failing count", async () => {
    installBridge();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <ThreadSidePanel
          thread={THREAD}
          tab="scripts"
          onTab={vi.fn()}
          running={false}
        />
      </QueryClientProvider>,
    );
    const tab = screen.getAllByRole("tab").at(-1);
    expect(tab).toBeDefined();
    expect(
      await within(tab as HTMLElement).findByText("failing"),
    ).toBeInTheDocument();
    expect(tab).toHaveTextContent("PR1 failing");
  });
});

describe("the pull requests this chat worked on", () => {
  const BRANCH = { repo: "acme/shop", prs: [summary({ number: 76 })] };
  const HEAD = { head: "feat/lynx", repo: "acme/shop" };

  it("lists the chat's first, then the branch's that are not among them", () => {
    const entries = prEntries(
      [
        chatPr({ number: 289 }),
        chatPr({ number: 288, repo: "acme/site", did: ["opened"] }),
        chatPr({ number: 76, did: ["viewed"] }),
      ],
      {
        repo: "acme/shop",
        prs: [summary({ number: 76 }), summary({ number: 70 })],
      },
    );
    expect(entries.map((each) => [each.key, each.did.length > 0])).toEqual([
      ["acme/shop#289", true],
      ["acme/site#288", true],
      ["acme/shop#76", true],
      ["acme/shop#70", false],
    ]);
    expect(entries[2]?.listed?.number).toBe(76);
    expect(entries[0]?.listed).toBeNull();
  });

  it("heads the tab with the chat's count, and the branch's others after it", () => {
    const both = prEntries(
      [chatPr({ number: 289 }), chatPr({ number: 288 })],
      BRANCH,
    );
    expect(prHeading(both, HEAD)).toEqual({
      lead: "2 pull requests from this chat",
      rest: "and 1 from feat/lynx",
    });
    expect(
      prHeading(prEntries([chatPr({ number: 76 })], BRANCH), HEAD),
    ).toEqual({ lead: "1 pull request from this chat", rest: null });
    expect(prHeading(prEntries(null, BRANCH), HEAD)).toEqual({
      lead: "1 pull request",
      rest: "from feat/lynx on acme/shop",
    });
  });

  it("says what the chat did in plain words", () => {
    expect(didWords(["opened", "checked", "merged"])).toBe(
      "Opened, checked and merged in this chat",
    );
    expect(didWords(["viewed"])).toBe("Looked at in this chat");
    expect(didWords(["viewed", "merged"])).toBe("Merged in this chat");
    expect(didWords([])).toBeNull();
  });

  it("shows the chat's merged pull request above the branch's old one, read by number", async () => {
    const bridge = installBridge({
      ...LISTED,
      prs: [
        summary({
          number: 76,
          title: "Old work",
          state: "merged",
          head: "feat/cart",
        }),
      ],
    } as ThreadPrsReply);
    renderPanel(undefined, [chatPr({ number: 289 })]);
    expect(
      await screen.findByText("1 pull request from this chat"),
    ).toBeInTheDocument();
    expect(await screen.findByText("and 1 from feat/cart")).toBeInTheDocument();
    const sections = await screen.findAllByRole("region", {
      name: /Pull request #/,
    });
    expect(sections.map((each) => each.getAttribute("aria-label"))).toEqual([
      "Pull request #289",
      "Pull request #76",
    ]);
    const first = sections[0] as HTMLElement;
    expect(await within(first).findByText("Chat work 289")).toBeInTheDocument();
    expect(
      within(first).getByText("Opened, checked and merged in this chat"),
    ).toBeInTheDocument();
    expect(bridge.threadPullRequest).toHaveBeenCalledWith({
      cwd: FOLDER,
      repo: "acme/shop",
      number: 289,
    });
    await waitFor(() =>
      expect(bridge.threadPrChecks).toHaveBeenCalledWith({
        cwd: FOLDER,
        repo: "acme/shop",
        number: 289,
      }),
    );
  });

  it("names the repo of one in another repo, and shows it while the branch has none", async () => {
    installBridge({ ...LISTED, prs: [] } as ThreadPrsReply);
    renderPanel(undefined, [chatPr({ number: 288, repo: "acme/site" })]);
    expect(
      await screen.findByText("1 pull request from this chat"),
    ).toBeInTheDocument();
    expect(await screen.findByText("Chat work 288")).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Pull request #288" }),
    ).toHaveTextContent("on acme/site");
    expect(screen.queryByText(/No pull request for/)).toBeNull();
  });

  it("still lists them with their links in an app from before the read by number", async () => {
    const bridge: Partial<PrBridge> = installBridge({
      ...LISTED,
      prs: [],
    } as ThreadPrsReply);
    delete bridge.threadPullRequest;
    renderPanel(undefined, [chatPr({ number: 289 })]);
    expect(
      await screen.findByText(
        "Restart Harbor to see this pull request's title and state.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Open #289 on GitHub" }),
    ).toHaveAttribute("href", "https://github.com/acme/shop/pull/289");
  });

  it("keeps the gh line when gh cannot run", async () => {
    installBridge({ ok: true, state: "no-gh" });
    renderPanel(undefined, [chatPr()]);
    expect(
      await screen.findByText(/Install GitHub's gh tool/),
    ).toBeInTheDocument();
  });
});

const HEAD_SHA = "a".repeat(40);

/** An open pull request GitHub can merge now. */
function ready(
  overrides: Partial<PullRequestSummary> = {},
): PullRequestSummary {
  return summary({
    number: 290,
    title: "Merge button in the PR tab",
    state: "open",
    url: "https://github.com/acme/shop/pull/290",
    mergeState: "CLEAN",
    mergeable: "MERGEABLE",
    headSha: HEAD_SHA,
    head: "feat/cart",
    base: "main",
    ...overrides,
  });
}

function listing(pr: PullRequestSummary): ThreadPrsReply {
  return { ...LISTED, ok: true, state: "prs", prs: [pr] } as ThreadPrsReply;
}

const GREEN: PrCheck[] = [
  check({ name: "lint" }),
  check({ name: "unit" }),
  check({ name: "docs", bucket: "skipping", state: "SKIPPED" }),
];

describe("canMerge", () => {
  const passed = { ok: true as const, checks: GREEN };
  it("is true only for an open, mergeable, clean pull request with every check green", () => {
    expect(canMerge(ready(), passed)).toBe(true);
    expect(canMerge(ready({ mergeState: "HAS_HOOKS" }), passed)).toBe(true);
    expect(canMerge(ready(), { ok: true, checks: [] })).toBe(true);
  });

  it("is false for a draft, a closed or merged one, or one GitHub will not merge", () => {
    expect(canMerge(ready({ state: "draft" }), passed)).toBe(false);
    expect(canMerge(ready({ state: "merged" }), passed)).toBe(false);
    expect(canMerge(ready({ state: "closed" }), passed)).toBe(false);
    expect(canMerge(ready({ mergeable: "CONFLICTING" }), passed)).toBe(false);
    expect(canMerge(ready({ mergeable: "UNKNOWN" }), passed)).toBe(false);
    expect(canMerge(ready({ mergeable: undefined }), passed)).toBe(false);
    expect(canMerge(ready({ mergeState: "BLOCKED" }), passed)).toBe(false);
    expect(canMerge(ready({ mergeState: "UNSTABLE" }), passed)).toBe(false);
    expect(canMerge(ready({ headSha: null }), passed)).toBe(false);
    expect(canMerge(null, passed)).toBe(false);
  });

  it("is false while a check fails or runs, or the checks are not read", () => {
    expect(
      canMerge(ready(), {
        ok: true,
        checks: [...GREEN, check({ name: "e2e", bucket: "fail" })],
      }),
    ).toBe(false);
    expect(
      canMerge(ready(), {
        ok: true,
        checks: [...GREEN, check({ name: "e2e", bucket: "pending" })],
      }),
    ).toBe(false);
    expect(canMerge(ready(), undefined)).toBe(false);
    expect(canMerge(ready(), { ok: false, error: "no" })).toBe(false);
  });
});

describe("the Merge button", () => {
  async function shown(): Promise<void> {
    await screen.findByText(/checks passed|failing|running|No checks/);
  }

  it("shows a green Merge on a pull request ready to merge", async () => {
    installBridge(listing(ready()), GREEN);
    renderPanel();
    const button = await screen.findByRole("button", { name: "Merge #290" });
    expect(button).toHaveTextContent("Merge");
    expect(button.className).toContain("bg-[#1f883d]");
    expect(button.className).toContain("text-white");
  });

  it.each([
    ["a draft", ready({ state: "draft" }), GREEN],
    [
      "failing checks",
      ready(),
      [...GREEN, check({ name: "e2e", bucket: "fail", state: "FAILURE" })],
    ],
    [
      "running checks",
      ready(),
      [
        ...GREEN,
        check({
          name: "e2e",
          bucket: "pending",
          state: "IN_PROGRESS",
          completedAt: null,
        }),
      ],
    ],
    [
      "a conflict",
      ready({ mergeable: "CONFLICTING", mergeState: "DIRTY" }),
      GREEN,
    ],
    ["a blocked merge", ready({ mergeState: "BLOCKED" }), GREEN],
  ])("shows no Merge on %s", async (_name, pr, checks) => {
    installBridge(listing(pr), checks);
    renderPanel();
    await shown();
    expect(screen.queryByRole("button", { name: /^Merge #/ })).toBeNull();
  });

  it("keeps Send to chat on a failing check, with no Merge", async () => {
    installBridge(listing(ready()), [
      ...GREEN,
      check({ name: "e2e", bucket: "fail", state: "FAILURE" }),
    ]);
    renderPanel(() => true);
    fireEvent.click(
      await screen.findByRole("button", { name: /e2e, failed\. Show the log/ }),
    );
    expect(
      await screen.findByRole("button", { name: "Send to chat" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Merge #/ })).toBeNull();
  });

  it("asks first, and Esc or Cancel merges nothing", async () => {
    const bridge = installBridge(listing(ready()), GREEN);
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Merge #290" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByText("Merge #290 into main?"),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText("Merge button in the PR tab"),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText("This may deploy, if main deploys."),
    ).toBeInTheDocument();
    // Merge has the focus, so Enter confirms.
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Merge" }),
    );
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Merge #290" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Cancel",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(bridge.threadMergePullRequest).not.toHaveBeenCalled();
  });

  it("merges on confirm, shows Merging..., then reads it again so it shows Merged", async () => {
    let finish: (value: { ok: true; method: "squash" }) => void = () => {};
    const bridge = installBridge(listing(ready()), GREEN);
    bridge.threadMergePullRequest = vi.fn(
      () =>
        new Promise<{ ok: true; method: "squash" }>((resolve) => {
          finish = resolve;
        }),
    );
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Merge #290" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Merge",
      }),
    );
    const running = await screen.findByRole("button", { name: "Merging #290" });
    expect(running).toBeDisabled();
    expect(running).toHaveTextContent("Merging...");
    expect(bridge.threadMergePullRequest).toHaveBeenCalledWith({
      cwd: FOLDER,
      repo: "acme/shop",
      number: 290,
      head: HEAD_SHA,
    });
    bridge.threadPullRequests = vi.fn(async () =>
      listing(ready({ state: "merged", mergeState: "UNKNOWN" })),
    );
    finish({ ok: true, method: "squash" });
    expect(await screen.findByText("Merged")).toBeInTheDocument();
    expect(bridge.threadPullRequests).toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith("Merged #290 into main");
    expect(screen.queryByRole("button", { name: /^Merg/ })).toBeNull();
  });

  it("says in plain words why a merge failed, and keeps the button to try again", async () => {
    const bridge = installBridge(listing(ready()), GREEN);
    bridge.threadMergePullRequest = vi.fn(async () => ({
      ok: false as const,
      error:
        'Harbor could not merge #290 into main: GitHub said "the base branch policy prohibits the merge". Open it on GitHub to see what blocks it, then try again.',
    }));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Merge #290" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Merge",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "base branch policy prohibits the merge",
    );
    expect(screen.getByRole("button", { name: "Merge #290" })).toBeEnabled();
  });
});
