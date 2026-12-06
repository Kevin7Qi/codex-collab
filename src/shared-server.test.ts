// Tests for shared-server.ts — the WebSocket-over-unix-socket client that
// attaches codex-collab to Codex's own app-server, and the attach/spawn
// decision around it. The server side is a Bun.serve unix-socket WebSocket
// speaking just enough JSON-RPC to exercise the framing and the handshake.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import net from "node:net";
import { wakeThread } from "./codex-wake";
import { connectDirect } from "./client";
import { findWindowsLauncher, windowsLaunch } from "./windows-launcher";
import {
  acceptKeyFor,
  connectAppServer,
  connectShared,
  controlSocketPath,
  decodeFrames,
  encodeFrame,
  serverPreference,
} from "./shared-server";

const onWindows = process.platform === "win32";

test.skipIf(!onWindows)("Windows app-server launcher resolves only from absolute PATH entries outside the workspace", () => {
  const dir = shortTempDir();
  try {
    const workspace = join(dir, "workspace");
    const venv = join(workspace, ".venv", "Scripts");
    const localBin = join(workspace, "node_modules", ".bin");
    const trusted = join(dir, "installed & tools");
    mkdirSync(venv, { recursive: true });
    mkdirSync(localBin, { recursive: true });
    mkdirSync(trusted);
    writeFileSync(join(workspace, "codex.exe"), "");
    writeFileSync(join(venv, "codex.exe"), "");
    writeFileSync(join(localBin, "claude.cmd"), "");
    const launcher = join(trusted, "codex.cmd");
    writeFileSync(launcher, "");
    expect(findWindowsLauncher("codex", `.;${workspace};${venv}`, workspace)).toBeUndefined();
    expect(findWindowsLauncher("claude", localBin, workspace)).toBeUndefined();
    const launch = windowsLaunch(["codex", "app-server", "proxy", "--sock", "C:\\a & b\\100%!.sock"], {
      PATH: `.;${workspace};${venv};"${trusted}"`,
    }, workspace);
    expect(launch.file).toMatch(/\\System32\\cmd\.exe$/i);
    expect(launch.args).toEqual(["/d", "/s", "/v:off", "/c",
      '""%CODEX_COLLAB_LAUNCHER_0%" "%CODEX_COLLAB_LAUNCHER_1%" "%CODEX_COLLAB_LAUNCHER_2%" "%CODEX_COLLAB_LAUNCHER_3%" "%CODEX_COLLAB_LAUNCHER_4%""',
    ]);
    expect(launch.env.PATH).toBe(`.;${workspace};${venv};"${trusted}"`);
    expect(launch.env.NoDefaultCurrentDirectoryInExePath).toBe("1");
    expect(launch.env.CODEX_COLLAB_LAUNCHER_0).toBe(launcher);
    expect(launch.env.CODEX_COLLAB_LAUNCHER_4).toBe("C:\\a & b\\100%!.sock");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!onWindows)("Windows app-server launcher leaves the workspace's tools on the child PATH", () => {
  const dir = shortTempDir();
  try {
    const workspace = join(dir, "workspace");
    const venv = join(workspace, ".venv", "Scripts");
    const installed = join(dir, "installed");
    mkdirSync(venv, { recursive: true });
    mkdirSync(installed);
    const launcher = join(installed, "codex.exe");
    writeFileSync(launcher, "");
    const path = `.;${workspace};${venv};"${installed}"`;
    const launch = windowsLaunch(["codex", "app-server"], { Path: path }, workspace);
    expect(launch.file).toBe(launcher);
    expect(Object.entries(launch.env).filter(([key]) => /^path$/i.test(key))).toEqual([["Path", path]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!onWindows)("Windows npm Codex launcher prioritizes a trusted Node runtime without dropping project tools", () => {
  const dir = shortTempDir();
  try {
    const workspace = join(dir, "workspace");
    const venv = join(workspace, ".venv", "Scripts");
    const npm = join(dir, "npm");
    const node = join(dir, "Node runtime");
    mkdirSync(venv, { recursive: true });
    mkdirSync(npm);
    mkdirSync(node);
    writeFileSync(join(npm, "codex.cmd"), [
      '@IF EXIST "%~dp0node.exe" (SET "_prog=%~dp0node.exe") ELSE (SET "_prog=node")',
      '@"%_prog%" "%~dp0node_modules\\@openai\\codex\\bin\\codex.js" %*',
    ].join("\r\n"));
    writeFileSync(join(venv, "node.exe"), "");
    writeFileSync(join(node, "node.exe"), "");
    const path = `${venv};${npm};${node}`;
    const launch = windowsLaunch(["codex", "app-server"], { Path: path }, workspace);
    expect(launch.env.Path).toBe(`${node};${path}`);
    expect(() => windowsLaunch(["codex", "app-server"], { Path: `${venv};${npm}` }, workspace))
      .toThrow("Cannot find a trusted node.exe");

    writeFileSync(join(npm, "node.exe"), "");
    expect(windowsLaunch(["codex", "app-server"], { Path: path }, workspace).env.Path).toBe(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!onWindows)("Windows launcher lookup allows per-user installs when launched from the profile", () => {
  const dir = shortTempDir();
  const previousCwd = process.cwd();
  try {
    const profile = join(dir, "profile");
    const workspace = join(dir, "workspace");
    const installs = join(profile, "AppData", "Roaming", "npm");
    mkdirSync(installs, { recursive: true });
    mkdirSync(workspace);
    const codex = join(installs, "codex.cmd");
    const claude = join(installs, "claude.exe");
    writeFileSync(codex, "");
    writeFileSync(claude, "");
    writeFileSync(join(workspace, "codex.exe"), "");
    process.chdir(profile);
    const path = `.;${workspace};${installs}`;
    expect(findWindowsLauncher("codex", path)).toBe(join(workspace, "codex.exe"));
    expect(findWindowsLauncher("codex", path, workspace)).toBe(codex);
    expect(findWindowsLauncher("claude.exe", path, workspace)).toBe(claude);
    expect(findWindowsLauncher("codex", installs)).toBeUndefined();
  } finally {
    process.chdir(previousCwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

// Unix socket paths have a ~104-byte ceiling; macOS's TMPDIR is long, so
// keep the tail short and let the per-test dir carry the uniqueness.
function shortTempDir(): string {
  return mkdtempSync(join(tmpdir(), "ss-"));
}

type Handler = (msg: Record<string, unknown>, reply: (m: unknown) => void, ws: { send(s: string): void }) => void;

/** A fake app-server on a unix socket: answers initialize, then hands every
 *  other request to `onRequest`. Returns the server and a way to push
 *  notifications / server requests to the most recent client. */
function fakeServer(socketPath: string | null, onRequest: Handler, opts: { silentInitialize?: boolean } = {}) {
  let latest: { send(s: string): void } | null = null;
  const server = Bun.serve({
    ...(socketPath === null ? { hostname: "127.0.0.1", port: 0 } : { unix: socketPath }),
    fetch(req, srv) {
      if (srv.upgrade(req)) return undefined as unknown as Response;
      return new Response("not a websocket", { status: 400 });
    },
    websocket: {
      open(ws) { latest = ws; },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        const reply = (m: unknown) => ws.send(JSON.stringify(m));
        if (msg.method === "initialize") {
          if (!opts.silentInitialize) reply({ id: msg.id, result: { userAgent: "fake-shared/1.0" } });
          return;
        }
        if (msg.id === undefined) return; // notifications
        if (msg.method === undefined) { onRequest(msg, reply, ws); return; } // a response to our request
        onRequest(msg, reply, ws);
      },
    },
  });
  return {
    server,
    push: (m: unknown) => latest?.send(JSON.stringify(m)),
    stop: () => server.stop(true),
  };
}

test.skipIf(!onWindows)("Codex attach, private launch and wake explain when the launcher is excluded", async () => {
  const workspace = shortTempDir();
  const bin = join(workspace, "AppData", "Roaming", "npm");
  const launcher = join(bin, "codex.cmd");
  const socketPath = join(workspace, "control.sock");
  const overrides = { PATH: bin, CODEX_COLLAB_SERVER: "shared", CODEX_COLLAB_SERVER_SOCKET: socketPath };
  const previous = Object.keys(overrides).map(key => [key, process.env[key]] as const);
  try {
    mkdirSync(bin, { recursive: true });
    writeFileSync(socketPath, "");
    Object.assign(process.env, overrides);
    await expect(connectDirect({ cwd: workspace })).rejects.toThrow("codex is not on PATH.");
    writeFileSync(launcher, "");
    const detail = `Skipped launcher "${launcher}" because it is inside the target workspace and could be written by sandboxed processes. Install it outside the workspace, or use a project directory instead of your Windows profile as the workspace.`;
    await expect(connectDirect({ cwd: workspace })).rejects.toThrow(detail);
    await expect(connectAppServer({ cwd: workspace })).rejects.toThrow(`Could not attach to the Codex app-server at ${socketPath}: ${detail}`);
    expect(await wakeThread("01a0985a-445b-7ee2-85b5-52e2b36a6ba4", { cwd: workspace, hooksRun: true, own: () => null }))
      .toEqual({ woke: false, why: detail });
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(workspace, { recursive: true, force: true });
  }
});

test.skipIf(!onWindows)("Codex wake finds the shared-server proxy outside its target workspace", async () => {
  const dir = shortTempDir();
  const workspace = join(dir, "workspace");
  const localBin = join(workspace, "node_modules", ".bin");
  const socketPath = join(dir, "control.sock");
  const overrides = {
    PATH: `${localBin};${dir};${process.env.PATH}`,
    CODEX_COLLAB_SERVER_SOCKET: socketPath,
    FIXTURE_BUN: process.execPath,
  };
  const previous = Object.keys(overrides).map(key => [key, process.env[key]] as const);
  const fake = fakeServer(null, (msg, reply) => reply({ id: msg.id, result: { thread: { status: { type: "active" } } } }));
  try {
    mkdirSync(localBin, { recursive: true });
    writeFileSync(join(localBin, "codex.cmd"), "");
    writeFileSync(socketPath, "");
    writeFileSync(join(dir, "codex.cmd"), '@echo off\r\n"%FIXTURE_BUN%" "%~dp0proxy.cjs"\r\n');
    writeFileSync(join(dir, "proxy.cjs"), `
      const socket = require("node:net").connect(${fake.server.port}, "127.0.0.1");
      process.stdin.pipe(socket).pipe(process.stdout);
    `);
    Object.assign(process.env, overrides);
    expect(await wakeThread("01a0985a-445b-7ee2-85b5-52e2b36a6ba4", { cwd: workspace, hooksRun: true, own: () => null }))
      .toEqual({ woke: false, why: "in a turn" });
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fake.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

test.skipIf(!onWindows)("shared-server attaches through a Windows Codex cmd shim", async () => {
  const dir = shortTempDir();
  const socketPath = join(dir, "control & %PATH%!.sock");
  const fake = fakeServer(null, (msg, reply) => reply({ id: msg.id, result: { data: [], nextCursor: null } }));
  try {
    writeFileSync(join(dir, "codex.cmd"), '@echo off\r\n"%FIXTURE_BUN%" "%~dp0proxy.cjs" %*\r\n');
    writeFileSync(join(dir, "proxy.cjs"), `
      if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["app-server", "proxy", "--sock", process.env.FIXTURE_SOCKET])) process.exit(7);
      const socket = require("node:net").connect(${fake.server.port}, "127.0.0.1");
      process.stdin.pipe(socket).pipe(process.stdout);
    `);
    const client = await connectShared({ socketPath, env: {
      PATH: `${dir};${process.env.PATH}`, FIXTURE_BUN: process.execPath, FIXTURE_SOCKET: socketPath,
    } });
    try {
      expect(client.userAgent).toBe("fake-shared/1.0");
      expect(await client.request<{ data: unknown[]; nextCursor: string | null }>("model/list", {})).toEqual({ data: [], nextCursor: null });
    } finally {
      await client.close();
    }
  } finally {
    fake.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

describe.skipIf(onWindows)("shared-server: WebSocket client", () => {
  test("a socket that accepts and hangs up before any answer fails at once, not at the deadline", async () => {
    const dir = shortTempDir();
    const socketPath = join(dir, "h.sock");
    const server = net.createServer((sock) => { sock.destroy(); });
    await new Promise<void>((r) => server.listen(socketPath, () => r()));
    try {
      const started = Date.now();
      const err = await connectShared({ socketPath, connectTimeout: 3000, requestTimeout: 30_000 }).catch((e: unknown) => e) as Error;
      // Whichever the kernel reports first — the hang-up, or the write it
      // broke (EPIPE / ECONNRESET) — the failure is immediate.
      expect(err.message).toMatch(/closed the connection|EPIPE|ECONNRESET/);
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a large message arriving in many chunks is decoded whole", async () => {
    const dir = shortTempDir();
    const socketPath = join(dir, "big.sock");
    const big = "x".repeat(300_000);
    const fake = fakeServer(socketPath, () => {});
    try {
      const client = await connectShared({ socketPath, connectTimeout: 2000, requestTimeout: 5000 });
      const got = new Promise<string>((resolve) => client.on("big/notification", (p) => resolve((p as { text: string }).text)));
      fake.push({ method: "big/notification", params: { text: big } });
      expect((await got).length).toBe(big.length);
      await client.close();
    } finally {
      fake.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a socket that upgrades but never answers initialize fails within the connect deadline", async () => {
    const dir = shortTempDir();
    const socketPath = join(dir, "s.sock");
    const fake = fakeServer(socketPath, () => {}, { silentInitialize: true });
    try {
      const started = Date.now();
      const err = await connectShared({ socketPath, connectTimeout: 300, requestTimeout: 30_000 }).catch((e: unknown) => e) as Error;
      expect(err.message).toContain("initializ");
      expect(Date.now() - started).toBeLessThan(3000); // not the 30 s request timeout
    } finally {
      fake.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  let dir: string;
  let sock: string;
  beforeEach(() => { dir = shortTempDir(); sock = join(dir, "s.sock"); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  test("frames round-trip through encode/decode at every length class", () => {
    for (const len of [0, 1, 125, 126, 65535, 65536, 200_000]) {
      const payload = Buffer.alloc(len, 0x41);
      const { frames, rest } = decodeFrames(encodeFrame(0x1, payload));
      expect(frames).toHaveLength(1);
      expect(frames[0].fin).toBe(true);
      expect(frames[0].opcode).toBe(0x1);
      expect(frames[0].payload.equals(payload)).toBe(true);
      expect(rest.length).toBe(0);
    }
  });

  test("a partial frame is left in the remainder until the rest arrives", () => {
    const whole = encodeFrame(0x1, Buffer.from("hello"));
    const first = decodeFrames(whole.subarray(0, 4));
    expect(first.frames).toHaveLength(0);
    expect(first.rest.length).toBe(4);
    const second = decodeFrames(Buffer.concat([first.rest, whole.subarray(4)]));
    expect(second.frames).toHaveLength(1);
    expect(second.frames[0].payload.toString()).toBe("hello");
  });

  test("accept key follows RFC 6455's worked example", () => {
    expect(acceptKeyFor("dGhlIHNhbXBsZSBub25jZQ==")).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  });

  test("connects, handshakes, and carries requests, notifications and server requests", async () => {
    const seen: string[] = [];
    const fake = fakeServer(sock, (msg, reply, ws) => {
      if (msg.method === "echo") { reply({ id: msg.id, result: { got: msg.params } }); return; }
      if (msg.method === "fail") { reply({ id: msg.id, error: { code: -32600, message: "thread x already has an active writer" } }); return; }
      if (msg.method === "big") { reply({ id: msg.id, result: { text: "z".repeat(150_000) } }); return; }
      if (msg.method === undefined) { seen.push(`client answered ${JSON.stringify(msg.result)}`); return; }
      reply({ id: msg.id, error: { code: -32601, message: "nope" } });
    });
    try {
      const client = await connectShared({ socketPath: sock });
      expect(client.userAgent).toBe("fake-shared/1.0");
      expect(client.server).toEqual({ kind: "shared", socketPath: sock });
      expect(client.isBrokered).toBe(false);

      expect(await client.request<{ got: unknown }>("echo", { a: 1 })).toEqual({ got: { a: 1 } });
      // A payload well past the 16-bit length class survives fragmentation.
      const big = await client.request<{ text: string }>("big");
      expect(big.text.length).toBe(150_000);

      const err = await client.request("fail").catch((e: unknown) => e) as { rpcCode: number; detail: string; message: string };
      expect(err.rpcCode).toBe(-32600);
      expect(err.detail).toBe("thread x already has an active writer");
      expect(err.message).toBe("JSON-RPC error -32600: thread x already has an active writer");

      const note = new Promise<unknown>((r) => client.on("turn/started", r));
      fake.push({ method: "turn/started", params: { threadId: "t1" } });
      expect(await note).toEqual({ threadId: "t1" });

      client.onRequest("item/commandExecution/requestApproval", () => ({ decision: "accept" }));
      fake.push({ id: 77, method: "item/commandExecution/requestApproval", params: { threadId: "t1" } });
      await new Promise((r) => setTimeout(r, 100));
      expect(seen).toEqual(['client answered {"decision":"accept"}']);

      await client.close();
    } finally {
      fake.stop();
    }
  });

  test("connection loss after the handshake rejects pending requests and fires onClose", async () => {
    const fake = fakeServer(sock, () => { /* never answers */ });
    const client = await connectShared({ socketPath: sock, requestTimeout: 5000 });
    const closed = new Promise<void>((r) => client.onClose(r));
    const pending = client.request("slow");
    fake.stop();
    await closed;
    await expect(pending).rejects.toThrow(/connection closed|socket/i);
    await client.close(); // idempotent after loss
  });

  test("nothing listening rejects promptly with the socket path in the message", async () => {
    const err = await connectShared({ socketPath: join(dir, "absent.sock"), connectTimeout: 2000 }).catch((e: unknown) => e) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("absent.sock");
  });
});

describe("shared-server: preference and socket resolution", () => {
  test("control socket path derives from CODEX_HOME, with an explicit override winning", () => {
    // Expectations go through resolve() too: on Windows an absolute POSIX
    // path gains the current drive, and the function resolves its inputs.
    expect(controlSocketPath({ CODEX_HOME: "/x/codex" })).toBe(join(resolve("/x/codex"), "app-server-control", "app-server-control.sock"));
    expect(controlSocketPath({ HOME: "/home/u" })).toBe(join(resolve("/home/u"), ".codex", "app-server-control", "app-server-control.sock"));
    expect(controlSocketPath({ CODEX_COLLAB_SERVER_SOCKET: "/tmp/other.sock", CODEX_HOME: "/x" })).toBe(resolve("/tmp/other.sock"));
  });

  test("the environment overrides the config file, then the file, then auto", () => {
    const dir = shortTempDir();
    try {
      const cfg = join(dir, "config.json");
      expect(serverPreference({ CODEX_COLLAB_SERVER: "private" }, cfg)).toEqual({ preference: "private", reason: "CODEX_COLLAB_SERVER=private" });
      // An unknown environment value is ignored; with no file, auto applies.
      expect(serverPreference({ CODEX_COLLAB_SERVER: "bogus" }, cfg).preference).toBe("auto");
      writeFileSync(cfg, JSON.stringify({ server: "shared" }));
      expect(serverPreference({ CODEX_COLLAB_SERVER: "bogus" }, cfg)).toEqual({ preference: "shared", reason: "config server shared" });
      writeFileSync(cfg, JSON.stringify({ server: "nonsense" }));
      expect(serverPreference({}, cfg).preference).toBe("auto");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

});

describe("shared-server: connectAppServer decision", () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    dir = shortTempDir();
    for (const k of ["CODEX_COLLAB_SERVER", "CODEX_COLLAB_SERVER_SOCKET", "CODEX_HOME"]) saved[k] = process.env[k];
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    rmSync(dir, { recursive: true, force: true });
  });

  test.skipIf(onWindows)("auto attaches when the control socket answers", async () => {
    const sock = join(dir, "c.sock");
    const fake = fakeServer(sock, (msg, reply) => reply({ id: msg.id, result: {} }));
    process.env.CODEX_COLLAB_SERVER = "auto";
    process.env.CODEX_COLLAB_SERVER_SOCKET = sock;
    try {
      const client = await connectAppServer();
      expect(client.server.kind).toBe("shared");
      await client.close();
    } finally {
      fake.stop();
    }
  });

  test("shared insists: no socket is an error that names it and the remedy", async () => {
    process.env.CODEX_COLLAB_SERVER = "shared";
    process.env.CODEX_COLLAB_SERVER_SOCKET = join(dir, "missing.sock");
    const err = await connectAppServer().catch((e: unknown) => e) as Error;
    expect(err.message).toContain("missing.sock");
    expect(err.message).toContain("codex app-server daemon start");
  });

  test.skipIf(onWindows)("a socket file that nothing serves is skipped under auto and fatal under shared", async () => {
    const sock = join(dir, "dead.sock");
    writeFileSync(sock, ""); // a plain file where a socket used to be
    process.env.CODEX_COLLAB_SERVER_SOCKET = sock;
    process.env.CODEX_COLLAB_SERVER = "shared";
    const err = await connectAppServer().catch((e: unknown) => e) as Error;
    expect(err.message).toContain("Could not attach");
    // auto falls through to the private path — which needs a real codex;
    // a mock command keeps the test hermetic and proves the decision alone.
    process.env.CODEX_COLLAB_SERVER = "auto";
    const mock = join(dir, "mock.ts");
    writeFileSync(mock, `
      const dec = new TextDecoder(); let buf = "";
      for await (const chunk of Bun.stdin.stream()) { buf += dec.decode(chunk);
        let i; while ((i = buf.indexOf("\\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
          const m = JSON.parse(line); if (m.method === "initialize") console.log(JSON.stringify({ id: m.id, result: { userAgent: "mock-private/1" } })); } }
    `);
    const client = await connectAppServer({ command: ["bun", "run", mock] });
    expect(client.server.kind).toBe("private");
    await client.close();
  });

  test.skipIf(onWindows)("private never looks at the socket", async () => {
    const sock = join(dir, "c.sock");
    let touched = false;
    const fake = fakeServer(sock, (msg, reply) => { touched = true; reply({ id: msg.id, result: {} }); });
    process.env.CODEX_COLLAB_SERVER = "private";
    process.env.CODEX_COLLAB_SERVER_SOCKET = sock;
    const mock = join(dir, "mock.ts");
    writeFileSync(mock, `
      const dec = new TextDecoder(); let buf = "";
      for await (const chunk of Bun.stdin.stream()) { buf += dec.decode(chunk);
        let i; while ((i = buf.indexOf("\\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
          const m = JSON.parse(line); if (m.method === "initialize") console.log(JSON.stringify({ id: m.id, result: { userAgent: "mock-private/1" } })); } }
    `);
    try {
      const client = await connectAppServer({ command: ["bun", "run", mock] });
      expect(client.server.kind).toBe("private");
      expect(touched).toBe(false);
      await client.close();
    } finally {
      fake.stop();
    }
  });
});
