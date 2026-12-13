/**
 * A long chat stays quick: of 1,500 messages it draws the newest first, a
 * streamed chunk of the live answer redraws only the live answer, and the
 * chat read again after an answer redraws only what is new. "Show earlier"
 * and find draw the rest. The times are logged for the record; the budgets
 * are loose so a slow CI box does not fail them, while the row counts are exact.
 */
import { createElement, Profiler, type ProfilerOnRenderCallback } from "react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { type AgentThread, chatLines, type ThreadMessage } from "./model";
import { FIND_EVENT } from "./thread-find";
import { FIRST_DRAW_LINES, ThreadView } from "./thread-view";
import type { LiveRun } from "./use-thread-run";

const counter = vi.hoisted(() => ({ rows: 0 }));

// Counts every draw of a reply's words, the costliest part of a row.
vi.mock("./reply-markdown", async (original) => {
  const real = await original<typeof import("./reply-markdown")>();
  function CountedReply(
    props: React.ComponentProps<typeof real.ReplyMarkdown>,
  ): React.ReactElement {
    counter.rows += 1;
    return createElement(real.ReplyMarkdown, props);
  }
  return { ...real, ReplyMarkdown: CountedReply };
});

vi.mock("@/components/km/api", () => ({
  useSummary: () => ({ data: { repos: [] } }),
  useKnowledgeItems: () => ({ data: [] }),
}));

const MESSAGES = 1_500;

const REPLY = [
  "Fixed the cart total in `src/cart/total.ts`. The bug was a float sum:",
  "",
  "```ts",
  "const total = items.reduce((sum, item) => sum + item.cents, 0);",
  "```",
  "",
  "- added a test in `cart.test.ts`",
  "- ran **all** tests, green",
].join("\n");

function longChat(): ThreadMessage[] {
  const start = Date.parse("2026-12-01T09:00:00.000Z");
  return Array.from({ length: MESSAGES }, (_, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("agent" as const),
    text:
      index % 2 === 0 ? `Step ${index}: now fix the next thing please` : REPLY,
    at: new Date(start + index * 30_000).toISOString(),
  }));
}

const THREAD: AgentThread = {
  id: "claude-long",
  vendor: "claude",
  originUrl: null,
  repo: "shop",
  branch: "main",
  cwd: "/Users/me/shop",
  at: "2026-12-10T11:00:00.000Z",
  prompts: [],
  reply: null,
  delivery: { start: 0, updates: 0, afterCompact: 0, nothingNew: 0 },
};

const COMPOSER = { disabledReason: null, hint: null, send: vi.fn() };

function liveWith(text: string): LiveRun {
  return {
    prompt: "one more step",
    sentAt: new Date(Date.now() - 60_000).toISOString(),
    parts: [{ kind: "text", text, growing: "k1" }],
    running: true,
    error: null,
  };
}

describe("a long chat", () => {
  it(`draws ${MESSAGES.toLocaleString("en-US")} messages, and a streamed chunk redraws none of them`, () => {
    const lines = chatLines(longChat(), []);
    const client = new QueryClient();
    const timings: { phase: string; ms: number }[] = [];
    const onRender: ProfilerOnRenderCallback = (_id, phase, actualMs) => {
      timings.push({ phase, ms: actualMs });
    };
    const view = (live: LiveRun): React.ReactElement => (
      <QueryClientProvider client={client}>
        <Profiler id="thread" onRender={onRender}>
          <ThreadView
            thread={THREAD}
            title="Long"
            lines={lines}
            note={null}
            live={live}
            composer={COMPOSER}
          />
        </Profiler>
      </QueryClientProvider>
    );

    const wall = performance.now();
    const { rerender } = render(view(liveWith("Working")));
    const mountWall = performance.now() - wall;
    const mount = timings.find((each) => each.phase === "mount")?.ms ?? 0;
    // The newest lines only: half of them are replies.
    expect(counter.rows).toBeLessThanOrEqual(FIRST_DRAW_LINES / 2 + 1);
    expect(
      screen.getByText(/^Show [\d,]+ earlier messages$/),
    ).toBeInTheDocument();

    // Ten streamed chunks, as the live answer redraws once a frame.
    const deltas: number[] = [];
    let drawn = 0;
    let text = "Working";
    for (let chunk = 0; chunk < 10; chunk += 1) {
      text += ` on step ${chunk}`;
      counter.rows = 0;
      timings.length = 0;
      rerender(view(liveWith(text)));
      deltas.push(timings.reduce((sum, each) => sum + each.ms, 0));
      drawn = Math.max(drawn, counter.rows);
    }
    const median = [...deltas].sort((a, b) => a - b)[5] ?? 0;

    // The answer ends and the chat is read again: new objects, the same words,
    // two more messages at the foot.
    const reread = chatLines(
      [
        ...longChat().map((message) => ({ ...message })),
        { role: "user", text: "one more step", at: null },
        { role: "agent", text: REPLY, at: null },
      ],
      [],
    );
    counter.rows = 0;
    timings.length = 0;
    rerender(
      <QueryClientProvider client={client}>
        <Profiler id="thread" onRender={onRender}>
          <ThreadView
            thread={THREAD}
            title="Long"
            lines={reread}
            note={null}
            live={null}
            composer={COMPOSER}
          />
        </Profiler>
      </QueryClientProvider>,
    );
    const rereadMs = timings.reduce((sum, each) => sum + each.ms, 0);
    const rereadRows = counter.rows;

    // "Show earlier" draws the whole chat.
    counter.rows = 0;
    timings.length = 0;
    fireEvent.click(screen.getByText(/^Show [\d,]+ earlier messages$/));
    const allMs = timings.reduce((sum, each) => sum + each.ms, 0);
    expect(counter.rows).toBeGreaterThanOrEqual(
      MESSAGES / 2 - FIRST_DRAW_LINES,
    );
    expect(screen.queryByText(/earlier message/)).not.toBeInTheDocument();

    // The numbers, for the record.
    process.stdout.write(
      `[scale] ${MESSAGES} messages: mount ${mount.toFixed(0)}ms (wall ${mountWall.toFixed(0)}ms); ` +
        `streamed chunk median ${median.toFixed(1)}ms, max ${Math.max(...deltas).toFixed(1)}ms; ` +
        `reply rows redrawn per chunk: ${drawn}; ` +
        `chat read again ${rereadMs.toFixed(0)}ms, reply rows redrawn: ${rereadRows}; ` +
        `"Show earlier" ${allMs.toFixed(0)}ms\n`,
    );
    // The counts are the guarantee; the times above are printed only, since a
    // busy machine (the whole suite at once, CI) makes any time limit flaky.
    // Only the live answer's own words draw again.
    expect(drawn).toBeLessThanOrEqual(1);
    // Reading the chat again draws only what is new at the foot.
    expect(rereadRows).toBeLessThanOrEqual(2);
  }, 120_000);
});

describe("find in a long chat", () => {
  it("draws the whole chat when find opens, since find reads what is drawn", () => {
    const lines = chatLines(longChat(), []);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ThreadView
          thread={THREAD}
          title="Long"
          lines={lines}
          note={null}
          live={null}
          composer={COMPOSER}
        />
      </QueryClientProvider>,
    );
    expect(
      screen.queryByText("Step 0: now fix the next thing please"),
    ).toBeNull();
    act(() => {
      window.dispatchEvent(new Event(FIND_EVENT));
    });
    expect(
      screen.getByText("Step 0: now fix the next thing please"),
    ).toBeInTheDocument();
  }, 120_000);
});
