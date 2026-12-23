import { describe, expect, test } from "bun:test";
import { selectPeekItems, formatPeekJson, formatPeekHuman, readPeek } from "./peek";
import type { Turn, ThreadItem, Thread } from "../types";

function userItem(text: string, id: string = "u1"): ThreadItem {
  return {
    type: "userMessage",
    id,
    content: [{ type: "text", text }],
  } as ThreadItem;
}

function agentItem(text: string, id: string = "a1"): ThreadItem {
  return { type: "agentMessage", id, text } as ThreadItem;
}

function reasoningItem(id: string = "r1"): ThreadItem {
  return { type: "reasoning", id, summary: ["..."], content: ["..."] } as ThreadItem;
}

function turn(items: ThreadItem[], status: Turn["status"] = "completed"): Turn {
  return { id: "t1", items, status, error: null };
}

describe("selectPeekItems", () => {
  test("default mode returns last N message items only", () => {
    const turns = [turn([userItem("hi"), reasoningItem(), agentItem("hello")])];
    const result = selectPeekItems(turns, 2, false);
    expect(result.items).toHaveLength(2);
    expect(result.items.map((i) => i.type)).toEqual(["userMessage", "agentMessage"]);
    expect(result.totalItems).toBe(2);
  });

  test("default mode trims to last N when more messages exist", () => {
    const turns = [
      turn([userItem("q1", "u1"), agentItem("a1", "a1")]),
      turn([userItem("q2", "u2"), agentItem("a2", "a2")]),
    ];
    const result = selectPeekItems(turns, 2, false);
    expect(result.items).toHaveLength(2);
    expect((result.items[0] as any).id).toBe("u2");
    expect((result.items[1] as any).id).toBe("a2");
  });

  test("--full includes all item types", () => {
    const turns = [turn([userItem("hi"), reasoningItem(), agentItem("hello")])];
    const result = selectPeekItems(turns, 10, true);
    expect(result.items).toHaveLength(3);
    expect(result.items.map((i) => i.type)).toEqual(["userMessage", "reasoning", "agentMessage"]);
    expect(result.totalItems).toBe(3);
  });

  test("truncated=true when limit < eligible items", () => {
    const turns = [
      turn([userItem("q1", "u1"), agentItem("a1", "a1")]),
      turn([userItem("q2", "u2"), agentItem("a2", "a2")]),
    ];
    const result = selectPeekItems(turns, 2, false);
    expect(result.truncated).toBe(true);
    expect(result.totalItems).toBe(4);
  });

  test("truncated=false when fewer items than limit", () => {
    const turns = [turn([userItem("only")])];
    const result = selectPeekItems(turns, 10, false);
    expect(result.truncated).toBe(false);
    expect(result.items).toHaveLength(1);
  });

  test("preserves item order across turns", () => {
    const turns = [
      turn([userItem("first", "u1"), agentItem("ans1", "a1")]),
      turn([userItem("second", "u2"), agentItem("ans2", "a2")]),
    ];
    const result = selectPeekItems(turns, 4, false);
    expect(result.items.map((i: any) => i.id)).toEqual(["u1", "a1", "u2", "a2"]);
  });

  test("empty turns returns empty selection", () => {
    const result = selectPeekItems([], 2, false);
    expect(result.items).toHaveLength(0);
    expect(result.totalItems).toBe(0);
    expect(result.truncated).toBe(false);
  });

  test("incomplete latest turn does not backfill previous turn's agent reply", () => {
    const turns = [
      turn([userItem("q1", "u1"), agentItem("a1", "a1")], "completed"),
      turn([userItem("q2", "u2")], "inProgress"),
    ];
    const result = selectPeekItems(turns, 2, false);
    expect(result.items).toHaveLength(1);
    expect((result.items[0] as any).id).toBe("u2");
    expect(result.totalItems).toBe(1);
    expect(result.truncated).toBe(false);
  });

  test("interrupted latest turn restricts pool to that turn", () => {
    const turns = [
      turn([userItem("q1", "u1"), agentItem("a1", "a1")], "completed"),
      turn([userItem("q2", "u2")], "interrupted"),
    ];
    const result = selectPeekItems(turns, 10, false);
    expect(result.items.map((i: any) => i.id)).toEqual(["u2"]);
  });

  test("failed latest turn restricts pool to that turn", () => {
    const turns = [
      turn([userItem("q1", "u1"), agentItem("a1", "a1")], "completed"),
      turn([userItem("q2", "u2")], "failed"),
    ];
    const result = selectPeekItems(turns, 10, false);
    expect(result.items.map((i: any) => i.id)).toEqual(["u2"]);
  });

  test("completed latest turn allows cross-turn slicing as before", () => {
    const turns = [
      turn([userItem("q1", "u1"), agentItem("a1", "a1")], "completed"),
      turn([userItem("q2", "u2"), agentItem("a2", "a2")], "completed"),
    ];
    const result = selectPeekItems(turns, 4, false);
    expect(result.items.map((i: any) => i.id)).toEqual(["u1", "a1", "u2", "a2"]);
  });
});

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thr_abc",
    preview: "auth refactor",
    modelProvider: "gpt-5",
    createdAt: 1700000000,
    updatedAt: 1700000100,
    path: null,
    cwd: "/repo",
    cliVersion: "1.0",
    source: "cli",
    name: "auth refactor",
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    turns: [],
    ...overrides,
  };
}

