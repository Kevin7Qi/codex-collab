// src/claude-channel.test.ts — a Codex thread's address and mailbox
//
// The mailbox, contacts and the sweep work on a temp state dir; the client's
// side of the host is tried against a small server standing in for one. The
// host itself, with real sessions' registrations, is in commands/send.test.ts.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ChannelRefused,
  DEFAULT_ADDRESS_IDLE_SEC,
  addressIdleMs,
  lastActivityOf,
  recordActivity,
  askHost,
  channelName,
  channelSocketPath,
  claimDelivery,
  claimEveryMessage,
  claimHost,
  hostClaimFile,
  readHostClaim,
  releaseHostClaim,
  isDelivered,
  recordSocketPath,
  recordedSocketPath,
  threadSocketPath,
  claudeEntries,
  contactAt,
  contactRunning,
  hostStateFile,
  inboxDir,
  isThreadId,
  loadContacts,
  messageIdsSince,
  messagesSince,
  openChannel,
  readMessage,
  sameContact,
  saveContacts,
  sweepChannels,
  threadTag,
  watchInbox,
  writeMessage,
  type Contact,
} from "./claude-channel";
import { spawnRegistryHolder } from "./claude-registry";
import { localAddress } from "./local-ipc";
import { acquireLockAsync } from "./lock";

