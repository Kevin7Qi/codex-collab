// Tests for rpc.ts — the JSON-RPC endpoint shared by every transport.
import { describe, expect, test } from "bun:test";
import { createRpcEndpoint, isOversizedReply, MAX_BUFFER_SIZE, NO_RESPONSE } from "./rpc";
import type { RequestId } from "./types";

function endpoint() {
  const writes: Array<Record<string, unknown>> = [];
  const closed: string[] = [];
  const ep = createRpcEndpoint({
    label: "test",
    requestTimeout: 1000,
    send: (data) => { for (const line of data.split("\n")) if (line.trim()) writes.push(JSON.parse(line)); },
    downReason: () => null,
    overflowReason: "overflow",
    onOverflow: () => { closed.push("overflow"); },
    writeFailedPrefix: "write failed: ",
  });
  ep.onClose(() => { closed.push("close"); });
  return { ep, writes, closed };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

describe("server-sent requests", () => {
  test("an unregistered method is answered method-not-found by default", async () => {
    const { ep, writes } = endpoint();
    ep.feed(JSON.stringify({ id: 1, method: "item/tool/requestUserInput", params: { threadId: "t" } }) + "\n");
    await tick();
    expect(writes).toEqual([{ id: 1, error: { code: -32601, message: "Method not found: item/tool/requestUserInput" } }]);
  });

  test("the catch-all handler decides for unregistered methods, and may stay silent", async () => {
    const { ep, writes } = endpoint();
    const seen: string[] = [];
    ep.onAnyRequest((method, params) => {
      seen.push(method);
      return (params as { threadId: string }).threadId === "mine" ? { ok: true } : NO_RESPONSE;
    });
    ep.feed(JSON.stringify({ id: 1, method: "mcpServer/elicitation/request", params: { threadId: "theirs" } }) + "\n");
    ep.feed(JSON.stringify({ id: 2, method: "item/permissions/requestApproval", params: { threadId: "mine" } }) + "\n");
    await tick();
    expect(seen).toEqual(["mcpServer/elicitation/request", "item/permissions/requestApproval"]);
    expect(writes).toEqual([{ id: 2, result: { ok: true } }]);
  });

  test("a specific handler wins over the catch-all, and NO_RESPONSE from it writes nothing", async () => {
    const { ep, writes } = endpoint();
    ep.onAnyRequest(() => ({ fallback: true }));
    ep.onRequest("item/commandExecution/requestApproval", () => NO_RESPONSE);
    ep.feed(JSON.stringify({ id: 3, method: "item/commandExecution/requestApproval", params: {} }) + "\n");
    await tick();
    expect(writes).toEqual([]);
  });

  test("a request re-sent while its first delivery is still being handled is not handled again", async () => {
    const { ep, writes } = endpoint();
    let handled = 0;
    let answer!: (v: unknown) => void;
    ep.onRequest("item/tool/call", () => { handled++; return new Promise((r) => { answer = r; }); });
    const req = JSON.stringify({ id: "call-7", method: "item/tool/call", params: { threadId: "t" } }) + "\n";
    ep.feed(req);
    await tick();
    ep.feed(req); // the server re-sends its pending request (a rejoin of the thread, say)
    await tick();
    expect(handled).toBe(1);
    answer({ done: true });
    await tick();
    expect(writes).toEqual([{ id: "call-7", result: { done: true } }]);
  });

  test("disposing catch-alls out of order never resurrects a released one", async () => {
    const { ep, writes } = endpoint();
    ep.onAnyRequest(() => ({ guard: true }));
    const disposeB = ep.onAnyRequest(() => ({ b: true }));
    const disposeC = ep.onAnyRequest(() => ({ c: true }));
    disposeB(); // released first, while C still stands
    ep.feed(JSON.stringify({ id: 7, method: "x/y", params: {} }) + "\n");
    await tick();
    disposeC();
    ep.feed(JSON.stringify({ id: 8, method: "x/y", params: {} }) + "\n");
    await tick();
    expect(writes).toEqual([{ id: 7, result: { c: true } }, { id: 8, result: { guard: true } }]);
  });

  test("a handler is told the server's id for the request", async () => {
    const { ep } = endpoint();
    const ids: unknown[] = [];
    ep.onRequest("item/tool/call", (_params, id) => { ids.push(id); return NO_RESPONSE; });
    ep.onAnyRequest((_m, _p, id) => { ids.push(id); return NO_RESPONSE; });
    ep.feed(JSON.stringify({ id: "call-1", method: "item/tool/call", params: {} }) + "\n");
    ep.feed(JSON.stringify({ id: 9, method: "x/y", params: {} }) + "\n");
    await tick();
    expect(ids).toEqual(["call-1", 9]);
  });

  test("a resolved request aborts its handler and does not send a second response", async () => {
    const { ep, writes } = endpoint();
    const seen: RequestId[] = [];
    const approval = "item/commandExecution/requestApproval";
    ep.onRequest(approval, (_params, id, signal) => {
      if (id !== undefined) seen.push(id);
      if (id === 2) return { decision: "accept" };
      return new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("resolved elsewhere")), { once: true });
      });
    });
    const request = (id: number) => JSON.stringify({ id, method: approval, params: { threadId: "t" } });
    const resolved = (id: number) => JSON.stringify({ method: "serverRequest/resolved", params: { threadId: "t", requestId: id } });
    ep.feed(request(0) + "\n");
    await tick();
    ep.feed([resolved(0), request(1), resolved(1), request(2), ""].join("\n"));
    await tick();
    expect(seen).toEqual([0, 2]);
    expect(writes).toEqual([{ id: 2, result: { decision: "accept" } }]);
  });

  test("disposing a catch-all restores the one that stood before it", async () => {
    const { ep, writes } = endpoint();
    ep.onAnyRequest(() => NO_RESPONSE); // the connection's own guard
    const dispose = ep.onAnyRequest(() => ({ turn: true }));
    ep.feed(JSON.stringify({ id: 5, method: "x/y", params: {} }) + "\n");
    await tick();
    dispose();
    ep.feed(JSON.stringify({ id: 6, method: "x/y", params: {} }) + "\n");
    await tick();
    // The second request meets the guard again, not method-not-found.
    expect(writes).toEqual([{ id: 5, result: { turn: true } }]);
  });

  test("an error carrying a code is forwarded with that code", async () => {
    const { ep, writes } = endpoint();
    ep.onAnyRequest((method) => { const e = new Error(`Method not found: ${method}`) as Error & { code: number }; e.code = -32601; throw e; });
    ep.feed(JSON.stringify({ id: 4, method: "x/y", params: {} }) + "\n");
    await tick();
    expect(writes).toEqual([{ id: 4, error: { code: -32601, message: "Method not found: x/y" } }]);
  });
});

