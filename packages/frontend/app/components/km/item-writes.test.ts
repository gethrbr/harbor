// The manager's writes on S2's item routes: the request each write sends,
// Harbor's side alone or through the Harbor app, and the /applied report.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  HarborBridge,
  KnowledgeItemView,
} from "@/lib/api/knowledge-contract";
import { ITEM_BULK_MAX } from "@/lib/api/knowledge-contract";

import { CancelledError } from "./api";
import {
  EXPIRED,
  EXPIRED_UNWRITTEN,
  FILE_CHANGED,
  NEEDS_APP,
  PartialWriteError,
  requestsFor,
  WidenError,
  writeItems,
  writeNeedsApp,
} from "./item-writes";
import { fakeApi, fixtures } from "./test-kit";

const hoisted = vi.hoisted(() => ({ api: null as unknown }));
type Api = ReturnType<typeof fakeApi>;
const api = (): Api => hoisted.api as Api;

vi.mock("@/lib/api/axios", () => ({
  default: {
    get: (...args: Parameters<Api["get"]>) => api().get(...args),
    post: (...args: Parameters<Api["post"]>) => api().post(...args),
    patch: (...args: Parameters<Api["patch"]>) => api().patch(...args),
    delete: (...args: Parameters<Api["delete"]>) => api().delete(...args),
  },
}));

const items = fixtures.views("multi").items;
const byText = (text: string): KnowledgeItemView => {
  const item = items.find((i) => i.text === text);
  if (!item) throw new Error(`no "${text}" in the fixture`);
  return item;
};
const VITEST = byText("Tests run on vitest: pnpm test");
const SNAPSHOT = byText("Snapshot tests are not allowed");
const PLAIN = byText("Write in plain words; one idea per sentence");
const AGENTS_MD = "/Users/dev/code/shop-web/AGENTS.md";

function fakeBridge(over: Partial<HarborBridge> = {}): HarborBridge {
  const bridge: HarborBridge = {
    scanNow: vi.fn(async () => {}),
    applyChanges: vi.fn(async () => ({ ok: true })),
    undo: vi.fn(async () => ({ ok: true })),
    openPath: vi.fn(),
    ...over,
  };
  window.harbor = bridge;
  return bridge;
}

const sent = () =>
  api().calls.map(({ method, url, body }) => ({ method, url, body }));

beforeEach(() => {
  hoisted.api = fakeApi();
});
afterEach(() => {
  delete window.harbor;
});

describe("the request each write sends", () => {
  it("add: one POST with the text and its target", async () => {
    await writeItems({
      type: "add",
      text: "Ask first",
      target: { kind: "harbor", repoId: null },
    });
    expect(sent()).toEqual([
      {
        method: "post",
        url: "/knowledge/items",
        body: { text: "Ask first", target: { kind: "harbor", repoId: null } },
      },
    ]);
  });

  it("remove one: a DELETE; remove many: one bulk delete", async () => {
    await writeItems({ type: "remove", items: [SNAPSHOT] });
    expect(sent()).toEqual([
      {
        method: "delete",
        url: `/knowledge/items/${SNAPSHOT.id}`,
        body: undefined,
      },
    ]);
    hoisted.api = fakeApi();
    fakeBridge();
    await writeItems({ type: "remove", items: [SNAPSHOT, VITEST] });
    expect(sent()[0]).toEqual({
      method: "post",
      url: "/knowledge/items/bulk",
      body: { ids: [SNAPSHOT.id, VITEST.id], action: "delete" },
    });
  });

  it("more than the bulk limit is split into several bulk requests", () => {
    const many = Array.from({ length: ITEM_BULK_MAX + 1 }, (_, n) => ({
      ...SNAPSHOT,
      id: `id-${n}`,
    }));
    expect(requestsFor({ type: "remove", items: many })).toHaveLength(2);
  });

  it("move to own-project: one request per project, each to Harbor there", async () => {
    fakeBridge();
    await writeItems({
      type: "move",
      items: [VITEST, PLAIN],
      to: "own-project",
    });
    expect(
      sent()
        .filter((c) => c.url.endsWith("/move"))
        .map((c) => [c.url, c.body]),
    ).toEqual([
      [
        `/knowledge/items/${VITEST.id}/move`,
        { to: { kind: "harbor", repoId: "shop-web" } },
      ],
      [
        `/knowledge/items/${PLAIN.id}/move`,
        { to: { kind: "harbor", repoId: "docs" } },
      ],
    ]);
  });

  it("move many to one file: one bulk move", async () => {
    fakeBridge();
    const other = byText("Mock the API with msw, never by stubbing fetch");
    await writeItems({
      type: "move",
      items: [VITEST, other],
      to: { kind: "file", path: AGENTS_MD },
    });
    expect(sent()[0]).toEqual({
      method: "post",
      url: "/knowledge/items/bulk",
      body: {
        ids: [VITEST.id, other.id],
        action: "move",
        to: { kind: "file", path: AGENTS_MD },
      },
    });
  });

  it("a rule already where it is going is not sent, as the server would refuse it", () => {
    const requests = requestsFor({
      type: "move",
      items: [VITEST, SNAPSHOT],
      to: { kind: "file", path: VITEST.source.path },
    });
    expect(requests.map((r) => r.rules)).toEqual([1]);
  });

  it("a pick that is all in place already sends nothing", async () => {
    const outcome = await writeItems({
      type: "move",
      items: [
        {
          ...SNAPSHOT,
          source: { kind: "harbor", path: "harbor:x", line: null },
        },
      ],
      to: "own-project",
    });
    expect(sent()).toEqual([]);
    expect(outcome).toEqual({ historyIds: [], wroteFiles: false, placed: [] });
  });
});