describe("formatPeekJson", () => {
  test("flattens userMessage content into a top-level text string", () => {
    const thread = makeThread();
    const items: ThreadItem[] = [
      { type: "userMessage", id: "u1", content: [{ type: "text", text: "hi" }] } as ThreadItem,
      { type: "agentMessage", id: "a1", text: "hello" } as ThreadItem,
    ];
    const out = formatPeekJson(thread, "abc12345", items, 2, false, false);
    expect(out.items).toEqual([
      { type: "userMessage", id: "u1", text: "hi" },
      { type: "agentMessage", id: "a1", text: "hello" },
    ]);
  });

  test("includes thread metadata (shortId, threadId, name, cwd)", () => {
    const thread = makeThread({ id: "thr_xyz", cwd: "/proj", name: "feat" });
    const out = formatPeekJson(thread, "deadbeef", [], 0, false, false);
    expect(out.shortId).toBe("deadbeef");
    expect(out.threadId).toBe("thr_xyz");
    expect(out.cwd).toBe("/proj");
    expect(out.name).toBe("feat");
  });

  test("totalItemsInThread and truncated propagate", () => {
    const thread = makeThread();
    const out = formatPeekJson(thread, "abc12345", [], 47, true, false);
    expect(out.totalItemsInThread).toBe(47);
    expect(out.truncated).toBe(true);
  });

  test("--full passes raw items through unchanged", () => {
    const thread = makeThread();
    const items: ThreadItem[] = [
      { type: "reasoning", id: "r1", summary: ["s"], content: ["c"] } as ThreadItem,
    ];
    const out = formatPeekJson(thread, "abc12345", items, 1, false, true);
    expect(out.items).toEqual([
      { type: "reasoning", id: "r1", summary: ["s"], content: ["c"] },
    ]);
  });

  test("null name when thread has no name", () => {
    const thread = makeThread({ name: null });
    const out = formatPeekJson(thread, null, [], 0, false, false);
    expect(out.name).toBeNull();
    expect(out.shortId).toBeNull();
  });
});