describe("a line over the limit", () => {
  const big = "A".repeat(MAX_BUFFER_SIZE);
  const inChunks = (text: string, size = 64 * 1024) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

  for (const [how, split] of [["in chunks", inChunks], ["in small chunks", (text: string) => inChunks(text, 1024)], ["in one piece", (text: string) => [text]]] as const) {
    test(`a reply, ${how}, fails its own request and the connection goes on`, async () => {
      const { ep, closed } = endpoint();
      const large = ep.request("thread/read").catch((e: Error) => { expect(isOversizedReply(e)).toBe(true); return e.message; });
      const other = ep.request("thread/list");
      const line = JSON.stringify({ id: 1, result: { thread: { image: big } } }) + "\n" + JSON.stringify({ id: 2, result: "listed" }) + "\n";
      for (const chunk of split(line)) ep.feed(chunk);
      expect(await large).toBe("The reply to thread/read is larger than 10 MiB");
      expect(await other).toBe("listed");
      const later = ep.request("model/list");
      ep.feed(JSON.stringify({ id: 3, result: "models" }) + "\n");
      expect(await later).toBe("models");
      expect(closed).toEqual([]);
    });
  }

  // The limit is passed well before the last chunk, and the id is cut in two.
  const idSplit = (text: string) => [...inChunks(text.slice(0, -5)), text.slice(-5)];
  for (const [how, split] of [["in chunks", idSplit], ["in one piece", (text: string) => [text]]] as const) {
    test(`an error, whose id Codex puts last, fails its own request, ${how}`, async () => {
      const { ep, closed } = endpoint();
      const large = ep.request("thread/read").catch((e: Error) => e.message);
      const other = ep.request("thread/list");
      for (const chunk of split(JSON.stringify({ error: { code: -32000, message: big + "A".repeat(200_000), data: { id: 2 } }, id: 1 }) + "\n")) ep.feed(chunk);
      ep.feed(JSON.stringify({ id: 2, result: "listed" }) + "\n");
      expect(await large).toBe("The reply to thread/read is larger than 10 MiB");
      expect(await other).toBe("listed");
      expect(closed).toEqual([]);
    });
  }

  test("a notification is dropped, and the next one arrives", () => {
    const { ep, closed } = endpoint();
    const seen: string[] = [];
    ep.onAny((method) => { seen.push(method); });
    for (const chunk of inChunks(JSON.stringify({ method: "item/completed", params: { item: big, id: 7 } }) + "\n")) ep.feed(chunk);
    ep.feed(JSON.stringify({ method: "turn/completed", params: {} }) + "\n");
    expect(seen).toEqual(["turn/completed"]);
    expect(closed).toEqual([]);
  });

  test("messages split anywhere are read whole", () => {
    const { ep } = endpoint();
    const seen: unknown[] = [];
    ep.onAny((_method, params) => { seen.push(params); });
    const text = [1, 2, 3].map((n) => JSON.stringify({ method: "x/y", params: { n } }) + "\n").join("\n");
    for (const size of [1, 7, text.length]) for (const chunk of inChunks(text, size)) ep.feed(chunk);
    expect(seen).toEqual([1, 2, 3, 1, 2, 3, 1, 2, 3].map((n) => ({ n })));
  });

  test("many short messages in one oversized chunk are all read", () => {
    const { ep, closed } = endpoint();
    let seen = 0;
    ep.onAny(() => { seen++; });
    ep.feed((JSON.stringify({ method: "item/completed", params: { text: "A".repeat(1024 * 1024) } }) + "\n").repeat(12));
    expect(seen).toBe(12);
    expect(closed).toEqual([]);
  });

  for (const [what, line] of [
    ["a server request", JSON.stringify({ method: "item/tool/call", id: 1, params: { big } })],
    ["a server request whose id comes last", JSON.stringify({ method: "item/tool/call", params: { big }, id: 1 }) + "\n"],
    ["anything else", big + "A"],
  ] as const) {
    test(`${what} ends the connection`, async () => {
      const { ep, closed } = endpoint();
      const waiting = ep.request("thread/list").catch((e: Error) => e.message);
      ep.feed(line);
      expect(await waiting).toBe("overflow");
      expect(closed).toEqual(["close", "overflow"]);
    });
  }
});