describe("give and move: one POST /items/relocate, decided by the server", () => {
  it("sends the ids and where, and the app writes what the server answers", async () => {
    const bridge = fakeBridge();
    const outcome = await writeItems({
      type: "relocate",
      items: [VITEST],
      to: { kind: "agent", agent: "codex" },
    });
    expect(sent().filter((c) => c.method === "post")).toEqual([
      {
        method: "post",
        url: "/knowledge/items/relocate",
        body: { ids: [VITEST.id], to: { kind: "agent", agent: "codex" } },
      },
      {
        method: "post",
        url: "/knowledge/items/edits/e2/applied",
        body: { ok: true },
      },
    ]);
    expect(bridge.applyChanges).toHaveBeenCalledTimes(1);
    expect(outcome.placed).toEqual([{ kind: "file", path: AGENTS_MD }]);
  });

  it("a question from the server writes nothing and comes back as a WidenError", async () => {
    const bridge = fakeBridge();
    const post = api().post;
    api().post = async (url: string, body: unknown) => {
      if (url !== "/knowledge/items/relocate") return post(url, body);
      api().calls.push({ method: "post", url, body });
      const widen = (body as { widen?: boolean }).widen === true;
      return {
        data: {
          changes: [],
          historyId: widen ? "h-items" : null,
          editId: null,
          placed: [{ kind: "harbor", repoId: "shop-web" }],
          summary: "Gave 1 rule to every agent",
          widen: widen
            ? null
            : { folders: ["packages/api"], message: "Only for packages/api." },
        },
      };
    };
    const write = {
      type: "relocate" as const,
      items: [VITEST],
      to: { kind: "own-project" as const },
    };
    const asked = await writeItems(write).catch((error: unknown) => error);
    expect(asked).toBeInstanceOf(WidenError);
    expect((asked as WidenError).folders).toEqual(["packages/api"]);
    expect(bridge.applyChanges).not.toHaveBeenCalled();
    const done = await writeItems({ ...write, widen: true });
    expect(done.historyIds).toEqual(["h-items"]);
    expect(sent().at(-1)?.body).toEqual({
      ids: [VITEST.id],
      to: { kind: "own-project" },
      widen: true,
    });
  });

  it("needs the app unless every rule is Harbor's and stays in Harbor", () => {
    const harborRule = {
      ...SNAPSHOT,
      source: { kind: "harbor" as const, path: "harbor:x", line: null },
    };
    expect(
      writeNeedsApp({
        type: "relocate",
        items: [harborRule],
        to: { kind: "harbor", repoId: null },
      }),
    ).toBe(false);
    expect(
      writeNeedsApp({
        type: "relocate",
        items: [harborRule],
        to: { kind: "agent", agent: "codex" },
      }),
    ).toBe(true);
    expect(
      writeNeedsApp({
        type: "relocate",
        items: [VITEST],
        to: { kind: "own-project" },
      }),
    ).toBe(true);
    // Given to every agent, a rule goes into the rules files the other
    // agents read, so the app writes them.
    expect(
      writeNeedsApp({
        type: "relocate",
        items: [VITEST],
        to: { kind: "every-agent" },
      }),
    ).toBe(true);
  });
});