describe("formatPeekHuman", () => {
  test("renders user/agent transcript", () => {
    const thread = makeThread();
    const items: ThreadItem[] = [
      { type: "userMessage", id: "u1", content: [{ type: "text", text: "what does this do?" }] } as ThreadItem,
      { type: "agentMessage", id: "a1", text: "It does X." } as ThreadItem,
    ];
    const out = formatPeekHuman(thread, "abc12345", items, 2, false, false);
    expect(out).toContain("User: what does this do?");
    expect(out).toContain("Codex: It does X.");
  });

  test("includes truncation footer when truncated", () => {
    const thread = makeThread();
    const out = formatPeekHuman(thread, "abc12345", [], 47, true, false);
    expect(out).toContain("47");
    expect(out).toMatch(/--limit|--full/);
  });

  test("omits truncation footer when not truncated", () => {
    const thread = makeThread();
    const out = formatPeekHuman(thread, "abc12345", [], 5, false, false);
    expect(out).not.toMatch(/showing.*of/);
  });

  test("--full mode footer mentions only --limit (not --full)", () => {
    const thread = makeThread();
    const items: ThreadItem[] = [
      { type: "userMessage", id: "u1", content: [{ type: "text", text: "hi" }] } as ThreadItem,
    ];
    const out = formatPeekHuman(thread, "abc12345", items, 47, true, true);
    expect(out).toContain("--limit");
    expect(out).not.toContain("--full");
  });
});