const ROOT = mkdtempSync(join(tmpdir(), "codex-collab-channel-"));
const THREAD = "01a0985a-445b-7ee2-85b5-52e2b36a6ba4";
let n = 0;
const freshState = () => {
  const dir = join(ROOT, `state-${++n}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

const contact = (over: Partial<Contact> = {}): Contact => ({ name: "claude", pid: 4242, sessionId: "s-1", procStart: "100", socketPath: "/tmp/cc.sock", ...over });

describe("names", () => {
  test("a thread id is a UUID, and nothing that could be a path", () => {
    expect(isThreadId(THREAD)).toBe(true);
    for (const bad of ["", "../etc", `${THREAD}/x`, THREAD.toUpperCase(), "01a0985a", `${THREAD}0`]) expect(isThreadId(bad)).toBe(false);
  });

  test("an address shows the thread's random tail: two threads started a minute apart share their first digits", () => {
    expect(threadTag(THREAD)).toBe("b36a6ba4");
    expect(threadTag("01a0985a-ffff-7ee2-85b5-000000000001")).not.toBe(threadTag(THREAD));
    const name = channelName(ROOT, THREAD);
    expect(name).toMatch(/^codex\(b36a6ba4-[0-9a-f]{6}\)$/);
    // Short enough to show whole wherever Claude Code lists its peers.
    expect(name.length).toBeLessThanOrEqual(40);
  });
});

describe("how long an address stays open", () => {
  test("a day unless the user says otherwise: seconds, or off", () => {
    expect(addressIdleMs(undefined)).toBe(DEFAULT_ADDRESS_IDLE_SEC * 1000);
    expect(DEFAULT_ADDRESS_IDLE_SEC).toBe(86_400);
    expect(addressIdleMs(600)).toBe(600_000);
    expect(addressIdleMs("off")).toBeNull();
    expect(addressIdleMs("soon")).toBe(DEFAULT_ADDRESS_IDLE_SEC * 1000);
  });

  test("its last use is the later of what its host wrote down and its latest message, and survives a recorded socket", () => {
    const state = freshState();
    expect(lastActivityOf(state, THREAD)).toBe(0);
    const pathA = process.platform === "win32" ? channelSocketPath(join(ROOT, "a"), THREAD) : "/tmp/x/thread-a.sock";
    const pathB = process.platform === "win32" ? channelSocketPath(join(ROOT, "b"), THREAD) : "/tmp/x/thread-b.sock";
    recordSocketPath(state, THREAD, pathA);
    recordActivity(state, THREAD, 5_000);
    expect(lastActivityOf(state, THREAD)).toBe(5_000);
    writeMessage(state, THREAD, { fromName: "x", replyPath: "/a", text: "hi" }, 9_000);
    expect(lastActivityOf(state, THREAD)).toBe(9_000);
    recordSocketPath(state, THREAD, pathB);
    expect(lastActivityOf(state, THREAD)).toBe(9_000);
    expect(recordedSocketPath(state, THREAD)).toBe(pathB);
  });
});

describe("where an address listens", () => {
  test("the socket a thread used before is used again, whatever this process would choose; a folder that went is made again", () => {
    const state = freshState();
    const fresh = threadSocketPath(state, ROOT, THREAD);
    expect(fresh).toBe(channelSocketPath(ROOT, THREAD));
    const otherDir = join(ROOT, `tmp-${++n}`);
    const elsewhere = process.platform === "win32" ? channelSocketPath(otherDir, THREAD) : join(otherDir, "codex-collab-x", "thread-b36a6ba4-1234.sock");
    recordSocketPath(state, THREAD, elsewhere);
    expect(recordedSocketPath(state, THREAD)).toBe(elsewhere);
    expect(threadSocketPath(state, ROOT, THREAD)).toBe(elsewhere);
    // Its folder is made again, privately, as temp space empties on a restart.
    if (process.platform !== "win32") expect(statSync(dirname(elsewhere)).mode & 0o077).toBe(0);
  });

  test("a recorded socket whose folder others can write to, or that is no socket path, is not used", () => {
    const state = freshState();
    const dir = join(ROOT, `open-${++n}`);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o775);
    recordSocketPath(state, THREAD, join(dir, "thread-x.sock"));
    expect(threadSocketPath(state, ROOT, THREAD)).toBe(channelSocketPath(ROOT, THREAD));
    for (const bad of ["relative/thread.sock", "/abs/not-a-socket.txt"]) {
      recordSocketPath(state, THREAD, bad);
      expect(recordedSocketPath(state, THREAD)).toBeNull();
    }
  });
});

describe("the mailbox", () => {
  test("messages come back in the order they arrived, from a given moment, privately kept", () => {
    const state = freshState();
    const a = writeMessage(state, THREAD, { fromName: "x", replyPath: "/a", text: "first" }, 1_000);
    const b = writeMessage(state, THREAD, { fromName: "x", replyPath: "/a", text: "second" }, 2_000);
    // Two in the same millisecond still get names of their own.
    const c = writeMessage(state, THREAD, { fromName: "y", replyPath: "/b", text: "third" }, 2_000);
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    expect(messageIdsSince(state, THREAD)).toEqual([a.id, b.id, c.id].sort());
    expect(messageIdsSince(state, THREAD, 1_500).sort()).toEqual([b.id, c.id].sort());
    expect(messagesSince(state, THREAD, 1_500).map((m) => m.text).sort()).toEqual(["second", "third"]);
    expect(readMessage(state, THREAD, a.id)).toEqual(a);
    expect(readMessage(state, THREAD, "../../x")).toBeNull();
    // Nothing half-written is left in sight, and nobody else can read them.
    const dir = inboxDir(state, THREAD);
    expect(readdirSync(dir).every((f) => f.endsWith(".json"))).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(join(dir, `${a.id}.json`)).mode & 0o077).toBe(0);
      expect(statSync(dir).mode & 0o077).toBe(0);
    }
  });

  test("messages written in one millisecond keep the order they came in: an answer is never taken for its postscript", () => {
    const state = freshState();
    // Past 16, where the count in a message's id gains a digit.
    const texts = Array.from({ length: 20 }, (_, i) => `message ${i}`);
    for (const text of texts) writeMessage(state, THREAD, { fromName: "x", replyPath: "/s", text }, 42_000);
    expect(messagesSince(state, THREAD).map((m) => m.text)).toEqual(texts);
    const watch = watchInbox(state, THREAD, 0, (m) => m.replyPath === "/s", { pollMs: 60_000 });
    expect(watch.lookNow()?.text).toBe("message 0");
    watch.stop();
  });

  test("a mailbox of another thread, or none, is empty", () => {
    const state = freshState();
    writeMessage(state, THREAD, { fromName: "x", replyPath: "/a", text: "hi" });
    expect(messageIdsSince(state, "01a0985a-445b-7ee2-85b5-000000000000")).toEqual([]);
    expect(messageIdsSince(freshState(), THREAD)).toEqual([]);
    expect(() => inboxDir(state, "../x")).toThrow();
  });

  test("a watch takes the first message it accepts, tells of the others once, and stops", async () => {
    const state = freshState();
    writeMessage(state, THREAD, { fromName: "early", replyPath: "/s", text: "before the watch" }, 1_000);
    const others: string[] = [];
    const watch = watchInbox(state, THREAD, 5_000, (m) => m.replyPath === "/s", { pollMs: 20, onOther: (m) => others.push(m.text) });
    writeMessage(state, THREAD, { fromName: "bystander", replyPath: "/other", text: "not the reply" }, 6_000);
    writeMessage(state, THREAD, { fromName: "asked", replyPath: "/s", text: "the reply" }, 7_000);
    writeMessage(state, THREAD, { fromName: "asked", replyPath: "/s", text: "later" }, 8_000);
    const got = await watch.message;
    expect(got.text).toBe("the reply");
    await Bun.sleep(60);
    expect(others).toEqual(["not the reply"]);
    expect(watch.lookNow()?.text).toBe("the reply");
    watch.stop();
  });

  test("a watch passes over, without a word, what its first millisecond held before it began", async () => {
    const state = freshState();
    const before = writeMessage(state, THREAD, { fromName: "asked", replyPath: "/s", text: "an update from before" }, 5_000);
    const others: string[] = [];
    const watch = watchInbox(state, THREAD, 5_000, (m) => m.replyPath === "/s", { pollMs: 20, skip: [before.id], onOther: (m) => others.push(m.text) });
    expect(watch.lookNow()).toBeNull();
    writeMessage(state, THREAD, { fromName: "asked", replyPath: "/s", text: "the reply" }, 5_000);
    expect((await watch.message).text).toBe("the reply");
    expect(others).toEqual([]);
    watch.stop();
  });

  test("lookNow finds a reply that landed since the last look", () => {
    const state = freshState();
    const watch = watchInbox(state, THREAD, 0, () => true, { pollMs: 60_000 });
    expect(watch.lookNow()).toBeNull();
    writeMessage(state, THREAD, { fromName: "asked", replyPath: "/s", text: "just now" });
    expect(watch.lookNow()?.text).toBe("just now");
    watch.stop();
  });
});

describe("contacts", () => {
  test("the same session by its id where both have one, else by its very process", () => {
    expect(sameContact(contact(), contact({ pid: 7, procStart: "9" }))).toBe(true);
    expect(sameContact(contact(), contact({ sessionId: "s-2" }))).toBe(false);
    expect(sameContact(contact({ sessionId: null }), contact({ sessionId: null }))).toBe(true);
    expect(sameContact(contact({ sessionId: null }), contact({ sessionId: null, procStart: "101" }))).toBe(false);
  });

  test("a contact runs while an entry of its session, or of its process, is not verifiably gone", () => {
    const live = () => "live" as const;
    const dead = () => "dead" as const;
    expect(contactRunning(contact(), [{ pid: 99, sessionId: "s-1" }], live)).toBe(true);
    // Claude Code gives a session a new id on /clear: its process is still it.
    expect(contactRunning(contact(), [{ pid: 4242, sessionId: "s-new", procStart: "100" }], live)).toBe(true);
    expect(contactRunning(contact(), [{ pid: 4242, sessionId: "s-new", procStart: "200" }], live)).toBe(false);
    expect(contactRunning(contact(), [{ pid: 4242, sessionId: "s-new", procStartFt: "100" }], live)).toBe(true);
    expect(contactRunning(contact(), [{ pid: 4242, sessionId: "s-new", procStartFt: "200" }], live)).toBe(false);
    expect(contactRunning(contact(), [{ pid: 99, sessionId: "s-1" }], dead)).toBe(false);
    expect(contactRunning(contact(), [], live)).toBe(false);
    // Unverifiable from here is no evidence it went.
    expect(contactRunning(contact(), [{ pid: 99, sessionId: "s-1" }], () => "unverifiable")).toBe(true);
  });

  test("the contact behind a reply address is the entry whose socket it is", () => {
    const entries = [{ pid: 5, sessionId: "s-5", procStart: "1", name: "five", messagingSocketPath: "/five.sock" }];
    expect(contactAt("/five.sock", entries)).toEqual({ name: "five", pid: 5, sessionId: "s-5", procStart: "1", socketPath: "/five.sock" });
    expect(contactAt("/nobody.sock", entries)).toBeNull();
  });

  test("contacts are kept on disk, and only well-formed ones are read back", () => {
    const state = freshState();
    expect(loadContacts(state, THREAD)).toEqual([]);
    saveContacts(state, THREAD, [contact()]);
    expect(loadContacts(state, THREAD)).toEqual([contact()]);
    writeFileSync(join(state, "channels", THREAD, "contacts.json"), JSON.stringify([contact(), { pid: "x" }, null]));
    expect(loadContacts(state, THREAD)).toEqual([contact()]);
  });

  test("Claude Code's entries are read without codex-collab's own", () => {
    const registry = join(ROOT, `registry-${++n}`);
    mkdirSync(registry, { recursive: true });
    writeFileSync(join(registry, "11.json"), JSON.stringify({ pid: 11, messagingSocketPath: "/claude.sock" }));
    writeFileSync(join(registry, "12.json"), JSON.stringify({ pid: 12, messagingSocketPath: join(tmpdir(), `codex-collab-${process.getuid?.() ?? "u"}`, "thread-x.sock") }));
    writeFileSync(join(registry, "13.json"), JSON.stringify({ pid: 99, messagingSocketPath: "/mismatched.sock" }));
    writeFileSync(join(registry, "14.json"), "{ half");
    const saved = process.env.CODEX_COLLAB_SESSIONS_DIR;
    process.env.CODEX_COLLAB_SESSIONS_DIR = registry;
    try {
      expect(claudeEntries().map((e) => e.pid)).toEqual([11]);
    } finally {
      if (saved === undefined) delete process.env.CODEX_COLLAB_SESSIONS_DIR;
      else process.env.CODEX_COLLAB_SESSIONS_DIR = saved;
    }
  });
});

describe("the sweep", () => {
  test("old messages go; a thread with none left and nobody to talk to goes; one with contacts, or open, stays", () => {
    const state = freshState();
    const other = "01a0985a-445b-7ee2-85b5-00000000000a";
    const open = "01a0985a-445b-7ee2-85b5-00000000000b";
    const day = 24 * 3600_000;
    const now = 100 * day;
    writeMessage(state, THREAD, { fromName: "x", replyPath: "/a", text: "old" }, now - 8 * day);
    const recent = writeMessage(state, THREAD, { fromName: "x", replyPath: "/a", text: "recent" }, now - day);
    writeMessage(state, other, { fromName: "x", replyPath: "/a", text: "old" }, now - 8 * day);
    writeMessage(state, open, { fromName: "x", replyPath: "/a", text: "old" }, now - 8 * day);
    saveContacts(state, open, []);
    const contacted = "01a0985a-445b-7ee2-85b5-00000000000c";
    saveContacts(state, contacted, [contact()]);
    // A thread with nothing left but the socket it used goes too: no session
    // is left that knows its address.
    const done = "01a0985a-445b-7ee2-85b5-00000000000d";
    recordSocketPath(state, done, "/tmp/x/thread-d.sock");
    claimDelivery(state, other, "0000000000001-00000000");
    expect(sweepChannels(state, 7 * day, now, new Set([open]))).toBe(3);
    expect(messageIdsSince(state, THREAD)).toEqual([recent.id]);
    expect(existsSync(join(state, "channels", other))).toBe(false);
    expect(existsSync(join(state, "channels", done))).toBe(false);
    expect(existsSync(join(state, "channels", open))).toBe(true);
    expect(existsSync(join(state, "channels", contacted))).toBe(true);
  });

  test("everything the mailboxes hold can be marked handed over at once, in every workspace", () => {
    const root = join(ROOT, `root-${++n}`);
    const [a, b] = [join(root, "ws-a"), join(root, "ws-b")];
    for (const d of [a, b]) mkdirSync(d, { recursive: true, mode: 0o700 });
    const m1 = writeMessage(a, THREAD, { fromName: "x", replyPath: "/a", text: "one" });
    const m2 = writeMessage(b, "01a0985a-445b-7ee2-85b5-00000000000e", { fromName: "x", replyPath: "/a", text: "two" });
    expect(claimEveryMessage(root)).toBe(2);
    expect(isDelivered(a, THREAD, m1.id) && isDelivered(b, "01a0985a-445b-7ee2-85b5-00000000000e", m2.id)).toBe(true);
    expect(claimEveryMessage(root)).toBe(0);
  });
});

describe("reaching the host", () => {
  const hostAddress = () => localAddress(ROOT, `h-${++n}`);
  /** A stand-in host: answers each request with `answer(request)`. */
  function standIn(path: string, answer: (req: Record<string, unknown>) => Record<string, unknown> | null): Server {
    const server = createServer((sock) => {
      sock.setEncoding("utf8");
      let buffer = "";
      sock.on("data", (chunk: string) => {
        buffer += chunk;
        const idx = buffer.indexOf("\n");
        if (idx === -1) return;
        const out = answer(JSON.parse(buffer.slice(0, idx)));
        if (out) sock.end(JSON.stringify(out) + "\n");
      });
      sock.on("error", () => {});
    });
    server.listen(path);
    return server;
  }

  test("askHost: a line out, a line back; silence is a timeout, not a hang", async () => {
    const path = hostAddress();
    const server = standIn(path, (req) => (req.op === "ping" ? { ok: true } : null));
    await Bun.sleep(50);
    try {
      expect(await askHost(path, { op: "ping" })).toEqual({ ok: true });
      await expect(askHost(path, { op: "never" }, 200)).rejects.toThrow("did not answer within");
      await expect(askHost(localAddress(ROOT, "nobody"), { op: "ping" }, 200)).rejects.toThrow();
    } finally {
      server.close();
    }
  });

  test("a host that is slow to answer is waited for, not replaced", async () => {
    const state = freshState();
    const path = hostAddress();
    // Six seconds to each request: longer than a host was once given.
    const slow = createServer((sock) => {
      sock.on("error", () => { /* the asker went */ });
      sock.once("data", () => setTimeout(() => sock.end(JSON.stringify({ ok: true, name: "codex(b36a6ba4-x)", socketPath: "/thread.sock" }) + "\n"), 6000));
    }).listen(path);
    await once(slow, "listening");
    mkdirSync(join(state, "channels"), { recursive: true });
    writeFileSync(hostStateFile(state), JSON.stringify({ pid: process.pid, procStart: "not this process", pidDomain: null, control: path, startedAt: new Date().toISOString() }));
    let started = 0;
    try {
      expect((await openChannel(state, ROOT, THREAD, contact(), { start: () => { started++; } })).name).toBe("codex(b36a6ba4-x)");
      expect(started).toBe(0);
    } finally {
      slow.close();
    }
  }, 60_000);

  /** A host that takes requests, and answers once `awake` says so. */
  async function sleepyHost(state: string) {
    const host = { awake: false, requests: 0, server: null as unknown as Server };
    const path = hostAddress();
    host.server = createServer((sock) => {
      sock.on("error", () => { /* the asker went */ });
      sock.once("data", () => {
        host.requests++;
        if (host.awake) sock.end(JSON.stringify({ ok: true, name: "codex(b36a6ba4-x)", socketPath: "/old.sock" }) + "\n");
      });
    }).listen(path);
    await once(host.server, "listening");
    mkdirSync(join(state, "channels"), { recursive: true });
    writeFileSync(hostStateFile(state), JSON.stringify({ pid: process.pid, procStart: "not this process", pidDomain: null, control: path, startedAt: new Date(Date.now() - 600_000).toISOString() }));
    return host;
  }

  test("a host that says nothing in its time is looked at once more, briefly, and replaced", async () => {
    const state = freshState();
    const old = await sleepyHost(state);
    const path = hostAddress();
    let server: Server | null = null;
    try {
      const got = await openChannel(state, ROOT, THREAD, contact(), { answerMs: 300, start: () => { server = answering(path); ready(state, path); } });
      expect(got.socketPath).toBe("/thread.sock");
      expect(old.requests).toBe(2);
    } finally {
      old.server.close();
      (server as Server | null)?.close();
    }
  });

  test("a host that comes to while another task has the lock is kept", async () => {
    const state = freshState();
    const host = await sleepyHost(state);
    const release = await acquireLockAsync(join(state, "channels", "host.lock"));
    let started = 0;
    try {
      const opened = openChannel(state, ROOT, THREAD, contact(), { answerMs: 300, start: () => { started++; } });
      await Bun.sleep(600);
      host.awake = true;
      release();
      expect((await opened).socketPath).toBe("/old.sock");
      expect(started).toBe(0);
    } finally {
      host.server.close();
    }
  });

  test("openChannel gives up in the time it has, whatever it is waiting for", async () => {
    // No host comes up; and another task never lets go of the lock.
    for (const locked of [false, true]) {
      const state = freshState();
      mkdirSync(join(state, "channels"), { recursive: true });
      const release = locked ? await acquireLockAsync(join(state, "channels", "host.lock")) : null;
      const from = Date.now();
      await expect(openChannel(state, ROOT, THREAD, contact(), { timeoutMs: 500, start: () => {} })).rejects.toThrow();
      expect(Date.now() - from).toBeLessThan(5000);
      release?.();
    }
  });

  test("openChannel starts a host when none answers, and asks it for the address", async () => {
    const state = freshState();
    const path = hostAddress();
    let server: Server | null = null;
    let started = 0;
    const seen: Array<Record<string, unknown>> = [];
    try {
      const got = await openChannel(state, ROOT, THREAD, contact(), {
        start: () => {
          started++;
          server = standIn(path, (req) => { seen.push(req); return { ok: true, name: "codex(b36a6ba4-x)", socketPath: "/thread.sock" }; });
          writeFileSync(hostStateFile(state), JSON.stringify({ pid: process.pid, procStart: null, pidDomain: null, control: path, startedAt: new Date().toISOString() }));
        },
      });
      expect(got).toEqual({ name: "codex(b36a6ba4-x)", socketPath: "/thread.sock" });
      expect(started).toBe(1);
      expect(seen).toEqual([{ op: "open", threadId: THREAD, contact: contact() }]);
      // Running, it is asked again without starting another.
      await openChannel(state, ROOT, THREAD, contact(), { start: () => { started++; } });
      expect(started).toBe(1);
    } finally {
      (server as Server | null)?.close();
    }
  });

  test("a host's refusal is reported as one, and no other host is started for it", async () => {
    const state = freshState();
    const path = hostAddress();
    mkdirSync(join(state, "channels"), { recursive: true });
    const server = standIn(path, () => ({ ok: false, error: "no Claude Code session named" }));
    writeFileSync(hostStateFile(state), JSON.stringify({ pid: process.pid, procStart: null, pidDomain: null, control: path, startedAt: "" }));
    await Bun.sleep(50);
    let started = 0;
    try {
      await expect(openChannel(state, ROOT, THREAD, contact(), { start: () => { started++; } })).rejects.toBeInstanceOf(ChannelRefused);
      expect(started).toBe(0);
      await expect(openChannel(state, ROOT, "not-a-thread", contact())).rejects.toBeInstanceOf(ChannelRefused);
    } finally {
      server.close();
    }
  });

  const claimOf = (pid: number, startedAt = new Date()) => ({ pid, procStart: null, pidDomain: null, startedAt: startedAt.toISOString() });
  const answering = (path: string) => standIn(path, () => ({ ok: true, name: "codex(b36a6ba4-x)", socketPath: "/thread.sock" }));
  const ready = (state: string, path: string) =>
    writeFileSync(hostStateFile(state), JSON.stringify({ pid: process.pid, procStart: null, pidDomain: null, control: path, startedAt: new Date().toISOString() }));

  test("one host has the addresses at a time: a claim whose host runs, or cannot be checked, stands; one whose host went is taken over; a host lets go only of its own", () => {
    const state = freshState();
    mkdirSync(join(state, "channels"), { recursive: true });
    const running = (pids: number[]) => (e: Record<string, unknown>) => (pids.includes(e.pid as number) ? "live" as const : "dead" as const);
    expect(claimHost(state, claimOf(101), running([]))).toBeNull();
    expect(readHostClaim(state)?.pid).toBe(101);
    expect(claimHost(state, claimOf(102), running([101]))?.pid).toBe(101);
    expect(claimHost(state, claimOf(102), () => "unverifiable")?.pid).toBe(101);
    expect(readHostClaim(state)?.pid).toBe(101);
    // The first went without letting go (killed outright): the next takes over.
    expect(claimHost(state, claimOf(102), running([]))).toBeNull();
    expect(readHostClaim(state)?.pid).toBe(102);
    releaseHostClaim(state, 101);
    expect(readHostClaim(state)?.pid).toBe(102);
    releaseHostClaim(state, 102);
    expect(readHostClaim(state)).toBeNull();
  });

  test("openChannel waits for a host that claimed the addresses and is still getting ready, and starts none of its own", async () => {
    const state = freshState();
    mkdirSync(join(state, "channels"), { recursive: true });
    const path = hostAddress();
    // Started by a task that went before it was ready: its claim, no state yet.
    const host = spawnRegistryHolder();
    writeFileSync(hostClaimFile(state), JSON.stringify(claimOf(host.pid!)));
    let server: Server | null = null;
    const getsReady = setTimeout(() => { server = answering(path); ready(state, path); }, 300);
    let started = 0;
    try {
      const got = await openChannel(state, ROOT, THREAD, contact(), { start: () => { started++; } });
      expect(got.name).toBe("codex(b36a6ba4-x)");
      expect(started).toBe(0);
      expect(host.exitCode === null && host.signalCode === null).toBe(true);
    } finally {
      clearTimeout(getsReady);
      host.kill("SIGKILL");
      (server as Server | null)?.close();
    }
  });

  test("a host that claimed the addresses and is still not ready long after it started is replaced", async () => {
    const state = freshState();
    mkdirSync(join(state, "channels"), { recursive: true });
    const path = hostAddress();
    const stuck = spawnRegistryHolder();
    writeFileSync(hostClaimFile(state), JSON.stringify(claimOf(stuck.pid!, new Date(Date.now() - 60_000))));
    let server: Server | null = null;
    let started = 0;
    try {
      const got = await openChannel(state, ROOT, THREAD, contact(), {
        start: () => { started++; server = answering(path); ready(state, path); },
      });
      expect(got.name).toBe("codex(b36a6ba4-x)");
      expect(started).toBe(1);
      expect(stuck.exitCode !== null || stuck.signalCode !== null).toBe(true);
    } finally {
      stuck.kill("SIGKILL");
      (server as Server | null)?.close();
    }
  });
});