describe("Harbor's side and the Harbor app's", () => {
  it("a Harbor-only write needs no app and returns its History entry", async () => {
    expect(writeNeedsApp({ type: "remove", items: [SNAPSHOT] })).toBe(false);
    const outcome = await writeItems({ type: "remove", items: [SNAPSHOT] });
    expect(outcome).toEqual({
      historyIds: ["h-items"],
      wroteFiles: false,
      placed: [],
    });
    expect(sent().some((c) => c.url.includes("/edits/"))).toBe(false);
  });

  it("a write to a file without the app sends nothing", async () => {
    await expect(
      writeItems({ type: "remove", items: [VITEST] }),
    ).rejects.toThrow(NEEDS_APP);
    await expect(
      writeItems({
        type: "add",
        text: "x",
        target: { kind: "file", path: AGENTS_MD },
      }),
    ).rejects.toThrow(NEEDS_APP);
    expect(sent()).toEqual([]);
  });

  it("every skill file write needs the app, and sends nothing without it", async () => {
    const path = "/Users/dev/.claude/skills/old/SKILL.md";
    const skillWrites = [
      { type: "skill-edit", path, text: "x" },
      {
        type: "skill-new",
        skill: { name: "new", description: "d", body: "", repoId: null },
      },
      { type: "skill-remove", path },
      { type: "skill-move", path, repoId: "shop-web" },
    ] as const;
    for (const write of skillWrites) {
      expect(writeNeedsApp(write)).toBe(true);
      await expect(writeItems(write)).rejects.toThrow(NEEDS_APP);
    }
    expect(sent()).toEqual([]);
  });

  it("with the app: the app writes the file, then /applied records it", async () => {
    const bridge = fakeBridge();
    const outcome = await writeItems({ type: "remove", items: [VITEST] });
    expect(bridge.applyChanges).toHaveBeenCalledWith([
      expect.objectContaining({ type: "file-edit", path: VITEST.source.path }),
    ]);
    expect(sent().at(-1)).toEqual({
      method: "post",
      url: "/knowledge/items/edits/e2/applied",
      body: { ok: true },
    });
    expect(outcome).toEqual({
      historyIds: ["h-edit-e2"],
      wroteFiles: true,
      placed: [],
    });
  });

  it("turned down in the app: /applied hears why, and the write fails", async () => {
    fakeBridge({
      applyChanges: vi.fn(async () => ({ ok: false, error: "you said no" })),
    });
    await expect(
      writeItems({ type: "remove", items: [VITEST] }),
    ).rejects.toThrow(/you said no/);
    expect(sent().at(-1)).toEqual({
      method: "post",
      url: "/knowledge/items/edits/e2/applied",
      body: { ok: false, error: "you said no" },
    });
  });

  it("an app reason that ends in a full stop is not given a second one", async () => {
    fakeBridge({
      applyChanges: vi.fn(async () => ({
        ok: false,
        error: "Scan again, then try once more.",
      })),
    });
    await expect(
      writeItems({ type: "remove", items: [VITEST] }),
    ).rejects.toThrow(
      "The files were not changed: Scan again, then try once more. Your rules are as they were; try again.",
    );
  });

  it("Cancel in the app: Harbor takes its side back, and the write ends as a Cancel", async () => {
    const CANCEL = "Nothing was changed: you chose Cancel.";
    fakeBridge({
      applyChanges: vi.fn(async () => ({
        ok: false,
        cancelled: true as const,
        error: CANCEL,
      })),
    });
    await expect(
      writeItems({ type: "remove", items: [VITEST] }),
    ).rejects.toBeInstanceOf(CancelledError);
    // The server hears a plain "not written", with no new field.
    expect(sent().at(-1)).toEqual({
      method: "post",
      url: "/knowledge/items/edits/e2/applied",
      body: { ok: false, error: CANCEL },
    });
  });

  it("the app throwing counts as not written, and /applied hears it", async () => {
    fakeBridge({
      applyChanges: vi.fn(async () => {
        throw new Error("window closed");
      }),
    });
    await expect(
      writeItems({ type: "remove", items: [VITEST] }),
    ).rejects.toThrow(/not changed/);
    expect(sent().at(-1)).toEqual({
      method: "post",
      url: "/knowledge/items/edits/e2/applied",
      body: {
        ok: false,
        error: expect.stringContaining("window closed"),
      },
    });
  });

  it("a 409: nothing is written, and Harbor reads the file again", async () => {
    const bridge = fakeBridge();
    api().delete = async () => {
      throw Object.assign(new Error("Request failed with status code 409"), {
        isAxiosError: true,
        response: { status: 409, data: {} },
      });
    };
    await expect(
      writeItems({ type: "remove", items: [VITEST] }),
    ).rejects.toThrow(FILE_CHANGED);
    expect(bridge.scanNow).toHaveBeenCalled();
    expect(bridge.applyChanges).not.toHaveBeenCalled();
  });

  it("the fake refuses a body S2's schemas would refuse", async () => {
    await expect(
      api().post("/knowledge/items/bulk", { itemIds: [SNAPSHOT.id] }),
    ).rejects.toThrow(/400/);
    await expect(
      api().post("/knowledge/items", { text: "x", to: { kind: "harbor" } }),
    ).rejects.toThrow(/400/);
  });
});

