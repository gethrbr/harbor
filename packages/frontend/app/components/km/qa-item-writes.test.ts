// QA: the manager's writes when the server or the app misbehaves partway.
// The server is a hand-written stub here, so each test says exactly what it answers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  HarborBridge,
  ItemWriteResponse,
  KnowledgeItemView,
} from "@/lib/api/knowledge-contract";
import { ITEM_BULK_MAX } from "@/lib/api/knowledge-contract";

import { PartialWriteError, requestsFor, writeItems } from "./item-writes";
import { fixtures } from "./test-kit";

interface Call {
  method: "post" | "delete";
  url: string;
  body?: unknown;
}

const hoisted = vi.hoisted(() => ({
  calls: [] as Call[],
  answer: null as unknown as (call: Call) => Promise<{ data: unknown }>,
}));

vi.mock("@/lib/api/axios", () => ({
  default: {
    post: (url: string, body: unknown) => {
      const call: Call = { method: "post", url, body };
      hoisted.calls.push(call);
      return hoisted.answer(call);
    },
    delete: (url: string) => {
      const call: Call = { method: "delete", url };
      hoisted.calls.push(call);
      return hoisted.answer(call);
    },
  },
}));

/** An axios-shaped refusal, as the backend's error handler sends it. */
function refusal(status: number, message: string): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, data: { status: "fail", message } },
  });
}

const harborOnly = (historyId: string): { data: ItemWriteResponse } => ({
  data: { changes: [], historyId, editId: null },
});

const base = fixtures.views("multi").items[0]!;
function fileRule(
  n: number,
  repoId: string | null = "shop-web",
): KnowledgeItemView {
  return {
    ...base,
    id: `file-${n}`,
    text: `File rule ${n}`,
    source: {
      kind: "claude-md",
      path: "/Users/dev/code/shop-web/CLAUDE.md",
      line: n + 1,
    },
    repoId,
  };
}
function harborRule(n: number, repoId: string | null): KnowledgeItemView {
  return {
    ...base,
    id: `harbor-${n}`,
    text: `Harbor rule ${n}`,
    source: { kind: "harbor", path: `harbor:rule-${n}`, line: null },
    repoId,
  };
}

function installBridge(): HarborBridge {
  const bridge: HarborBridge = {
    scanNow: vi.fn(async () => {}),
    applyChanges: vi.fn(async () => ({ ok: true })),
    undo: vi.fn(async () => ({ ok: true })),
    openPath: vi.fn(),
  };
  window.harbor = bridge;
  return bridge;
}

beforeEach(() => {
  hoisted.calls = [];
  installBridge();
});

afterEach(() => {
  delete window.harbor;
});

describe("a bulk write across chunks", () => {
  it("1,001 harbor rules removed: the second chunk's 409 keeps the first chunk's Undo and says the server's reason", async () => {
    const rules = Array.from({ length: ITEM_BULK_MAX * 2 + 1 }, (_, n) =>
      harborRule(n, null),
    );
    let n = 0;
    hoisted.answer = async () => {
      n += 1;
      if (n === 2)
        throw refusal(
          409,
          "A change to one of these rules is waiting for the Harbor app.",
        );
      return harborOnly(`h-${n}`);
    };
    const error = await writeItems({ type: "remove", items: rules }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(PartialWriteError);
    const partial = error as PartialWriteError;
    expect(partial.done).toBe(ITEM_BULK_MAX);
    expect(partial.total).toBe(ITEM_BULK_MAX * 2 + 1);
    expect(partial.outcome.historyIds).toEqual(["h-1"]);
    expect(partial.message).toBe(
      "A change to one of these rules is waiting for the Harbor app.",
    );
    // The third chunk is never sent once the second was refused.
    expect(hoisted.calls).toHaveLength(2);
  });

  it("splits 1,001 ids into chunks of at most 500, each id sent once", () => {
    const rules = Array.from({ length: ITEM_BULK_MAX * 2 + 1 }, (_, n) =>
      harborRule(n, null),
    );
    const requests = requestsFor({ type: "remove", items: rules });
    expect(requests.map((r) => r.rules)).toEqual([500, 500, 1]);
  });
});

describe("a move to each rule's own project, from several projects", () => {
  it("a rule already in Harbor in its project does not stop the others from moving", async () => {
    // Two projects: in shop-api the pick is one rule that is already a Harbor
    // rule there; in shop-web, a file rule. Bulk skips rules already in place,
    // so a one-rule group must not fail the whole write on its own.
    const already = harborRule(1, "shop-api");
    const moving = fileRule(2, "shop-web");
    hoisted.answer = async (call) => {
      if (call.url.endsWith(`/${already.id}/move`)) {
        throw refusal(400, '"Harbor rule 1" is already in Harbor.');
      }
      return harborOnly("h-moved");
    };
    const outcome = await writeItems({
      type: "move",
      items: [already, moving],
      to: "own-project",
    });
    expect(outcome.historyIds).toEqual(["h-moved"]);
  });

  it("never sends a project rule to every project when moving to its own project", () => {
    const requests = requestsFor({
      type: "move",
      items: [
        fileRule(1, "shop-web"),
        fileRule(2, "shop-api"),
        fileRule(3, null),
      ],
      to: "own-project",
    });
    expect(requests).toHaveLength(3);
  });
});

describe("the app's write reported too late", () => {
  it("a file rule moved into Harbor whose /applied comes back 404 does not tell the person the change stands", async () => {
    // The move removes the line from the file (the app wrote it) and made the
    // Harbor rule. The edit expired, so Harbor takes its rule back: the rule
    // is now in neither place. The message must not say the change was kept.
    const moving = fileRule(4, "shop-web");
    hoisted.answer = async (call) => {
      if (call.url.endsWith("/applied"))
        throw refusal(404, "Harbor has no edit waiting with that id.");
      return {
        data: {
          changes: [
            {
              type: "file-edit",
              path: moving.source.path,
              before: "a\n",
              after: "\n",
            },
          ],
          historyId: null,
          editId: "edit-1",
        },
      };
    };
    const error = (await writeItems({
      type: "move",
      items: [moving],
      to: { kind: "harbor", repoId: "shop-web" },
    }).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).not.toMatch(/keeps the change/);
    expect(error.message).toMatch(/File rule 4|not in Harbor|lost|put back/i);
  });
});