describe("readPeek", () => {
  const MB = 1024 * 1024;
  const image = (id: string, mb: number): ThreadItem =>
    ({ type: "imageGeneration", id, status: "completed", result: "A".repeat(mb * MB), savedPath: `/images/${id}.png` }) as ThreadItem;
  const image64 = (i: ThreadItem) => ("result" in i ? (i as { result: string }).result.length : 0);
  const turns = [
    { ...turn([userItem("q1", "u1"), image("i1", 4), image("i2", 4), agentItem("a1", "a1")]), id: "t1" },
    { ...turn([userItem("q2", "u2"), reasoningItem("r2"), image("i3", 6), image("i4", 6), image("i5", 3), agentItem("a2", "a2")]), id: "t2" },
  ];

  /** Codex, as far as peek asks it: replies over 10 MiB fail, as they do on the way here. */
  function codex(turns: Turn[], opts: { lists?: boolean; defers?: boolean; onListed?: () => void } = {}) {
    const asked: Array<Record<string, any>> = [];
    const thread = (whole: boolean) => ({ thread: { id: "thr-1", name: null, cwd: "/ws", turns: whole ? turns : [] } });
    const request = async (method: string, params: Record<string, any>) => {
      asked.push({ method, ...params });
      let items: ThreadItem[] = [];
      let result: unknown;
      if (method === "thread/read") {
        if (params.includeTurns) items = turns.flatMap((t) => t.items);
        result = thread(params.includeTurns);
      } else if (opts.lists === false) {
        throw new Error(`JSON-RPC error -32600: Invalid request: unknown variant \`${method}\``);
      } else if (method === "thread/turns/list") {
        result = { data: turns.slice(-params.limit).reverse().map((t) => ({ ...t, items: [] })) };
        opts.onListed?.();
      } else {
        const all = turns.filter((t) => !params.turnId || t.id === params.turnId).flatMap((t) => t.items).reverse();
        const from = Number(params.cursor ?? 0);
        items = all.slice(from, from + params.limit);
        if (opts.defers && params.deferImages) items = items.map((i) => { const { result: _r, ...rest } = i as any; return { ...rest, ...(_r ? { imageRef: { itemId: i.id } } : {}) }; });
        result = { data: items.map((item) => ({ turnId: turns.find((t) => t.items.some((i) => i.id === item.id))!.id, item })), nextCursor: from + params.limit < all.length ? String(from + params.limit) : null };
      }
      if (items.reduce((sum, i) => sum + image64(i), 0) > 10 * MB) throw new Error(`JSON-RPC error -32000: The reply to ${method} is larger than 10 MiB`);
      return result;
    };
    return { asked, request };
  }
  const ids = (items: ThreadItem[]) => items.map((i) => i.id);

  for (const [codexIs, defers] of [["one that cannot leave images out", false], ["one that can", true]] as const) {
    test(`a thread larger than a reply shows what the whole of it would, on ${codexIs}`, async () => {
      for (const [limit, full] of [[2, false], [3, false], [4, true], [100, true]] as const) {
        const { request, asked } = codex(turns, { defers });
        const { thread, selection } = await readPeek(request, "thr-1", limit, full);
        const whole = selectPeekItems(turns, limit, full);
        expect(thread.cwd).toBe("/ws");
        expect(ids(selection.items)).toEqual(ids(whole.items));
        expect([selection.totalItems, selection.truncated]).toEqual([whole.totalItems, whole.truncated]);
        expect(selection.items.map(image64).every((n) => n === 0)).toBe(true);
        expect(asked.some((a) => a.includeTurns)).toBe(false);
        // Left out by Codex: one page does.
        if (defers) expect(asked.filter((a) => a.method === "thread/items/list")).toHaveLength(1);
      }
    });
  }

  test("a latest turn still running is all that is shown, and asked for", async () => {
    const running = [turns[0], { ...turn([userItem("q3", "u3")], "inProgress"), id: "t3" }];
    const { request, asked } = codex(running);
    const { selection, running: isRunning } = await readPeek(request, "thr-1", 2, false);
    expect(ids(selection.items)).toEqual(["u3"]);
    expect(isRunning).toBe(true);
    expect(asked.find((a) => a.method === "thread/items/list")?.turnId).toBe("t3");
  });

  test("turns that start while the items are listed are left out: the thread is shown as it was when asked", async () => {
    // One at every look, however often it looks: finished ones, then one at work.
    const live = [turns[0]];
    let n = 0;
    const { request } = codex(live, { onListed: () => {
      n++;
      live.push(n < 3 ? { ...turn([userItem("q", `u-new${n}`), agentItem("a", `a-new${n}`)]), id: `new${n}` } : { ...turn([userItem("q", `u-new${n}`)], "inProgress"), id: `new${n}` });
    } });
    const { selection, running } = await readPeek(request, "thr-1", 2, false);
    expect(ids(selection.items)).toEqual(["u1", "a1"]);
    expect([selection.totalItems, running]).toEqual([2, false]);
  });

  test("a turn that was interrupted before its reply is not said to be running, though the next one is", async () => {
    const live = [turns[0], { ...turn([userItem("q3", "u3")], "interrupted"), id: "t3" }];
    const { request } = codex(live, { onListed: () => { live.push({ ...turn([userItem("q4", "u4")], "inProgress"), id: "t4" }); } });
    const { selection, running } = await readPeek(request, "thr-1", 2, false);
    expect([ids(selection.items), running]).toEqual([["u3"], false]);
  });

  test("a Codex that cannot list items is asked for the whole thread; an empty one shows nothing", async () => {
    const small = [{ ...turn([userItem("q1", "u1"), image("i1", 4), agentItem("a1", "a1")]), id: "t1" }];
    const { selection } = await readPeek(codex(small, { lists: false }).request, "thr-1", 5, true);
    expect(ids(selection.items)).toEqual(["u1", "i1", "a1"]);
    expect(selection.items.map(image64)).toEqual([0, 0, 0]);
    expect((await readPeek(codex([]).request, "thr-1", 5, true)).selection).toEqual({ items: [], totalItems: 0, truncated: false });
  });

  test("one item larger than a reply fails, and the error says so", async () => {
    const { request, asked } = codex([{ ...turn([image("i1", 11)]), id: "t1" }]);
    const failed = await readPeek(request, "thr-1", 5, true).catch((e: unknown) => e) as Error;
    expect(failed.message).toContain("The reply to thread/items/list is larger than 10 MiB");
    // The whole thread, larger still, is not asked for.
    expect(asked.some((a) => a.includeTurns)).toBe(false);
  });

  test("an image is shown as the file it was saved to", async () => {
    const { thread, selection } = await readPeek(codex(turns).request, "thr-1", 2, true);
    expect(formatPeekHuman(thread, null, selection.items, selection.totalItems, false, true)).toBe("[image]: /images/i5.png\nCodex: a2");
  });
});