describe("when a write is refused partway or late", () => {
  const refused = (status: number, message?: string): Error =>
    Object.assign(new Error(`Request failed with status code ${status}`), {
      isAxiosError: true,
      response: { status, data: message ? { message } : {} },
    });

  it("a 409 says the server's reason, and Harbor reads the files again", async () => {
    const bridge = fakeBridge();
    const waiting =
      "A change to this rule is waiting for the Harbor app. Let it finish, then try again.";
    api().delete = async () => {
      throw refused(409, waiting);
    };
    await expect(
      writeItems({ type: "remove", items: [VITEST] }),
    ).rejects.toThrow(waiting);
    expect(bridge.scanNow).toHaveBeenCalled();
  });

  it("a later request failing keeps the first one's History, with how many landed", async () => {
    fakeBridge();
    const post = api().post;
    api().post = async (url: string, body: unknown) => {
      if (url === `/knowledge/items/${PLAIN.id}/move`) {
        throw refused(
          409,
          "Harbor does not have the text of docs/CLAUDE.md. Scan again, then try again.",
        );
      }
      return post(url, body);
    };
    const failure = await writeItems({
      type: "move",
      items: [VITEST, PLAIN],
      to: "own-project",
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PartialWriteError);
    const partial = failure as PartialWriteError;
    expect(partial.done).toBe(1);
    expect(partial.total).toBe(2);
    expect(partial.outcome).toEqual({
      historyIds: ["h-edit-e2"],
      wroteFiles: true,
      placed: [],
    });
    expect(partial.message).toMatch(/does not have the text/);
  });

  it("the first request failing is a plain failure: nothing landed", async () => {
    fakeBridge();
    api().post = async () => {
      throw refused(409);
    };
    const failure = await writeItems({
      type: "move",
      items: [VITEST, PLAIN],
      to: "own-project",
    }).catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(PartialWriteError);
    expect((failure as Error).message).toBe(FILE_CHANGED);
  });

  // The real axios error carries what was posted, as JSON text.
  const expired = (body: unknown): Error =>
    Object.assign(refused(404), { config: { data: JSON.stringify(body) } });

  it("an /applied 404 after the app wrote: the files changed, not in History, and Harbor reads again", async () => {
    const bridge = fakeBridge();
    const post = api().post;
    api().post = async (url: string, body: unknown) => {
      if (url.endsWith("/applied")) throw expired(body);
      return post(url, body);
    };
    await expect(
      writeItems({ type: "remove", items: [VITEST] }),
    ).rejects.toThrow(EXPIRED);
    expect(EXPIRED).toMatch(/^The files changed/);
    expect(bridge.applyChanges).toHaveBeenCalledTimes(1);
    expect(bridge.scanNow).toHaveBeenCalled();
  });

  it("an /applied 404 when the app did not write: nothing changed", async () => {
    const bridge = fakeBridge({
      applyChanges: vi.fn(async () => ({ ok: false, error: "closed" })),
    });
    const post = api().post;
    api().post = async (url: string, body: unknown) => {
      if (url.endsWith("/applied")) throw expired(body);
      return post(url, body);
    };
    await expect(
      writeItems({ type: "remove", items: [VITEST] }),
    ).rejects.toThrow(EXPIRED_UNWRITTEN);
    expect(bridge.scanNow).toHaveBeenCalled();
  });
});
