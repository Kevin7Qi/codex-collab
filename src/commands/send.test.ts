// src/commands/send.test.ts — `send` and `peers` against a fake Claude Code session
//
// The fake session is a local endpoint served by this test process, registered
// under a holder's pid in an isolated registry; the CLI runs as a
// subprocess against an isolated HOME, so its task records, and its
// receiver's transient registration and socket, never touch the real ones.
// The reply leg is exercised for real: the fake connects back to the address
// the receiver advertised.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test as bunTest, type TestOptions } from "bun:test";
import { spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { markSpawnedSessionStopped, readSpawnedSessions, spawnedSessionName } from "../claude-sessions";
import { resolveWorkspaceDir, workspaceKey } from "../config";
import { choiceNotAppliedNote, composeMessage, nextExpiryLook, senderName, splitTarget, sweepDeadReceivers, watchForBlocked, watchForLost, watchForStalledTurn } from "./send";
import { formatSessions, unverifiedNotice, whereItLives } from "./peers";
import { channelName, hostIdentity, hostLogFile, messageIdsSince, readHostClaim, readHostState, readMessage, writeMessage } from "../claude-channel";
import { createRun, registerThread } from "../threads";
import type { RunRecord } from "../types";
import { hookCommand, installCodexHooks, noteHookRan } from "../codex-hooks";
import { listTasks, loadTask, taskLogFile, updateTask, type TaskRecord } from "../claude-tasks";
import { buildRegistryEntry, matchesPeerAuth, newPeerToken, peerAuthFrame, procStartOf, removePeerEntry, spawnRegistryHolder, workspaceSuffix, writePeerEntry } from "../claude-registry";
import { buildEnvelope, parseEnvelope } from "../claude-envelope";
import { codexThreadId, insideCodexSandbox } from "../codex-session";
import { replyComesByItself } from "./task-outcome";
import { isLocalWindowsPipe, localAddress, localSocketAcceptsConnections } from "../local-ipc";
import { replaceFileSync } from "../atomic-replace";

const installedCli = join(import.meta.dir, "..", "cli.ts");
const TEST_HOME = mkdtempSync(join(tmpdir(), "codex-collab-send-home-"));
const onWindows = process.platform === "win32";
const CLI = onWindows ? join(TEST_HOME, "cli.ts") : installedCli;
const proxyDir = join(TEST_HOME, "codex-proxy");
const REGISTRY = join(TEST_HOME, "sessions");
const JOBS = join(TEST_HOME, "jobs");
const WS = join(TEST_HOME, "ws");
/** The Codex thread the CLI runs in (CODEX_THREAD_ID): one of its own for
 *  each case (beforeEach). A task an earlier case left waiting may end late,
 *  on a slow runner, and tell its thread; it is not this case's thread, so
 *  its notice is not in this case's mailbox, nor woken for. */
let THREAD = randomUUID();
/** Where the hook notes that Codex ran it in a thread, under this HOME. */
const HOOK_RUNS = join(TEST_HOME, ".codex-collab", "hook-runs");
const DROP_LOG = join(TEST_HOME, "pipe-drop.log");

type FixtureTrace = {
  startedAt: number;
  home?: string;
  commands: Array<{ command: string; result: () => CliRun }>;
  replyErrors: string[];
  pipeSteps: string[];
  interrupt?: { pid: number; requestedAt: number };
};
let fixtureTrace: FixtureTrace | undefined;

function withFixtureEvidence(register: typeof bunTest) {
  return (name: string, fn: () => void | Promise<unknown>, options?: number | TestOptions) => register(name, async () => {
    const trace: FixtureTrace = { startedAt: Date.now(), commands: [], replyErrors: [], pipeSteps: [] };
    fixtureTrace = trace;
    try {
      await fn();
    } catch (error) {
      try { console.error(fixtureEvidence(name, trace)); } catch (diagnosticError) {
        console.error(`Could not read the fixture evidence for ${name}:`, diagnosticError);
      }
      throw error;
    } finally {
      if (fixtureTrace === trace) fixtureTrace = undefined;
    }
  }, options);
}

const test = Object.assign(withFixtureEvidence(bunTest), {
  skipIf: (condition: boolean) => withFixtureEvidence(bunTest.skipIf(condition)),
});

const fixturePath = (bin: string) => [bin, process.env.PATH ?? ""].join(delimiter);
// Each case spawns the CLI; the reaper cases also wait out a linger.
/** Every limit here ends a wait on something that hangs; none says how fast it
 *  should be. On Windows 10 a program can take 3 s to start, and a case that
 *  starts a dozen took half a minute. */
const PATIENCE = onWindows ? 4 : 1;
setDefaultTimeout(30_000 * PATIENCE);

interface FakeSession {
  name: string;
  socketPath: string;
  received: Array<{ fromName: string; replyPath: string; text: string }>;
  reply: ((text: string) => string | null) | null;
  server: { stop(force?: boolean): void };
  token?: string;
  entryPath: string;
  stop(): void;
}

let fakes: FakeSession[] = [];
let n = 0;

/** A fake Claude session: registered, listening, replying (unless told not
 *  to) by connecting back to the sender's advertised address. */
function startFake(name: string, opts: { reply?: ((text: string) => string | null) | null; cwd?: string; status?: string; kind?: string; registry?: string } = {}): FakeSession {
  const socketPath = onWindows
    ? `\\\\.\\pipe\\LOCAL\\claude-test-${randomUUID()}`
    : join(tmpdir(), `cc-fake-${process.pid}-${++n}.sock`);
  const fake: FakeSession = {
    name,
    socketPath,
    received: [],
    reply: opts.reply === undefined ? (t) => `pong: ${t.split("\n")[0]}` : opts.reply,
    server: { stop() {} },
    token: newPeerToken(),
    entryPath: join(opts.registry ?? REGISTRY, `${process.pid}.json`),
    stop() {
      try { this.server.stop(true); } catch { /* stopped */ }
      try { unlinkSync(socketPath); } catch { /* gone */ }
      removePeerEntry(this.entryPath, socketPath);
    },
  };
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    let buffer = "";
    let authorized = fake.token === undefined;
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (!authorized) {
          if (!matchesPeerAuth(line, fake.token!)) { socket.destroy(); return; }
          authorized = true;
          continue;
        }
        const msg = parseEnvelope(line);
        if (!msg) continue;
        fake.received.push({ fromName: msg.fromName, replyPath: msg.replyPath, text: msg.text });
        const answer = fake.reply?.(msg.text);
        if (answer != null) speak(fake, msg.replyPath, answer);
      }
    });
  });
  server.listen(socketPath);
  fake.server = { stop(force) {
    if (force) for (const socket of sockets) socket.destroy();
    server.close();
  } };
  if (opts.registry === undefined) fakes.push(fake);
  return fake;
}

/** Register `fake` under a live process of its own (a sleeper), so several
 *  fakes can coexist with filename === pid. */
function registerFake(fake: FakeSession, opts: { cwd?: string; status?: string; kind?: string; sessionId?: string; jobId?: string } = {}): ReturnType<typeof spawn> {
  const sleeper = spawnRegistryHolder();
  const registry = fake.entryPath ? dirname(fake.entryPath) : REGISTRY;
  if (registry === REGISTRY) sleepers.push(sleeper);
  const pid = sleeper.pid!;
  // ps needs a moment before it reports the child.
  const start = procStartOf(pid);
  fake.entryPath = join(registry, `${pid}.json`);
  writePeerEntry(fake.entryPath, {
    ...buildRegistryEntry({
      pid,
      cwd: opts.cwd ?? WS,
      name: fake.name,
      socketPath: fake.socketPath,
      version: "2.1.261",
      procStart: start,
      sessionId: opts.sessionId ?? "00000000-0000-4000-8000-0000000000aa",
    }),
    status: opts.status ?? "idle",
    kind: opts.kind ?? "interactive",
    ...(opts.jobId ? { jobId: opts.jobId } : {}),
  }, fake.token);
  return sleeper;
}

const sleepers: ReturnType<typeof spawn>[] = [];

/** The CLI's environment: isolated HOME and registry, no sandbox markers
 *  unless a test sets them, Codex's thread id as Codex would pass it. */
function cliEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  if (onWindows) {
    env.USERPROFILE = TEST_HOME;
    for (const key of Object.keys(env)) if (/^path$/i.test(key)) delete env[key];
  }
  delete env.CODEX_SANDBOX;
  delete env.CODEX_SANDBOX_NETWORK_DISABLED;
  // Fast polls: a receiver left waiting by one test sees its session gone,
  // and ends, within a moment of that test's cleanup.
  // A background session that goes is looked for again for Claude Code's
  // restart window: a moment, here, not half a minute.
  // Codex's and Claude Code's own configs, where each keeps the folders it
  // trusts, are the test's: `send` may write Claude Code's. Claude Code's
  // job states too: whether Remote Control reaches a session is read there.
  // A thread's mailbox is looked at often, and its channel host looks for
  // its sessions often: one a test leaves behind goes within a second of
  // that test's cleanup.
  return { ...env, HOME: TEST_HOME, CODEX_HOME: join(TEST_HOME, ".codex"), CODEX_COLLAB_CLAUDE_CONFIG: join(TEST_HOME, ".claude.json"), CODEX_COLLAB_SESSIONS_DIR: REGISTRY, CODEX_COLLAB_JOBS_DIR: JOBS, CODEX_COLLAB_NO_UPDATE_CHECK: "1", CODEX_COLLAB_REAP_POLL_MS: "500", CODEX_COLLAB_LOST_POLL_MS: "100", CODEX_COLLAB_TASK_POLL_MS: "50", CODEX_COLLAB_RESTART_GRACE_MS: "1500", CODEX_COLLAB_CONTINUE_GRACE_MS: "1500", CODEX_COLLAB_INBOX_POLL_MS: "50", CODEX_COLLAB_CHANNEL_CHECK_MS: "300", CODEX_THREAD_ID: THREAD, ...extra,
    ...(onWindows ? { PATH: [proxyDir, extra.PATH ?? process.env.PATH ?? ""].join(delimiter) } : {}) };
}

/** Speak to a sender's advertised reply address as `fake`. */
function speak(fake: FakeSession, replyPath: string, text: string, trace = fixtureTrace): void {
  const line = buildEnvelope({ text, ourSocketPath: fake.socketPath, ourName: fake.name, mode: "prompting" });
  sendFixtureEnvelope(replyPath, line, dirname(fake.entryPath), trace);
}

function fixtureAuthFrame(path: string, registry = REGISTRY): string {
  const previous = process.env.CODEX_COLLAB_SESSIONS_DIR;
  try {
    process.env.CODEX_COLLAB_SESSIONS_DIR = registry;
    return peerAuthFrame(path);
  } finally {
    if (previous === undefined) delete process.env.CODEX_COLLAB_SESSIONS_DIR;
    else process.env.CODEX_COLLAB_SESSIONS_DIR = previous;
  }
}

function endpointExists(path: string): boolean | Promise<boolean> {
  return isLocalWindowsPipe(path) ? localSocketAcceptsConnections(path) : existsSync(path);
}

function sendFixtureEnvelope(path: string, line: string, registry = REGISTRY, trace = fixtureTrace): void {
  const payload = fixtureAuthFrame(path, registry) + line;
  const socket = connect({ path }, () => socket.end(payload));
  socket.on("error", (error: NodeJS.ErrnoException) => {
    trace?.replyErrors.push(`${new Date().toISOString()} ${path}: ${error.message}`);
  });
}

/** Wait until a fake session has taken in `n` messages. A `send` returns
 *  once its message is written to the session's socket; the fake reads it in
 *  this process a moment later, which on a loaded machine is after the
 *  command has returned. */
async function got(fake: FakeSession, n = 1): Promise<void> {
  await waitFor(() => fake.received.length >= n, 10_000);
}

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const until = Date.now() + ms * PATIENCE;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error("waitFor: condition not met");
    await new Promise((r) => setTimeout(r, 20));
  }
}

interface CliRun { stdout: string; stderr: string; code: number }

/** Start the CLI and keep watching it: `stdout()` is what it printed so far. */
function runCliLive(args: string[], env: Record<string, string> = {}, input?: string): { child: ReturnType<typeof spawn>; stdout: () => string; done: Promise<CliRun> } {
  return spawnCli(args, WS, cliEnv(env), input);
}

function spawnCli(args: string[], cwd: string, env: Record<string, string>, input?: string, { entry = CLI, timeout = 25_000 * PATIENCE, trace = fixtureTrace }: { entry?: string; timeout?: number | null; trace?: FixtureTrace } = {}) {
  const child = spawn(process.execPath, ["run", entry, ...args], {
    cwd,
    env,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (d) => { stdout += d.toString(); });
  child.stderr!.on("data", (d) => { stderr += d.toString(); });
  if (input !== undefined) child.stdin!.end(input);
  const timer = timeout === null ? undefined : setTimeout(() => child.kill("SIGKILL"), timeout);
  const done = new Promise<CliRun>((resolve) => {
    child.on("close", (code, signal) => { clearTimeout(timer); resolve({ stdout, stderr, code: code ?? (signal ? 128 : -1) }); });
  });
  trace?.commands.push({
    command: `${args[0]} (pid ${child.pid ?? "not started"})`,
    result: () => ({ stdout, stderr, code: child.exitCode ?? (child.signalCode ? 128 : -1) }),
  });
  return { child, stdout: () => stdout, done };
}

/** The CLI, run from `cwd` with exactly `env`, without blocking this
 *  process: it serves the fake sessions a send delivers to. */
function runCliIn(args: string[], cwd: string, env: Record<string, string>): Promise<CliRun> {
  return spawnCli(args, cwd, env).done;
}

function runCli(args: string[], env: Record<string, string> = {}, input?: string): Promise<CliRun> {
  return runCliLive(args, env, input).done;
}

function runCliSync(args: string[], options: SpawnSyncOptionsWithStringEncoding) {
  const result = spawnSync(process.execPath, ["run", CLI, ...args], { ...options, windowsHide: true });
  fixtureTrace?.commands.push({
    command: `${args[0]} (pid ${result.pid || "not started"})`,
    result: () => ({
      stdout: result.stdout ?? "",
      stderr: result.stderr || result.error?.message || "",
      code: result.status ?? (result.signal ? 128 : -1),
    }),
  });
  return result;
}

function writeConfig(cfg: Record<string, unknown>): void {
  mkdirSync(join(TEST_HOME, ".codex-collab"), { recursive: true });
  writeFileSync(join(TEST_HOME, ".codex-collab", "config.json"), JSON.stringify(cfg));
}

function removeConfig(): void {
  rmSync(join(TEST_HOME, ".codex-collab", "config.json"), { force: true });
}

/** Our hooks as `config codex-hook on` writes them, for a stand-in install. */
const HOOK_COMMAND = onWindows ? hookCommand(process.execPath, CLI) : hookCommand("/opt/bun", "/home/u/.local/bin/codex-collab");

function standInSharedServer(control: string, options: {
  fetch: (req: Request, server: Bun.Server<undefined>) => Response;
  websocket: Bun.WebSocketHandler<undefined>;
}, proxy = proxyDir) {
  const server = onWindows ? Bun.serve({ ...options, hostname: "127.0.0.1", port: 0 }) : Bun.serve({ ...options, unix: control });
  if (onWindows) {
    writeFileSync(control, "");
    mkdirSync(proxy, { recursive: true });
    writeFileSync(join(proxy, "codex.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0proxy.cjs"\r\n`);
    writeFileSync(join(proxy, "proxy.cjs"), `
      const socket = require("node:net").connect(${server.port}, "127.0.0.1");
      process.stdin.pipe(socket).pipe(process.stdout);
    `);
  }
  return { stop(force?: boolean) {
    server.stop(force);
    if (onWindows) {
      rmSync(control, { force: true });
    }
  } };
}

/** Codex runs the hooks in THREAD: they are on (with `cfg`), ours are in its
 *  hooks file, and the hook has run there with them — which also hands over
 *  whatever earlier cases left for the thread. Returns what undoes it. */
function hooksRunning(cfg: Record<string, unknown> = {}): () => void {
  const hooksFile = join(TEST_HOME, ".codex", "hooks.json");
  installCodexHooks(HOOK_COMMAND, hooksFile);
  writeConfig({ "codex-hook": "on", ...cfg });
  runCliSync(["hook"], { cwd: WS, env: cliEnv({}), input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: THREAD }), encoding: "utf-8" });
  return () => {
    removeConfig();
    rmSync(hooksFile, { force: true });
  };
}

function wakeFixture() {
  const home = mkdtempSync(join(TEST_HOME, "wake-"));
  const cwd = join(home, "ws");
  const registry = join(home, "sessions");
  const codex = join(home, ".codex");
  const data = join(home, ".codex-collab");
  const proxy = join(home, "codex-proxy");
  const thread = randomUUID();
  const trace = fixtureTrace;
  if (trace) trace.home = home;
  for (const dir of [cwd, registry, data]) mkdirSync(dir);
  const env = cliEnv({
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: codex,
    CODEX_THREAD_ID: thread,
    CODEX_COLLAB_SESSIONS_DIR: registry,
    CODEX_COLLAB_JOBS_DIR: join(home, "jobs"),
    CODEX_COLLAB_CLAUDE_CONFIG: join(home, ".claude.json"),
  });
  if (onWindows) env.PATH = [proxy, env.PATH].join(delimiter);
  const state = join(data, "workspaces", workspaceKey(cwd));
  const hook = () => spawnCli(["hook"], cwd, env, JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: thread }), { timeout: null, trace }).done;
  let fake: FakeSession | undefined;
  let sleeper: ReturnType<typeof spawn> | undefined;
  return {
    home, cwd, codex, proxy, thread, state, hook,
    async enableHooks() {
      installCodexHooks(HOOK_COMMAND, join(codex, "hooks.json"));
      writeFileSync(join(data, "config.json"), JSON.stringify({ "codex-hook": "on", "codex-wake": "on" }));
      expect((await hook()).code).toBe(0);
      expect(existsSync(join(data, "hook-runs", thread))).toBe(true);
    },
    start(name: string) {
      fake = startFake(name, { reply: null, registry });
      sleeper = registerFake(fake, { cwd });
      return fake;
    },
    send(message: string, entry?: string) {
      return spawnCli(["send", message, "--no-wait"], cwd, env, undefined, { entry, timeout: entry ? null : undefined, trace }).done;
    },
    speak(fake: FakeSession, text: string) {
      speak(fake, fake.received[0].replyPath, text, trace);
    },
    inboxTexts() {
      return messageIdsSince(state, thread).map(id => readMessage(state, thread, id)?.text);
    },
    stop() {
      fake?.stop();
      try { sleeper?.kill(); } catch { /* gone */ }
      const host = readHostClaim(state);
      if (host && hostIdentity(host) === "live") {
        try { signalCli(host.pid); } catch { /* gone */ }
      }
    },
  };
}

/** A fake `claude` on PATH. `--bg` logs itself, announces a job id, and
 *  registers a live entry (a sleeper it starts) whose socket is `socketPath`
 *  — a fake session this test serves. The first start is job `cafe0001`
 *  with session id `sessionId`; each later one gets a job id and a session
 *  id of its own (`cafe0002` and `<sessionId>-2`, and so on), as Claude Code
 *  gives a resumed session. `stop <id>` only logs, so a reaper's
 *  confirming look finds the entry still live and signals the sleeper. */
function writeFakeClaude(binDir: string, socketPath: string, sessionId = "s", opts: { stopDelaySec?: number; untrusted?: boolean; trustGate?: boolean } = {}): void {
  mkdirSync(binDir, { recursive: true });
  if (onWindows) {
    writeWindowsClaude(binDir, { ...opts, sessionId, socketPath, token: fakes.find(fake => fake.socketPath === socketPath)?.token });
    return;
  }
  writeFileSync(join(binDir, "claude"), `#!/bin/sh
case "$1" in
  --bg)
    echo bg >> "${binDir}/bg.log"
    for a in "$@"; do printf '%s\\n' "$a"; done > "${binDir}/args.log"${opts.trustGate ? `
    if ! FAKE_CWD="$(pwd)" bun -e 'const c = JSON.parse(require("fs").readFileSync(process.env.CODEX_COLLAB_CLAUDE_CONFIG, "utf8")); process.exit(c.projects?.[process.env.FAKE_CWD]?.hasTrustDialogAccepted === true ? 0 : 1)'; then
      echo "Workspace not trusted. Run \\\`claude\\\` in $(pwd) once and accept the trust prompt, then retry." >&2; exit 1
    fi` : ""}${opts.untrusted ? `
    echo "Workspace not trusted. Run \\\`claude\\\` in $(pwd) once and accept the trust prompt, then retry." >&2
    exit 1` : ""}
    n=$(wc -l < "${binDir}/bg.log" | tr -d ' ')
    id="cafe000$n"
    sid="${sessionId}"
    if [ "$n" -gt 1 ]; then sid="${sessionId}-$n"; fi
    echo "backgrounded · $id · $3"
    sleep 300 </dev/null >/dev/null 2>&1 &
    pid=$!
    echo "$pid" >> "${binDir}/sleepers"
    start=$(TZ=UTC LC_ALL=C ps -o lstart= -p "$pid" | sed 's/^ *//;s/ *$//')
    now="$(date +%s)000"
    printf '{"pid":%s,"sessionId":"%s","cwd":"%s","startedAt":%s,"procStart":"%s","version":"2.1.261","peerProtocol":1,"kind":"bg","jobId":"%s","entrypoint":"cli","messagingSocketPath":"%s","name":"%s","nameSource":"peer","status":"idle","updatedAt":%s,"statusUpdatedAt":%s}' \\
      "$pid" "$sid" "$(pwd)" "$now" "$start" "$id" "${socketPath}" "$3" "$now" "$now" > "$CODEX_COLLAB_SESSIONS_DIR/$pid.json"
    ;;
  stop) echo "stop $2" >> "${binDir}/stop.log"${opts.stopDelaySec ? `; sleep ${opts.stopDelaySec}` : ""} ;;
esac
`, { mode: 0o755 });
}

function killFakeSleepers(binDir: string): void {
  try {
    for (const line of readFileSync(join(binDir, "sleepers"), "utf-8").split("\n")) {
      const pid = Number(line.trim());
      if (pid > 0) { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
    }
  } catch { /* none started */ }
}

/** A fake `claude` that starts a session under each of several names, each
 *  with a socket, a session id and a job id of its own, and keeps the
 *  arguments of every start (`args.log`, a line per start). */
function writeFakeClaudeNamed(binDir: string, sessions: Array<{ name: string; socketPath: string; sessionId: string }>): void {
  // `sessionId` is all but the last character: each start gets one more, the
  // number of the start, as Claude Code gives a resumed session a new id.
  mkdirSync(binDir, { recursive: true });
  if (onWindows) {
    writeWindowsClaude(binDir, { sessions: sessions.map(session => ({ ...session, token: fakes.find(fake => fake.socketPath === session.socketPath)?.token })) });
    return;
  }
  writeFileSync(join(binDir, "claude"), `#!/bin/sh
case "$1" in
  --bg)
    # A file named "refuse" makes every start fail, as a model Claude Code
    # will not take does.
    if [ -e "${binDir}/refuse" ]; then echo "error: model not available" >&2; exit 1; fi
    echo bg >> "${binDir}/bg.log"
    printf '%s\n' "$*" >> "${binDir}/args.log"
    n=$(wc -l < "${binDir}/bg.log" | tr -d ' ')
    id="cafe010$n"
    case "$3" in
${sessions.map((x) => `      "${x.name}") sock="${x.socketPath}"; sid="${x.sessionId}$n" ;;`).join("\n")}
      *) echo "no fake session named $3" >&2; exit 1 ;;
    esac
    echo "backgrounded · $id · $3"
    sleep 300 </dev/null >/dev/null 2>&1 &
    pid=$!
    echo "$pid" >> "${binDir}/sleepers"
    start=$(TZ=UTC LC_ALL=C ps -o lstart= -p "$pid" | sed 's/^ *//;s/ *$//')
    now="$(date +%s)000"
    printf '{"pid":%s,"sessionId":"%s","cwd":"%s","startedAt":%s,"procStart":"%s","version":"2.1.261","peerProtocol":1,"kind":"bg","jobId":"%s","entrypoint":"cli","messagingSocketPath":"%s","name":"%s","nameSource":"peer","status":"idle","updatedAt":%s,"statusUpdatedAt":%s}' \\
      "$pid" "$sid" "$(pwd)" "$now" "$start" "$id" "$sock" "$3" "$now" "$now" > "$CODEX_COLLAB_SESSIONS_DIR/$pid.json"
    ;;
  stop) echo "stop $2" >> "${binDir}/stop.log" ;;
esac
`, { mode: 0o755 });
}

function writeWindowsClaude(binDir: string, options: Record<string, unknown>): void {
  const exe = join(binDir, "claude.exe");
  if (!existsSync(exe)) linkSync(join(TEST_HOME, "claude.exe"), exe);
  writeFileSync(join(binDir, "fake-claude.json"), JSON.stringify(options));
}

/** End the fake session a spawn-path test started, and leave its record
 *  stopped at `when` — as if its reaper had stopped it then. */
async function stopSpawnedAt(binDir: string, when: Date): Promise<void> {
  killFakeSleepers(binDir);
  clearRegistry();
  await new Promise((r) => setTimeout(r, 900)); // its reaper sees it gone
  markSpawnedRecordsStopped(when);
}

function markSpawnedRecordsStopped(when: Date): void {
  const root = join(TEST_HOME, ".codex-collab", "workspaces");
  for (const d of readdirSync(root)) {
    const stateDir = join(root, d);
    for (const record of readSpawnedSessions(stateDir)) {
      markSpawnedSessionStopped(stateDir, record.id, when);
    }
  }
}

/** The reapers still running under the test HOME. Each keeps a log named
 *  for its session and its pid while it runs, and is taken for one only
 *  while that pid runs `reap-claude`. */
function liveReapers(id?: string): number[] {
  const root = join(TEST_HOME, ".codex-collab", "workspaces");
  const pids: number[] = [];
  let dirs: string[] = [];
  try { dirs = readdirSync(root); } catch { return pids; }
  for (const d of dirs) {
    let names: string[] = [];
    try { names = readdirSync(join(root, d, "reapers")); } catch { continue; }
    for (const name of names) {
      if (id && !name.startsWith(id + "-")) continue;
      const m = /-(\d+)\.log$/.exec(name);
      if (!m) continue;
      if (onWindows) {
        if (alive(Number(m[1]))) pids.push(Number(m[1]));
        continue;
      }
      const ps = spawnSync("ps", ["-p", m[1], "-o", "args="], { encoding: "utf-8", windowsHide: true });
      if (ps.status === 0 && ps.stdout.includes("reap-claude")) pids.push(Number(m[1]));
    }
  }
  return pids;
}

/** Spawn-path tests share one workspace, and each test's fake `claude`
 *  starts its job ids from the same one. A reaper an earlier test left
 *  behind takes the next test's session for its own, come back as another process, and stops
 *  it after its own test's linger; or, finding its session gone, marks it
 *  stopped, which the next test's `send` would then resume. So each such
 *  test starts with no reaper running and no records: the reapers are
 *  stopped and seen gone, however slow the machine is. */
async function settleSpawnState(): Promise<void> {
  for (const pid of liveReapers()) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  await waitFor(() => liveReapers().length === 0, 15_000);
  const root = join(TEST_HOME, ".codex-collab", "workspaces");
  try {
    for (const d of readdirSync(root)) {
      rmSync(join(root, d, "spawned-claude.json"), { force: true });
      rmSync(join(root, d, "reapers"), { recursive: true, force: true });
    }
  } catch { /* no state yet */ }
}

/** Codex's own record of the test's thread (CODEX_THREAD_ID), saying which
 *  folder the session works in; null removes it. */
function codexRecord(cwd: string | null): void {
  const day = join(TEST_HOME, ".codex", "sessions", "2026", "10", "17");
  const file = join(day, `rollout-2026-10-17T00-00-00-${THREAD}.jsonl`);
  if (cwd === null) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(day, { recursive: true });
  writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: THREAD, cwd } }) + "\n");
}

/** The id `send` announced for the task it recorded. */
function taskIdOf(stdout: string): string {
  const m = /as task ([0-9a-f]{8})\./.exec(stdout);
  if (!m) throw new Error(`no task id in: ${stdout}`);
  return m[1];
}

function fixtureEvidence(name: string, trace: FixtureTrace): string {
  const out = [`Fixture evidence: ${name}`];
  const taskIds = new Set<string>();
  for (const { command, result } of trace.commands.slice(-6)) {
    const { stdout, stderr, code } = result();
    for (const match of stdout.matchAll(/ as task ([0-9a-f]{8})\./g)) taskIds.add(match[1]);
    out.push(`${command}, exit ${code}: stdout: ${stdout.trim().slice(-700) || "(empty)"}`,
      `stderr: ${stderr.trim().slice(-1500) || "(empty)"}`);
  }
  const tail = (file: string, limit = 12) => {
    try { return readFileSync(file, "utf-8").trim().split(/\r?\n/).slice(-limit).join("\n").slice(-2400) || "(empty)"; }
    catch (error) { return `(${(error as NodeJS.ErrnoException).code ?? "unreadable"})`; }
  };
  if (trace.pipeSteps.length) out.push(...trace.pipeSteps, `pipe-drop.log: ${tail(DROP_LOG, 4)}`);
  if (trace.interrupt) {
    const { pid, requestedAt } = trace.interrupt;
    const marker = join(TEST_HOME, `signal-${pid}`);
    out.push(`${new Date(requestedAt).toISOString()} requested SIGINT for PID ${pid}`,
      `interrupt marker at failure: ${tail(marker, 1)}`, `interrupt child trace: ${tail(marker + ".log", 4)}`);
  }
  if (trace.replyErrors.length) out.push("Fixture reply socket errors:", ...trace.replyErrors.slice(-8));

  const root = join(trace.home ?? TEST_HOME, ".codex-collab", "workspaces");
  const dirs = existsSync(root) ? readdirSync(root) : [];
  const modified = (file: string) => {
    try { return statSync(file).mtimeMs; } catch { return 0; }
  };
  const tasks = dirs.flatMap(dir => {
    const state = join(root, dir);
    const tasksDir = join(state, "tasks");
    if (!existsSync(tasksDir)) return [];
    return readdirSync(tasksDir).flatMap(file => {
      const id = /^([0-9a-f]{8})\.(?:json|log)$/.exec(file)?.[1];
      if (!id) return [];
      const time = modified(join(tasksDir, file));
      return time >= trace.startedAt || taskIds.has(id) ? [{ id, state, time }] : [];
    });
  }).sort((a, b) => b.time - a.time);
  const receivers = [...new Map(tasks.map(task => [task.id, task])).values()].slice(0, 4);
  if (!receivers.length) out.push("receiver logs: (no task recorded during this test)");
  for (const { id, state } of receivers) {
    const record = loadTask(state, id);
    out.push(`receiver ${id} (${record?.status ?? "no record"}): ${tail(taskLogFile(state, id))}`);
  }
  const hosts = dirs.map(dir => ({ dir, file: hostLogFile(join(root, dir)) }))
    .sort((a, b) => modified(b.file) - modified(a.file)).slice(0, 2);
  if (!hosts.length) out.push("host logs: (none)");
  for (const { dir, file } of hosts) out.push(`host.log of ${dir}: ${tail(file)}`);
  return out.join("\n");
}

/** What a channel host said it did, and the task it should have seen, for
 *  a failure that only shows on a CI runner: the host's log is the one
 *  place that says why an address was closed. */
function hostEvidence(taskId: string): string {
  const root = join(TEST_HOME, ".codex-collab", "workspaces");
  const out: string[] = [];
  try {
    for (const d of readdirSync(root)) {
      if (!existsSync(join(root, d, "tasks", `${taskId}.json`))) continue;
      const log = join(root, d, "channels", "host.log");
      out.push(`host.log of ${d}:`, existsSync(log) ? readFileSync(log, "utf-8").split("\n").slice(-40).join("\n") : "(none)");
      const tasks = readdirSync(join(root, d, "tasks"));
      // A record being written shows as `<id>.json.tmp-<pid>`; receivers keep their logs here too.
      out.push(`tasks directory: ${tasks.length} entries; not records: ${tasks.filter((f) => !/^[0-9a-f]{8}\.json$/.test(f)).join(", ") || "none"}`);
    }
  } catch (e) { out.push(`could not read the state: ${e instanceof Error ? e.message : String(e)}`); }
  out.push(`task ${taskId} at ${new Date().toISOString()}: ${JSON.stringify(taskRecord(taskId))}`);
  return out.join("\n");
}

/** The CLI's task records, under the test HOME. */
function taskRecord(id: string): Record<string, unknown> | null {
  const root = join(TEST_HOME, ".codex-collab", "workspaces");
  try {
    for (const d of readdirSync(root)) {
      const f = join(root, d, "tasks", `${id}.json`);
      if (existsSync(f)) return JSON.parse(readFileSync(f, "utf-8"));
    }
  } catch { /* no state yet */ }
  return null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Snapshot of live registry entries; skips files concurrently removed or
 *  rewritten by a background channel host sweep. */
function registryEntries(): Array<{ file: string; entry: Record<string, unknown> }> {
  return readdirSync(REGISTRY).flatMap((f) => {
    if (!f.endsWith(".json")) return [];
    const file = join(REGISTRY, f);
    try {
      const entry = JSON.parse(readFileSync(file, "utf-8"));
      return entry && typeof entry === "object" ? [{ file, entry: entry as Record<string, unknown> }] : [];
    } catch {
      return [];
    }
  });
}

function clearRegistry(): void {
  for (const f of readdirSync(REGISTRY)) rmSync(join(REGISTRY, f), { force: true });
}

/** The registry entries of the test thread's address. */
function addressEntries(): Array<Record<string, unknown>> {
  return registryEntries()
    .filter(({ entry }) => entry.name === channelName(WS, THREAD))
    .map(({ entry }) => entry);
}

/** What the test thread's mailbox holds, oldest first. */
function inboxTexts(): string[] {
  const root = join(TEST_HOME, ".codex-collab", "workspaces");
  try {
    for (const d of readdirSync(root)) {
      const dir = join(root, d, "channels", THREAD, "inbox");
      if (!existsSync(dir)) continue;
      return readdirSync(dir).filter((f) => f.endsWith(".json")).sort()
        .map((f) => JSON.parse(readFileSync(join(dir, f), "utf-8")).text as string);
    }
  } catch { /* no state yet */ }
  return [];
}

/** The channel host's own account of itself, under the test HOME. */
function hostState(): { pid: number; control: string } | null {
  const root = join(TEST_HOME, ".codex-collab", "workspaces");
  try {
    for (const d of readdirSync(root)) {
      const f = join(root, d, "channels", "host.json");
      if (existsSync(f)) return JSON.parse(readFileSync(f, "utf-8"));
    }
  } catch { /* no state yet */ }
  return null;
}

/** The pids of the reapers running for the session `id`. */
function reapersOf(id: string): number[] {
  if (onWindows) return liveReapers(id);
  const table = spawnSync("ps", ["-x", "-o", "pid=,args="], { encoding: "utf-8", windowsHide: true }).stdout ?? "";
  // This run's own: every test's fake sessions have the same job ids, and
  // another run of these tests on the machine has reapers of its own. A reaper's
  // command line names its folder, which is under this run's HOME.
  const home = [TEST_HOME, realpathSync(TEST_HOME)];
  return table.split("\n")
    .filter((line) => line.includes(`reap-claude ${id} `) && home.some((h) => line.includes(h)))
    .map((line) => Number(line.trim().split(/\s+/)[0]));
}

/** The reaper logs under the test HOME: one left behind is a reaper that died. */
function reaperLogs(): string[] {
  const root = join(TEST_HOME, ".codex-collab", "workspaces");
  try {
    return readdirSync(root).flatMap((d) => {
      const dir = join(root, d, "reapers");
      return existsSync(dir) ? readdirSync(dir).map((f) => join(dir, f)) : [];
    });
  } catch {
    return [];
  }
}

/** The CLI's spawned-session records, under the test HOME. */
function spawnedRecords(): unknown[] {
  const root = join(TEST_HOME, ".codex-collab", "workspaces");
  try {
    for (const d of readdirSync(root)) {
      const f = join(root, d, "spawned-claude.json");
      if (existsSync(f)) return JSON.parse(readFileSync(f, "utf-8"));
    }
  } catch { /* no state yet */ }
  return [];
}

beforeEach(() => {
  THREAD = randomUUID();
});

beforeAll(async () => {
  mkdirSync(REGISTRY, { recursive: true });
  mkdirSync(WS, { recursive: true });
  spawnSync("git", ["init", "-q", WS], { windowsHide: true });
  if (onWindows) {
    writeFileSync(CLI, `
      import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
      import { Server, Socket } from "node:net";
      const root = ${JSON.stringify(TEST_HOME)};
      const signal = root + "/signal-" + process.pid;
      const drop = root + "/drop-" + process.pid;
      const pause = process.argv[2] === "recv-task"
        ? root + "/pause-" + process.pid + "-" + process.argv[3]
        : null;
      const listeners = new Map();
      if (process.argv[2] === "recv-task" && process.env.TEST_STALL_DELIVERY) {
        const write = Socket.prototype.write;
        Socket.prototype.write = function (data, callback, ...rest) {
          if (typeof data === "string" && data.includes(process.env.TEST_STALL_DELIVERY) && typeof callback === "function") {
            return write.call(this, data, error => {
              if (error) callback(error);
            });
          }
          return write.call(this, data, callback, ...rest);
        };
      }
      if (process.argv[2] === "channel-host") {
        const listen = Server.prototype.listen;
        Server.prototype.listen = function (address, ...rest) {
          if (typeof address === "string") listeners.set(address, this);
          return listen.call(this, address, ...rest);
        };
      }
      const watcher = setInterval(() => {
        if (pause && existsSync(pause)) {
          unlinkSync(pause);
          writeFileSync(pause + ".ready", "");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
        }
        if (existsSync(signal)) {
          const name = readFileSync(signal, "utf8");
          unlinkSync(signal);
          if (process.argv[2] === "send") {
            try {
              appendFileSync(signal + ".log", new Date().toISOString() + " marker read: " +
                JSON.stringify(name) + ", listeners: " + process.listenerCount(name) + "\\n");
            } catch {}
          }
          process.emit(name);
        }
        if (existsSync(drop)) {
          const address = readFileSync(drop, "utf8");
          unlinkSync(drop);
          const listener = listeners.get(address);
          listener?.close();
          try { appendFileSync(${JSON.stringify(DROP_LOG)}, new Date().toISOString() + " host " + process.pid + " consumed drop: " + address + " (listener found: " + Boolean(listener) + ")\\n"); } catch {}
        }
      }, 20);
      watcher.unref();
      await import(${JSON.stringify(installedCli)});
    `);
    // A build takes about 3 s and has been seen to hang on CI: one that takes
    // far longer is stopped and tried once more.
    for (let attempt = 1; ; attempt++) {
      const build = Bun.spawn([process.execPath, "build", join(import.meta.dir, "..", "session-fixture.ts"), "--compile", "--outfile", join(TEST_HOME, "claude.exe")], { cwd: TEST_HOME, stderr: "pipe", windowsHide: true, timeout: 20_000, killSignal: "SIGKILL" });
      const [status, stderr] = await Promise.all([build.exited, new Response(build.stderr).text()]);
      if (status === 0) break;
      if (attempt === 2) throw new Error(stderr || "Could not build the Claude fixture");
    }
  }
}, 60_000);

// Windows kill terminates without dispatching the CLI's signal handler.
function signalCli(pid: number, signal: "SIGTERM" | "SIGINT" = "SIGTERM"): void {
  if (onWindows) {
    if (signal === "SIGINT" && fixtureTrace) fixtureTrace.interrupt = { pid, requestedAt: Date.now() };
    const marker = join(TEST_HOME, `signal-${pid}`);
    const tmp = marker + ".tmp";
    writeFileSync(tmp, signal);
    replaceFileSync(tmp, marker);
  } else process.kill(pid, signal);
}

async function pauseReceiver(pid: number, taskId: string): Promise<void> {
  if (!onWindows) {
    process.kill(pid, "SIGSTOP");
    return;
  }
  const request = join(TEST_HOME, `pause-${pid}-${taskId}`);
  writeFileSync(request, "");
  await waitFor(() => existsSync(request + ".ready"));
  expect(existsSync(request)).toBe(false);
}

afterEach(() => {
  for (const f of fakes) f.stop();
  fakes = [];
  for (const s of sleepers) { try { s.kill(); } catch { /* gone */ } }
  sleepers.length = 0;
  clearRegistry();
  // A test that ran the hook leaves its note that Codex runs it in THREAD,
  // which would change what `send` tells the next test's Codex.
  rmSync(HOOK_RUNS, { recursive: true, force: true });
});

afterAll(async () => {
  // Every host these tests started has gone by itself once its sessions did
  // (the case below says so); one still running here is stopped, so that no
  // run leaves a process behind whatever failed.
  const hosts = hostsRunning();
  for (const pid of hosts) { try { signalCli(pid); } catch { /* gone */ } }
  await waitFor(() => hosts.every(pid => !alive(pid)), 5000).catch(() => {});
  if (onWindows) {
    // A reaper's working directory keeps the fixture open until it exits.
    await settleSpawnState();
  }
  rmSync(TEST_HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** The channel hosts running for this run's workspaces: their command line
 *  names the folder, which is under this run's HOME. */
function hostsRunning(): number[] {
  if (onWindows) {
    const homes = [TEST_HOME, ...readdirSync(TEST_HOME).filter(name => name.startsWith("wake-")).map(name => join(TEST_HOME, name))];
    return homes.flatMap(home => {
      const root = join(home, ".codex-collab", "workspaces");
      if (!existsSync(root)) return [];
      return readdirSync(root).flatMap(dir => {
        const claim = readHostClaim(join(root, dir));
        return claim && hostIdentity(claim) === "live" ? [claim.pid] : [];
      });
    });
  }
  const table = spawnSync("ps", ["-x", "-o", "pid=,args="], { encoding: "utf-8", windowsHide: true }).stdout ?? "";
  const home = [TEST_HOME, realpathSync(TEST_HOME)];
  return table.split("\n")
    .filter((line) => line.includes(" channel-host ") && home.some((h) => line.includes(h)))
    .map((line) => Number(line.trim().split(/\s+/)[0]));
}

/** Whom the test thread talks to, as its host last wrote it. */
function contacts(): Array<{ name: string; sessionId: string | null }> {
  const root = join(TEST_HOME, ".codex-collab", "workspaces");
  try {
    for (const d of readdirSync(root)) {
      const f = join(root, d, "channels", THREAD, "contacts.json");
      if (existsSync(f)) return JSON.parse(readFileSync(f, "utf-8"));
    }
  } catch { /* none yet */ }
  return [];
}

describe("send helpers", () => {
  test("insideCodexSandbox reads Codex's markers", () => {
    expect(insideCodexSandbox({})).toBe(false);
    expect(insideCodexSandbox({ CODEX_SANDBOX: "seatbelt" })).toBe(true);
    // Codex keeps this one set on commands it runs outside the sandbox.
    expect(insideCodexSandbox({ CODEX_SANDBOX_NETWORK_DISABLED: "1" })).toBe(false);
  });

  test("sweepDeadReceivers removes what a dead process left, but not a socket bound at its path since it was asked", async () => {
    // A temp root and registry of its own: a socket path has a ~104-byte ceiling.
    const tmp = mkdtempSync(join(tmpdir(), "ccs-"));
    const saved = { sessions: process.env.CODEX_COLLAB_SESSIONS_DIR, tmp: process.env.TMPDIR };
    process.env.CODEX_COLLAB_SESSIONS_DIR = join(tmp, "sessions");
    process.env.TMPDIR = tmp;
    let server: ReturnType<typeof createServer> | null = null;
    try {
      const root = join(tmp, `codex-collab-${process.getuid?.() ?? "u"}`);
      mkdirSync(join(tmp, "sessions"), { recursive: true });
      mkdirSync(root, { recursive: true });
      const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true }).pid!;
      const leftBy = (name: string) => {
        const socket = localAddress(root, `thread-${name}`);
        if (!onWindows) writeFileSync(socket, "");
        const entry = join(tmp, "sessions", `${name}.json`);
        writeFileSync(entry, JSON.stringify({ pid: dead, messagingSocketPath: socket }));
        return { socket, entry };
      };
      const gone = leftBy("gone");
      const taken = leftBy("taken");
      // Left a while before the sweep, as a dead process's socket was.
      await Bun.sleep(20);
      const removed = await sweepDeadReceivers(async (socket) => {
        // A host starts while the sweep asks, and listens where the dead one did.
        if (socket === taken.socket) {
          if (!onWindows) unlinkSync(socket);
          server = createServer();
          await new Promise<void>((r) => server!.listen(socket, r));
        }
        return true;
      });
      expect(removed).toBe(2);
      expect([existsSync(gone.entry), await endpointExists(gone.socket)]).toEqual([false, false]);
      expect([existsSync(taken.entry), await endpointExists(taken.socket)]).toEqual([false, true]);
    } finally {
      (server as ReturnType<typeof createServer> | null)?.close();
      if (saved.sessions === undefined) delete process.env.CODEX_COLLAB_SESSIONS_DIR; else process.env.CODEX_COLLAB_SESSIONS_DIR = saved.sessions;
      if (saved.tmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved.tmp;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("codexThreadId accepts Codex's thread id and nothing odd", () => {
    expect(codexThreadId({ CODEX_THREAD_ID: THREAD })).toBe(THREAD);
    expect(codexThreadId({ CODEX_THREAD_ID: "not a thread" })).toBeNull();
    expect(codexThreadId({})).toBeNull();
  });

  test("senderName names the thread, the workspace and the task — one address per task", () => {
    const thread = "01a0985a-445b-7ee2-85b5-52e2b36a6ba4";
    expect(senderName(WS, thread, "abc12345")).toBe(`codex(01a0985a-${workspaceSuffix(WS)}-abc12345)`);
    expect(senderName(WS, null, "abc12345")).toBe(`codex(shell-${workspaceSuffix(WS)}-abc12345)`);
    // Short enough to show whole wherever Claude Code lists its peers.
    expect(senderName(WS, thread, "abc12345").length).toBeLessThanOrEqual(40);
  });

  test("composeMessage says who is asking and where the reply goes, and names no deadline", () => {
    const sent = composeMessage("hello", { threadId: THREAD });
    expect(sent).toBe(`hello\n\n(From Codex thread ${THREAD}. Reply to this peer when you are done; your reply is kept for it.)`);
    expect(composeMessage("fyi", { threadId: null })).toContain("(From a Codex session. Reply to this peer");
    // Nothing for a careful model to fit its work into.
    expect(sent).not.toMatch(/\d+\s*(s|m|h|sec|min)\b|waits? up to|deadline|timeout/i);
  });

  test("splitTarget: --to, else the first of two or more whether live or not, else no target", () => {
    const sessions = [{ name: "alpha" }] as Parameters<typeof splitTarget>[2];
    expect(splitTarget(["hi", "there"], "beta", sessions)).toEqual({ targetName: "beta", message: "hi there" });
    expect(splitTarget(["alpha", "hi", "there"], null, sessions)).toEqual({ targetName: "alpha", message: "hi there" });
    // A name that is not live stays a name. Folded into the message, it
    // would send that message to whoever else is live.
    expect(splitTarget(["gone-claude", "review this"], null, sessions)).toEqual({ targetName: "gone-claude", message: "review this" });
    expect(splitTarget(["gone-claude", "-"], null, sessions)).toEqual({ targetName: "gone-claude", message: "-" });
    // A live session's name alone is a forgotten message, not a message.
    expect(splitTarget(["alpha"], null, sessions)).toEqual({ targetName: "alpha", message: "" });
    expect(splitTarget(["beta"], null, sessions)).toEqual({ targetName: null, message: "beta" });
  });
});

describe("peers", () => {
  test("formatSessions aligns columns and annotates spawned sessions", () => {
    const out = formatSessions([
      { pid: 1, name: "Explore", status: "idle", kind: "interactive", cwd: "/", entrypoint: "cli", tmux: null, socketPath: "/s", sessionId: null, procStart: null, verified: true, statusUpdatedAt: null, spawned: null },
      { pid: 2, name: "claude(ws-abc123)", status: "idle", kind: "bg", cwd: "/", entrypoint: "cli", tmux: null, socketPath: "/s", sessionId: null, procStart: null, verified: true, statusUpdatedAt: 1_000_000, spawned: { id: "x", pid: 2, name: "claude(ws-abc123)", startedAt: "t", lingerSec: 1800 } },
    ], 1_000_000 + 4 * 60_000);
    const lines = out.split("\n");
    expect(lines[0]).toMatch(/^ {2}NAME +STATUS +KIND$/);
    expect(lines[1]).toMatch(/^ {2}Explore +idle +interactive$/);
    expect(lines[2]).toMatch(/^ {2}claude\(ws-abc123\) +idle +background +started by codex-collab · idle 4m 0s · stops after 30m 0s idle$/);
  });

  test("a session's row says what it runs on, from its transcript, and a started one also what it was asked for", () => {
    const base = { status: "idle" as const, cwd: "/", entrypoint: "cli", tmux: null, socketPath: "/s", procStart: null, verified: true, statusUpdatedAt: null };
    const own = { ...base, pid: 1, name: "Explore", kind: "interactive", sessionId: "own", spawned: null };
    const started = { ...base, pid: 2, name: "claude(ws-abc123)", kind: "bg", sessionId: "started", spawned: { id: "x", pid: 2, name: "claude(ws-abc123)", startedAt: "t", lingerSec: 1800, model: "opus", effort: "xhigh" } };
    const ran = (s: { sessionId: string | null }) =>
      s.sessionId === "own" ? { model: "claude-fable-5-2", effort: "high" } : s.sessionId === "started" ? { model: "claude-opus-5-5", effort: "xhigh" } : null;
    const lines = formatSessions([own, started], Date.now(), ran).split("\n");
    expect(lines[1]).toMatch(/^ {2}Explore +idle +interactive +runs claude-fable-5-2, high effort$/);
    expect(lines[2]).toMatch(/^ {2}claude\(ws-abc123\) +idle +background +started by codex-collab · asked for opus, xhigh effort · runs claude-opus-5-5, xhigh effort · stops after 30m 0s idle$/);
    // Before its first reply, what it was asked for is all there is.
    expect(formatSessions([started], Date.now(), () => null)).toMatch(/started by codex-collab · asked for opus, xhigh effort · stops after 30m 0s idle$/);
  });

  test("a session that will not take a new model or effort is named by what it runs on, once it has replied", () => {
    const base = { status: "idle" as const, cwd: "/", entrypoint: "cli", tmux: null, socketPath: "/s", procStart: null, verified: true, statusUpdatedAt: null, sessionId: null };
    const own = { ...base, pid: 1, name: "Explore", kind: "interactive", spawned: null };
    expect(choiceNotAppliedNote(own, "opus", undefined, { model: "claude-fable-5-2", effort: "high" }))
      .toBe("Explore is the user's own session and runs on what they chose (claude-fable-5-2, high effort): --model and --effort apply only to a session `send` starts, so yours did not apply (`send --new` starts one).");
    const started = { ...base, pid: 2, name: "claude(ws-abc123)", kind: "bg", spawned: { id: "x", pid: 2, name: "claude(ws-abc123)", startedAt: "t", lingerSec: 1800, model: "opus", effort: "xhigh" } };
    expect(choiceNotAppliedNote(started, "opus", "xhigh", null)).toBeNull();
    expect(choiceNotAppliedNote(started, undefined, "max", { model: "claude-opus-5-5", effort: "xhigh" }))
      .toBe("claude(ws-abc123) is already running on claude-opus-5-5, xhigh effort: --model and --effort apply only when `send` starts a session, so yours did not apply.");
    expect(choiceNotAppliedNote(started, undefined, "max", null)).toContain("is already running on opus, xhigh effort:");
  });

  test("a session says where it lives: the VS Code panel and a tmux pane are as interactive as a terminal, and harder to find", () => {
    const row = (name: string, entrypoint: string | null, tmux: string | null) =>
      ({ pid: 1, name, status: "idle" as const, kind: "interactive", entrypoint, tmux, cwd: "/", socketPath: "/s", sessionId: null, procStart: null, verified: true, statusUpdatedAt: null, spawned: null });
    expect(whereItLives({ entrypoint: "claude-vscode", tmux: null })).toBe("in VS Code");
    expect(whereItLives({ entrypoint: "cli", tmux: "work:@2.%2" })).toBe("tmux work:@2.%2");
    expect(whereItLives({ entrypoint: "cli", tmux: null })).toBeNull();
    expect(whereItLives({ entrypoint: null, tmux: null })).toBeNull();
    expect(whereItLives({ entrypoint: "sdk-ts", tmux: null })).toBe("via sdk-ts");
    const lines = formatSessions([row("notes-83", "claude-vscode", null), row("refactor", "cli", "work:@2.%2"), row("plain", "cli", null)]).split("\n");
    expect(lines[1]).toMatch(/^ {2}notes-83 +idle +interactive +in VS Code$/);
    expect(lines[2]).toMatch(/^ {2}refactor +idle +interactive +tmux work:@2\.%2$/);
    expect(lines[3]).toMatch(/^ {2}plain +idle +interactive$/);
  });

  test("a session listed on its socket alone is marked on its row only where rows differ; when none could be checked, it is said once", () => {
    const row = (name: string, verified: boolean) =>
      ({ pid: 1, name, status: "idle" as const, kind: "interactive", cwd: "/", entrypoint: "cli", tmux: null, socketPath: "/s", sessionId: null, procStart: "236353382", verified, statusUpdatedAt: null, spawned: null });
    // Mixed: the mark tells the rows apart, and no general notice is due.
    const mixed = [row("Explore", true), row("Remote", false)];
    const lines = formatSessions(mixed).split("\n");
    expect(lines[1]).toMatch(/^ {2}Explore +idle +interactive$/);
    expect(lines[2]).toMatch(/^ {2}Remote +idle +interactive +unverified: its process cannot be checked from here$/);
    expect(unverifiedNotice(mixed)).toBeNull();
    // From inside Codex's sandbox nothing can be checked: a mark on every
    // row would say nothing, so the rows stay clean and one line explains.
    const sandboxed = [row("Explore", false), row("Other", false)];
    expect(formatSessions(sandboxed)).not.toContain("unverified");
    expect(unverifiedNotice(sandboxed)).toMatch(/^Seen from inside a sandbox: .*`codex-collab send` checks again, outside the sandbox, before it delivers\.$/);
    expect(unverifiedNotice([row("Explore", true)])).toBeNull();
    expect(unverifiedNotice([])).toBeNull();
  });

  test("lists the live session in the workspace, and says when there is none", async () => {
    const fake = startFake("fake-claude");
    registerFake(fake);
    const listed = await runCli(["peers"]);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("fake-claude");
    expect(listed.stdout).toContain("interactive");
    const asJson = await runCli(["peers", "--json"]);
    expect(JSON.parse(asJson.stdout)[0]).toEqual(expect.objectContaining({ name: "fake-claude", status: "idle", kind: "interactive" }));
    fake.stop();
    const none = await runCli(["peers"]);
    expect(none.stdout).toContain("No Claude Code session is live in this workspace");
    expect(none.stdout).toContain("starts one in the background");
  });

  test("peers stop ends a session codex-collab started, and refuses one it did not", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-peers-stop");
    const fake = startFake(spawnedSessionName(WS), { reply: () => "ok" });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 600 });
    try {
      const env = { PATH: fixturePath(binDir) };
      // Nothing live yet, so this starts the session it will later stop.
      expect((await runCli(["send", "hello"], env)).code).toBe(0);
      const mine = startFake("the-users-own", { reply: () => "ok" });
      registerFake(mine);
      // A session the user is working in is theirs to close, whatever Codex
      // makes of it.
      const refused = await runCli(["peers", "stop", "the-users-own"], env);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("was not started by codex-collab, so it is not ours to stop");
      // Its process, not its registry entry: the entry is this test's to write,
      // so it would survive a signal and prove nothing.
      const minePid = Number(basename(mine.entryPath, ".json"));
      expect(() => process.kill(minePid, 0)).not.toThrow();
      // Ours: stopped the way it was started, and left resumable.
      const stopped = await runCli(["peers", "stop", spawnedSessionName(WS)], env);
      expect(stopped.stderr + stopped.stdout).toContain("Stopped");
      expect(stopped.code).toBe(0);
      expect(stopped.stdout).toContain(`Stopped ${spawnedSessionName(WS)}. Its conversation is kept:`);
      expect(readFileSync(join(binDir, "stop.log"), "utf-8")).toContain("stop cafe0001");
      expect(spawnedRecords()).toContainEqual(expect.objectContaining({ id: "cafe0001", stoppedAt: expect.any(String) }));
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("peers stop refuses inside the sandbox, and names the tasks a stopped session leaves unanswered", async () => {
    const refused = await runCli(["peers", "stop", "anyone"], { CODEX_SANDBOX: "seatbelt" });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("cannot run inside the Codex sandbox");

    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-peers-stop-waiting");
    const fake = startFake(spawnedSessionName(WS), { reply: null });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 600 });
    try {
      const env = { PATH: fixturePath(binDir) };
      const id = taskIdOf((await runCli(["send", "a long job", "--no-wait"], env)).stdout);
      const stopped = await runCli(["peers", "stop", spawnedSessionName(WS)], env);
      expect(stopped.code).toBe(0);
      expect(stopped.stdout).toContain(`1 task was still waiting on it (${id}) — it ends with no reply.`);
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("peers stop knows a session it started by its process when the session id has changed", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-peers-stop-by-pid");
    const fake = startFake(spawnedSessionName(WS), { reply: () => "ok" });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 600 });
    try {
      const env = { PATH: fixturePath(binDir) };
      expect((await runCli(["send", "hello"], env)).code).toBe(0);
      // A new session id, as /clear gives one: the pid and its start time
      // still say it is the process started here.
      for (const { file, entry } of registryEntries()) {
        if (entry.name === fake.name) writeFileSync(file, JSON.stringify({ ...entry, sessionId: "5e55e55e-0000-4000-8000-000000000000" }));
      }
      const stopped = await runCli(["peers", "stop", spawnedSessionName(WS)], env);
      expect(stopped.code).toBe(0);
      expect(stopped.stdout).toContain(`Stopped ${spawnedSessionName(WS)}.`);
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test.skipIf(process.platform !== "linux")("peers stop that did not take says so, and leaves the record as it was", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-peers-stop-fails");
    const fake = startFake(spawnedSessionName(WS), { reply: () => "ok" });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 600 });
    try {
      const env = { PATH: fixturePath(binDir) };
      expect((await runCli(["send", "hello"], env)).code).toBe(0);
      // Seen from another pid domain its process cannot be checked, so no
      // signal follows a `claude stop` that did nothing.
      for (const { file, entry } of registryEntries()) {
        if (entry.name === fake.name) writeFileSync(file, JSON.stringify({ ...entry, pidDomain: "linux:elsewhere:pid:[1]" }));
      }
      const r = await runCli(["peers", "stop", spawnedSessionName(WS)], env);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("is still running: `claude stop` did not take");
      // Codex ran it: the one cause a sandbox would explain is named.
      expect(r.stderr).toContain("If Codex ran this command in its sandbox");
      const [record] = spawnedRecords() as Array<{ id: string; stoppedAt?: string }>;
      expect(record.id).toBe("cafe0001");
      expect(record.stoppedAt).toBeUndefined();
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("peers does not refuse under the sandbox marker", async () => {
    const fake = startFake("fake-claude");
    registerFake(fake);
    const listed = await runCli(["peers"], { CODEX_SANDBOX: "seatbelt" });
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("fake-claude");
  });
});

describe("a turn that ended on an error", () => {
  const sid = "55555555-5555-4555-8555-555555555555";
  const projects = join(TEST_HOME, "projects-watch");
  const transcript = (lines: string[]) => writeFileSync(join(projects, "-ws", `${sid}.jsonl`), lines.join("\n") + "\n");
  const apiError = (at: string) => JSON.stringify({ type: "assistant", timestamp: at, isApiErrorMessage: true, apiErrorStatus: 500, error: "server_error" });
  const said = (at: string) => JSON.stringify({ type: "assistant", timestamp: at });
  const past = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 60_000).toISOString();
  const saved = { projects: process.env.CODEX_COLLAB_PROJECTS_DIR, sessions: process.env.CODEX_COLLAB_SESSIONS_DIR };

  beforeAll(() => {
    mkdirSync(join(projects, "-ws"), { recursive: true });
    process.env.CODEX_COLLAB_PROJECTS_DIR = projects;
    // The watcher runs in this process, so it reads the fake registry only
    // when this process is pointed at it too.
    process.env.CODEX_COLLAB_SESSIONS_DIR = REGISTRY;
  });
  afterAll(() => {
    for (const [k, v] of [["CODEX_COLLAB_PROJECTS_DIR", saved.projects], ["CODEX_COLLAB_SESSIONS_DIR", saved.sessions]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  /** A live registry entry for a sleeper, at whatever status. */
  const live = (status: string) => {
    const sleeper = spawnRegistryHolder();
    sleepers.push(sleeper);
    const pid = sleeper.pid!;
    writeFileSync(join(REGISTRY, `${pid}.json`), JSON.stringify({
      ...buildRegistryEntry({ pid, cwd: WS, name: "watched", socketPath: "/tmp/x.sock", version: "2.1.261", procStart: procStartOf(pid), sessionId: sid }),
      status,
    }));
    return { pid, socketPath: "/tmp/x.sock", sessionId: sid, procStart: procStartOf(pid), spawned: null, name: "watched" };
  };
  const looksFor = (target: Parameters<typeof watchForStalledTurn>[0], since: string, ms = 400) =>
    new Promise<boolean>((resolve) => {
      const w = watchForStalledTurn(target, since, { pollMs: 20, looks: 3 });
      void w.stalled.then(() => resolve(true));
      setTimeout(() => { w.stop(); resolve(false); }, ms);
    });

  test("the error must be the last thing said, and later than the delivery", async () => {
    transcript([said(past), apiError(future)]);
    expect(await looksFor(live("idle"), past)).toBe(true);
    // Delivered after that error: it belongs to something earlier.
    expect(await looksFor(live("idle"), new Date(Date.now() + 120_000).toISOString(), 200)).toBe(false);
    // It carried on after the error.
    transcript([apiError(future), said(future)]);
    expect(await looksFor(live("idle"), past, 200)).toBe(false);
  });

  test("only an idle session has settled: a prompt and an unreadable entry are not evidence", async () => {
    transcript([said(past), apiError(future)]);
    // `waiting` is a person about to act, not a turn that died.
    expect(await looksFor(live("waiting"), past, 200)).toBe(false);
    expect(await looksFor(live("busy"), past, 200)).toBe(false);
    expect(await looksFor(live("shell"), past, 200)).toBe(false);
    // No registry entry at all says nothing either.
    expect(await looksFor({ pid: 999_999, socketPath: "/tmp/x.sock", sessionId: sid, procStart: null, spawned: null, name: "gone" }, past, 200)).toBe(false);
  });
});

describe("send", () => {
  test("delivers to the only live session from the thread's address, prints its reply, and keeps the address while the session runs", async () => {
    const fake = startFake("fake-claude");
    registerFake(fake);
    const r = await runCli(["send", "hello there"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Sending to fake-claude — the only Claude Code session in this workspace; `send --new` starts a session of codex-collab's own instead.");
    expect(r.stdout).toMatch(/Sent to fake-claude as task [0-9a-f]{8}\. Waiting up to 10m/);
    const id = taskIdOf(r.stdout);
    // The outcome leads with a line a caller can match without reading prose.
    expect(r.stdout).toContain(`\ntask: ${id}  status: replied\nREPLY FROM fake-claude`);
    expect(r.stdout).toContain("  pong: hello there");
    // What the session received: the message, then who sent it — and no
    // word of how long the sender will wait.
    expect(fake.received).toHaveLength(1);
    // The thread's random tail and the workspace: a Codex thread id starts
    // with a clock that two threads a minute apart share.
    expect(fake.received[0].fromName).toBe(`codex(${THREAD.replace(/-/g, "").slice(-8)}-${workspaceSuffix(WS)})`);
    expect(fake.received[0].fromName).toBe(channelName(WS, THREAD));
    expect(fake.received[0].text).toContain(`Codex thread ${THREAD}. This peer is that thread's address`);
    expect(fake.received[0].text).not.toContain("waits up to");
    // The record keeps what was said, and where in the thread's mailbox.
    expect(taskRecord(id)).toEqual(expect.objectContaining({ status: "replied", threadId: THREAD, reply: expect.objectContaining({ text: "pong: hello there", fromName: "fake-claude", id: expect.stringMatching(/^\d{13}-[0-9a-f]{8}$/) }) }));
    // The receiver is gone, and registered nothing of its own; the thread's
    // address stays, one entry, while the session it talked to runs.
    const receiver = (taskRecord(id)!.receiver as { pid: number }).pid;
    await waitFor(() => !alive(receiver));
    expect(existsSync(join(REGISTRY, `${receiver}.json`))).toBe(false);
    expect(addressEntries()).toHaveLength(1);
    expect(await endpointExists(fake.received[0].replyPath)).toBe(true);
  });

  test("a reply that comes after send stopped waiting is kept: exit 3 says the task goes on, and task wait / result / status collect it", async () => {
    const fake = startFake("slow-claude", { reply: null });
    registerFake(fake);
    const r = await runCli(["send", "take your time", "--timeout", "1"]);
    // Not a success, and not a failure: the task is still being waited on.
    expect(r.code).toBe(3);
    const id = taskIdOf(r.stdout);
    expect(r.stdout).toContain(`task: ${id}  status: running`);
    expect(r.stdout).toContain("no reply from slow-claude within 1s");
    // Codex reads this output as context and has the commands from its skill:
    // a line of syntax under every send is cost with nothing in it. Piped —
    // which is how Codex runs it — the report is the status line and what
    // happened, and nothing else.
    expect(r.stdout).not.toContain("codex-collab task wait");
    expect(r.stdout).not.toContain("bypassPermissions");
    expect(r.stdout.trimEnd().split("\n").filter((l) => l.trim())).toHaveLength(4);
    // Asking before the reply is there: still running, same code.
    const early = await runCli(["task", "result", id]);
    expect(early.code).toBe(3);
    expect(early.stdout).toContain(`task: ${id}  status: running`);
    const status = await runCli(["task", "status", id]);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain(`task: ${id}  status: running`);
    expect(status.stdout).toMatch(/to +slow-claude/);
    expect(status.stdout).toMatch(/session +idle/);
    expect(status.stdout).toMatch(/message +take your time/);
    // The session answers long after `send` has gone: the receiver is still
    // at the address it was given.
    const waiting = runCli(["task", "wait", id.slice(0, 4), "--timeout", "20"]);
    await new Promise((res) => setTimeout(res, 300));
    speak(fake, fake.received[0].replyPath, "done, at last");
    const waited = await waiting;
    expect(waited.code).toBe(0);
    expect(waited.stdout).toContain(`task: ${id}  status: replied\nREPLY FROM slow-claude`);
    expect(waited.stdout).toContain("  done, at last");
    const result = await runCli(["task", "result", id]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("  done, at last");
    // The thread's address, which the reply came to, is the thread's: it
    // stays while the session runs.
    expect(await endpointExists(fake.received[0].replyPath)).toBe(true);
    const listed = await runCli(["tasks"]);
    expect(listed.stdout).toMatch(new RegExp(`${id} +replied +slow-claude .* take your time`));
    expect(JSON.parse((await runCli(["task", "status", id, "--json"])).stdout)).toEqual(expect.objectContaining({ id, status: "replied" }));
  });

  test("a busy session is delivered to with a note that the message joins its turn", async () => {
    const fake = startFake("busy-claude");
    registerFake(fake, { status: "busy" });
    const r = await runCli(["send", "ping"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("It is busy — your message joins its current turn.");
    expect(r.stdout).toContain("REPLY FROM busy-claude");
  });

  test("--no-wait returns once the message is delivered, with the task id its reply is collected under", async () => {
    const fake = startFake("fake-claude", { reply: null });
    registerFake(fake);
    const r = await runCli(["send", "long job", "--no-wait"]);
    expect(r.code).toBe(0);
    const id = taskIdOf(r.stdout);
    expect(r.stdout).toContain(`Sent to fake-claude as task ${id}. Not waiting; its reply is kept.`);
    expect(r.stdout).not.toContain("REPLY");
    expect(r.stdout).not.toContain("codex-collab task");
    // Delivered before `send` said so — not merely queued.
    await got(fake, 1);
    expect(fake.received).toHaveLength(1);
    expect(fake.received[0].text.startsWith("long job\n\n(From Codex thread")).toBe(true);
    speak(fake, fake.received[0].replyPath, "job done");
    const waited = await runCli(["task", "wait", id]);
    expect(waited.code).toBe(0);
    expect(waited.stdout).toContain("  job done");
  });

  test("a thread's messages share its address: a word the session sends before a task was delivered is no reply to it, and what it adds after a reply is kept", async () => {
    const fake = startFake("fake-claude");
    registerFake(fake);
    const one = await runCli(["send", "one"]);
    expect(one.stdout).toContain("  pong: one");
    const firstId = taskIdOf(one.stdout);
    fake.reply = null;
    // The session thinks of something to add to its first answer, and writes
    // to the thread: kept for it, and no task is waiting.
    speak(fake, fake.received[0].replyPath, "one more thing about one");
    await waitFor(() => inboxTexts().includes("one more thing about one"));
    const second = await runCli(["send", "two", "--no-wait"]);
    const id = taskIdOf(second.stdout);
    await got(fake, 2);
    const [first, later] = fake.received;
    expect(later.fromName).toBe(first.fromName);
    expect(later.replyPath).toBe(first.replyPath);
    // Said before the second message went, it is no answer to it.
    await new Promise((res) => setTimeout(res, 300));
    expect(taskRecord(id)).toEqual(expect.objectContaining({ status: "running" }));
    speak(fake, later.replyPath, "answer to two");
    const waited = await runCli(["task", "wait", id]);
    expect(waited.code).toBe(0);
    expect(waited.stdout).toContain("  answer to two");
    expect(waited.stdout).not.toContain("one more thing");
    // The first task's result has what the session said since its reply.
    const result = await runCli(["task", "result", firstId]);
    expect(result.stdout).toMatch(/REPLY FROM fake-claude[^\n]*:\n  pong: one\nLATER FROM fake-claude \([^)]+ ago\):\n  one more thing about one\nLATER FROM fake-claude \([^)]+ ago\):\n  answer to two/);
  });

  test("names: a leading positional that is a live session, or --to, or a unique prefix", async () => {
    const a = startFake("alpha-claude");
    const b = startFake("beta-claude");
    registerFake(a);
    registerFake(b);
    const byPositional = await runCli(["send", "beta-claude", "to", "beta"]);
    expect(byPositional.code).toBe(0);
    expect(byPositional.stdout).toContain("REPLY FROM beta-claude");
    expect(b.received[0].text.startsWith("to beta\n")).toBe(true);
    const byPrefix = await runCli(["send", "--to", "alph", "to alpha"]);
    expect(byPrefix.code).toBe(0);
    expect(a.received[0].text.startsWith("to alpha\n")).toBe(true);
    const ambiguous = await runCli(["send", "--to", "claude", "x"]);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stderr).toContain("No live Claude Code session named \"claude\"");
    const nobody = await runCli(["send", "--to", "gamma", "x"]);
    expect(nobody.code).toBe(1);
    expect(nobody.stderr).toContain("Live here: alpha-claude, beta-claude");
  });

  test("several live sessions and no name is refused with the list", async () => {
    registerFake(startFake("alpha-claude"));
    registerFake(startFake("beta-claude"));
    const r = await runCli(["send", "x"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Several Claude Code sessions are live in this workspace — name one:");
    expect(r.stderr).toContain('codex-collab send "alpha-claude" "…"');
    expect(r.stderr).toContain('codex-collab send "beta-claude" "…"');
  });

  test("a session in another workspace is not a candidate", async () => {
    const elsewhere = join(TEST_HOME, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    registerFake(startFake("far-claude"), { cwd: elsewhere });
    const r = await runCli(["send", "x", "--no-spawn"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("No Claude Code session is live in this workspace (--no-spawn)");
  });

  test("inside the Codex sandbox it refuses up front and says how to rerun", async () => {
    registerFake(startFake("fake-claude"));
    const r = await runCli(["send", "x"], { CODEX_SANDBOX: "seatbelt", CODEX_SANDBOX_NETWORK_DISABLED: "1" });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("cannot run inside the Codex sandbox");
    expect(r.stderr).toContain("escalated permissions");
  });

  test("spawning off is reported, and an empty message is an error", async () => {
    writeConfig({ spawn: "off" });
    try {
      const off = await runCli(["send", "x"]);
      expect(off.code).toBe(1);
      expect(off.stderr).toContain("starting one is off");
    } finally {
      removeConfig();
    }
    const empty = await runCli(["send"]);
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain("No message provided");
  });

  test("a message from a different sender is noted, not taken as the reply", async () => {
    const other = startFake("other-claude", { reply: null });
    registerFake(other);
    const target = startFake("target-claude", { reply: null });
    registerFake(target);
    const live = runCliLive(["send", "--to", "target", "question"]);
    await waitFor(() => target.received.length === 1);
    const replyPath = target.received[0].replyPath;
    // "other" speaks first; the task goes on waiting for the session it asked.
    speak(other, replyPath, "not for you");
    await new Promise((res) => setTimeout(res, 300));
    expect(taskRecord(taskIdOf(live.stdout()))).toEqual(expect.objectContaining({ status: "running" }));
    speak(target, replyPath, "real: question");
    const r = await live.done;
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("REPLY FROM target-claude");
    expect(r.stdout).toContain("  real: question");
    expect(r.stdout).not.toContain("not for you");
  });

  // The stand-in for Windows registers its session at once, which leaves no
  // time to kill `send` in between; the parts are tested in claude-sessions.test.ts.
  test.skipIf(onWindows)("a send killed while it starts a session leaves neither its lock nor that session behind", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-spawn-killed");
    const fake = startFake(spawnedSessionName(WS), { reply: () => "ok" });
    writeFakeClaude(binDir, fake.socketPath);
    const claude = join(binDir, "claude");
    writeFileSync(claude, readFileSync(claude, "utf-8").replace("  --bg)\n", "  --bg)\n    trap '' PIPE\n").replace("    sleep 300", "    sleep 1\n    sleep 300"));
    writeConfig({ linger: 60 });
    try {
      const first = runCliLive(["send", "first", "--model", "haiku"], { PATH: fixturePath(binDir) });
      await waitFor(() => existsSync(join(binDir, "bg.log")), 15_000);
      first.child.kill("SIGKILL");
      await first.done;
      await waitFor(() => registryEntries().some(({ entry }) => entry.name === fake.name), 15_000);
      expect(spawnedRecords()).toEqual([expect.objectContaining({ name: fake.name, starting: expect.any(String) })]);
      // As old as it has to be for the next `send` to take it over.
      const root = join(TEST_HOME, ".codex-collab", "workspaces");
      const locks = readdirSync(root).map((d) => join(root, d, "spawn.lock")).filter((f) => existsSync(f));
      expect(locks).toHaveLength(1);
      const old = new Date(Date.now() - 25_000);
      utimesSync(locks[0], old, old);

      const second = await runCli(["send", "second"], { PATH: fixturePath(binDir) });
      expect(second.code).toBe(0);
      expect(second.stdout).toContain(`REPLY FROM ${fake.name}`);
      expect(readFileSync(join(binDir, "bg.log"), "utf-8")).toBe("bg\n"); // no second session
      expect(spawnedRecords()).toEqual([expect.objectContaining({ id: "cafe0001", model: "haiku", lingerSec: 60 })]);
      await waitFor(() => reapersOf("cafe0001").length === 1, 10_000);
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("a reaper that dies leaves its log, which says how it ended", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-spawn-reaper-dies");
    const fake = startFake(spawnedSessionName(WS), { reply: () => "ok" });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 60 });
    try {
      expect((await runCli(["send", "hello"], { PATH: fixturePath(binDir) })).code).toBe(0);
      await waitFor(() => reapersOf("cafe0001").length === 1, 10_000);
      const [reaper] = reapersOf("cafe0001");
      signalCli(reaper);
      await waitFor(() => reapersOf("cafe0001").length === 0, 10_000);
      const logs = reaperLogs();
      expect(logs.map((f) => basename(f))).toEqual([`cafe0001-${reaper}.log`]);
      const said = readFileSync(logs[0], "utf-8");
      expect(said).toContain(`watching ${fake.name} (pid `);
      expect(said).toContain("exited (code 143) before it saw its session through");
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
      for (const f of reaperLogs()) rmSync(f, { force: true });
    }
  });

  test("with no session live, one is started, messaged, and stopped again once idle", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-spawn");
    const fake = startFake(spawnedSessionName(WS), { reply: (t) => `spawned says: ${t.split("\n")[0]}` });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 2 });
    try {
      const r = await runCli(["send", "are you there?"], { PATH: fixturePath(binDir) });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("No Claude Code session is live in this workspace — starting one in the background…");
      expect(r.stdout).toContain(`Started ${fake.name} (a background Claude Code session on the user's Claude Code default model, high effort; it stops after 2s idle).`);
      expect(r.stdout).toContain(`REPLY FROM ${fake.name}`);
      expect(r.stdout).toContain("  spawned says: are you there?");
      expect(readFileSync(join(binDir, "bg.log"), "utf-8")).toBe("bg\n");
      // Nothing chosen: the model is left on the user's own Claude Code
      // default, and the effort is ours — not whatever the user set for
      // their own sessions.
      const args = readFileSync(join(binDir, "args.log"), "utf-8").trimEnd().split("\n");
      expect(args).not.toContain("--model");
      expect(args[args.indexOf("--effort") + 1]).toBe("high");
      expect(spawnedRecords()).toContainEqual(expect.objectContaining({ effort: "high" }));
      // The detached reaper stops it once it has idled for the linger —
      // through `claude stop`, then a signal when that did not take — and
      // keeps its record, as stopped: the conversation is still Claude Code's.
      await waitFor(() => existsSync(join(binDir, "stop.log")), 15_000);
      expect(readFileSync(join(binDir, "stop.log"), "utf-8")).toBe("stop cafe0001\n");
      await waitFor(() => (spawnedRecords() as Array<{ stoppedAt?: string }>).some((r) => r.stoppedAt), 15_000);
      // A reaper that saw its session through leaves no log behind.
      await waitFor(() => reaperLogs().length === 0, 10_000);
      const sleeperPid = Number(readFileSync(join(binDir, "sleepers"), "utf-8").trim());
      await waitFor(() => { try { process.kill(sleeperPid, 0); return false; } catch { return true; } }, 15_000);
      // Nobody is live now, and `peers` says what the next `send` will do.
      clearRegistry();
      const listed = await runCli(["peers"]);
      expect(listed.stdout).toContain(`resumes ${fake.name}, stopped`);
      expect(listed.stdout).toContain("with its conversation so far (`--new` starts a new session instead)");
      // The next send picks the conversation up again instead of starting over.
      const again = await runCli(["send", "still there?"], { PATH: fixturePath(binDir) });
      expect(again.code).toBe(0);
      expect(again.stdout).toMatch(new RegExp(`No Claude Code session is live in this workspace — resuming ${fake.name.replace(/[()]/g, "\\$&")}, stopped \\S+ ago, with its conversation so far…`));
      expect(again.stdout).toContain(`Resumed ${fake.name} (its conversation so far is intact; on the user's Claude Code default model, high effort;`);
      expect(again.stdout).toContain("  spawned says: still there?");
      const resumeArgs = readFileSync(join(binDir, "args.log"), "utf-8").trimEnd().split("\n");
      expect(resumeArgs[resumeArgs.indexOf("--resume") + 1]).toBe("s");
      expect(readFileSync(join(binDir, "bg.log"), "utf-8")).toBe("bg\nbg\n");
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("the model and effort Codex chooses reach the session it starts, ahead of the configured default, and restart an idle one that runs on another", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-spawn-choice");
    const fake = startFake(spawnedSessionName(WS), { reply: () => "ok" });
    writeFakeClaude(binDir, fake.socketPath);
    // The user's default for started sessions; the flags outrank it.
    writeConfig({ linger: 60, "spawn-model": "haiku", "spawn-effort": "low" });
    try {
      const r = await runCli(["send", "design question", "--model", "opus", "--effort", "high"], { PATH: fixturePath(binDir) });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`Started ${fake.name} (a background Claude Code session on opus, high effort; it stops after`);
      const args = readFileSync(join(binDir, "args.log"), "utf-8").trimEnd().split("\n");
      expect(args[args.indexOf("--model") + 1]).toBe("opus");
      expect(args[args.indexOf("--effort") + 1]).toBe("high");
      expect(spawnedRecords()).toContainEqual(expect.objectContaining({ model: "opus", effort: "high" }));
      // The session is live now: `peers` shows what it was asked for.
      const env = { PATH: fixturePath(binDir) };
      const lastArgs = () => readFileSync(join(binDir, "args.log"), "utf-8").trimEnd().split("\n");
      const bgs = () => readFileSync(join(binDir, "bg.log"), "utf-8");
      const entryOf = () => registryEntries().find(({ entry: e }) => {
        try { process.kill(Number(e.pid), 0); return e.name === fake.name; } catch { return false; }
      })!.file;
      const listed = await runCli(["peers"]);
      expect(listed.stdout).toContain("started by codex-collab · asked for opus, high effort");
      // The same choice again changes nothing, and says nothing.
      const same = await runCli(["send", "and this", "-m", "opus", "-r", "high"], env);
      expect(same.code).toBe(0);
      expect(same.stdout).not.toContain("Restart");
      expect(bgs()).toBe("bg\n");
      // In a turn, it is not stopped under its work: refused, nothing sent.
      const idle = readFileSync(entryOf(), "utf-8");
      writeFileSync(entryOf(), JSON.stringify({ ...JSON.parse(idle), status: "busy" }));
      const busy = await runCli(["send", "quick lookup", "-m", "haiku"], env);
      expect(busy.code).toBe(1);
      expect(busy.stderr).toContain(`${fake.name} runs on opus, high effort, and cannot be restarted on haiku, high effort now: it is in a turn.`);
      expect(bgs()).toBe("bg\n");
      writeFileSync(entryOf(), idle);
      const before = fake.received.length;
      // Idle, it is stopped and resumed on the new choice, with its
      // conversation, and then given the message.
      const again = await runCli(["send", "quick lookup", "-m", "haiku", "-r", "low"], env);
      expect(again.code).toBe(0);
      expect(again.stdout).toContain(`Restarting ${fake.name} on haiku, low effort, with its conversation so far (it ran on opus, high effort)…`);
      expect(again.stdout).toContain(`Restarted ${fake.name} on haiku, low effort (its conversation so far is intact; it ran on opus, high effort;`);
      expect(readFileSync(join(binDir, "stop.log"), "utf-8")).toContain("stop cafe0001");
      expect(bgs()).toBe("bg\nbg\n");
      expect(lastArgs()[lastArgs().indexOf("--resume") + 1]).toBe("s");
      expect(lastArgs()[lastArgs().indexOf("--model") + 1]).toBe("haiku");
      expect(lastArgs()[lastArgs().indexOf("--effort") + 1]).toBe("low");
      expect(fake.received.length).toBe(before + 1);
      // The restarted session is a new job with a new session id, as Claude
      // Code gives it; the record keeps the id its conversation had before.
      expect(spawnedRecords()).toEqual([expect.objectContaining({ id: "cafe0002", sessionId: "s-2", previous: ["s"], model: "haiku", effort: "low" })]);
      // Only one of the two given: the other stays as it was.
      const effortOnly = await runCli(["send", "think harder", "-r", "max"], env);
      expect(effortOnly.code).toBe(0);
      expect(effortOnly.stdout).toContain(`Restarted ${fake.name} on haiku, max effort`);
      expect(lastArgs()[lastArgs().indexOf("--resume") + 1]).toBe("s-2");
      expect(lastArgs()[lastArgs().indexOf("--model") + 1]).toBe("haiku");
      expect(lastArgs()[lastArgs().indexOf("--effort") + 1]).toBe("max");
      expect(bgs()).toBe("bg\nbg\nbg\n");
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("with no flags, a started session runs on the configured spawn-model and spawn-effort", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-spawn-config");
    const fake = startFake(spawnedSessionName(WS), { reply: () => "ok" });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 60, "spawn-model": "haiku", "spawn-effort": "low" });
    try {
      const r = await runCli(["send", "quick lookup"], { PATH: fixturePath(binDir) });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("a background Claude Code session on haiku, low effort;");
      const args = readFileSync(join(binDir, "args.log"), "utf-8").trimEnd().split("\n");
      expect(args[args.indexOf("--model") + 1]).toBe("haiku");
      expect(args[args.indexOf("--effort") + 1]).toBe("low");
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("spawn-effort auto leaves the effort to Claude Code, and a setting that is no level gives way to ours", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-spawn-effort");
    const fake = startFake(spawnedSessionName(WS), { reply: () => "ok" });
    writeFakeClaude(binDir, fake.socketPath);
    const env = { PATH: fixturePath(binDir) };
    const argsOf = () => readFileSync(join(binDir, "args.log"), "utf-8").trimEnd().split("\n");
    writeConfig({ linger: 60, "spawn-model": "opus", "spawn-effort": "auto" });
    try {
      const auto = await runCli(["send", "one"], env);
      expect(auto.code).toBe(0);
      expect(auto.stdout).toContain(`Started ${fake.name} (a background Claude Code session on opus, the user's Claude Code default effort;`);
      expect(argsOf()[argsOf().indexOf("--model") + 1]).toBe("opus");
      expect(argsOf()).not.toContain("--effort");
      // A value hand-edited into the config that Claude has no level for.
      await stopSpawnedAt(binDir, new Date());
      writeConfig({ linger: 60, "spawn-effort": "ultra" });
      const bad = await runCli(["send", "two"], env);
      expect(bad.code).toBe(0);
      expect(bad.stderr).toContain("ignoring invalid spawn-effort in config: ultra");
      expect(bad.stdout).toContain(`Resumed ${fake.name} (its conversation so far is intact; on the user's Claude Code default model, high effort;`);
      expect(argsOf()[argsOf().indexOf("--effort") + 1]).toBe("high");
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("a folder Claude Code has not trusted refuses the session with the reason, and a stopped session there stays resumable", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-spawn-untrusted");
    const fake = startFake(spawnedSessionName(WS), { reply: () => "ok" });
    writeFakeClaude(binDir, fake.socketPath);
    const env = { PATH: fixturePath(binDir) };
    writeConfig({ linger: 60 });
    try {
      // A session started while the folder was trusted, then stopped.
      expect((await runCli(["send", "one"], env)).stdout).toContain(`Started ${fake.name}`);
      await stopSpawnedAt(binDir, new Date());
      // Now Claude Code refuses the folder. A new session would be refused
      // as well, so none is tried, and the stopped record is kept.
      writeFakeClaude(binDir, fake.socketPath, "s", { untrusted: true });
      const resume = await runCli(["send", "two"], env);
      expect(resume.code).toBe(1);
      expect(resume.stdout).toContain(`resuming ${fake.name}`);
      expect(resume.stdout).not.toContain("starting a new session instead");
      // The folder as it is on disk (on macOS, /var is /private/var).
      const folder = resolveWorkspaceDir(WS);
      expect(resume.stderr).toContain(`Error: Claude Code will not start a session in ${folder}, because the folder is not trusted.`);
      const claudeCwd = onWindows ? join(folder) : folder;
      expect(resume.stderr).toContain(`Claude Code says: Workspace not trusted. Run \`claude\` in ${claudeCwd} once and accept the trust prompt, then retry.`);
      expect(spawnedRecords()).toContainEqual(expect.objectContaining({ id: "cafe0001", stoppedAt: expect.any(String) }));
      // A new session is refused the same way, and says the same.
      const fresh = await runCli(["send", "three", "--fresh"], env);
      expect(fresh.code).toBe(1);
      expect(fresh.stderr).toContain("because the folder is not trusted");
      expect(fresh.stderr).not.toContain("sandbox");
      expect(readFileSync(join(binDir, "bg.log"), "utf-8")).toBe("bg\nbg\nbg\n");
      expect(fake.received).toHaveLength(1);
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("with spawn-trust codex, send marks a folder Codex trusts as trusted in Claude Code, and starts the session there", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-spawn-trust");
    const fake = startFake(spawnedSessionName(WS), { reply: () => "ok" });
    writeFakeClaude(binDir, fake.socketPath, "s", { trustGate: true });
    const env = { PATH: fixturePath(binDir) };
    const folder = resolveWorkspaceDir(WS);
    const codexConfig = join(TEST_HOME, ".codex", "config.toml");
    const claudeConfig = join(TEST_HOME, ".claude.json");
    mkdirSync(join(TEST_HOME, ".codex"), { recursive: true });
    writeFileSync(codexConfig, `[projects.${JSON.stringify(folder)}]\ntrust_level = "trusted"\n`);
    writeFileSync(claudeConfig, JSON.stringify({ projects: {} }, null, 2));
    try {
      // Off, as it is unless the user turns it on: refused, and Codex's
      // trust named.
      writeConfig({ linger: 60 });
      const off = await runCli(["send", "one"], env);
      expect(off.code).toBe(1);
      expect(off.stderr).toContain("because the folder is not trusted");
      expect(off.stderr).toContain("`codex-collab config spawn-trust codex` in their own terminal");
      expect(JSON.parse(readFileSync(claudeConfig, "utf-8"))).toEqual({ projects: {} });

      writeConfig({ linger: 60, "spawn-trust": "codex" });
      const on = await runCli(["send", "two"], env);
      expect(on.code).toBe(0);
      expect(on.stderr).toContain(`Claude Code had not trusted ${folder}; Codex does, so codex-collab marked it trusted in ${claudeConfig} (spawn-trust codex).`);
      expect(on.stdout).toContain(`Started ${fake.name}`);
      expect(JSON.parse(readFileSync(claudeConfig, "utf-8")).projects[folder]).toEqual({ hasTrustDialogAccepted: true });
      // Refused twice (off, then on), then started.
      expect(readFileSync(join(binDir, "bg.log"), "utf-8")).toBe("bg\nbg\nbg\n");
      expect(fake.received).toHaveLength(1);
      expect(fake.received[0].text.startsWith("two\n")).toBe(true);
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
      rmSync(codexConfig, { force: true });
      rmSync(claudeConfig, { force: true });
    }
  });

  test("config spawn-trust codex is refused when Codex runs it, and taken from the user's terminal", () => {
    removeConfig();
    const run = (args: string[], env: Record<string, string>) => runCliSync(args, { cwd: WS, env, encoding: "utf-8" });
    const underCodex = cliEnv({});
    const terminal = cliEnv({});
    delete terminal.CODEX_THREAD_ID;
    try {
      const refused = run(["config", "spawn-trust", "codex"], underCodex);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("spawn-trust codex is the user's to turn on, from their own terminal");
      expect(existsSync(join(TEST_HOME, ".codex-collab", "config.json"))).toBe(false);

      const set = run(["config", "spawn-trust", "codex"], terminal);
      expect(set.status).toBe(0);
      expect(set.stdout).toContain("Set spawn-trust: codex");
      expect(set.stdout).toContain(`marks it trusted in ${join(TEST_HOME, ".claude.json")}`);
      // Turning it off is anyone's to do.
      expect(run(["config", "spawn-trust", "off"], underCodex).status).toBe(0);
      expect(run(["config", "spawn-trust", "on"], terminal).stderr).toContain("Valid: off, codex");
    } finally {
      removeConfig();
    }
  });

  test("--new starts a session of codex-collab's own beside the user's, never messages theirs, and is refused while its own is live", async () => {
    await settleSpawnState();
    // The user's own session, at work in this workspace.
    const users = startFake("the-users-session", { reply: () => "from the user's session" });
    registerFake(users);
    const binDir = join(TEST_HOME, "bin-spawn-new");
    const own = startFake(spawnedSessionName(WS), { reply: () => "from codex-collab's own" });
    writeFakeClaude(binDir, own.socketPath);
    const env = { PATH: fixturePath(binDir) };
    const argsOf = () => readFileSync(join(binDir, "args.log"), "utf-8").trimEnd().split("\n");
    writeConfig({ linger: 60 });
    try {
      // What peers offers while only the user's session is live.
      expect((await runCli(["peers"])).stdout).toContain(`A new session of codex-collab's own, beside these: codex-collab send --new "…"`);
      // --new goes with no other session's name.
      const named = await runCli(["send", "--new", users.name, "review this"], env);
      expect(named.code).toBe(1);
      expect(named.stderr).toContain(`--new starts a new session of codex-collab's own, so it takes no other session's name ("${users.name}")`);
      const r = await runCli(["send", "--new", "review this"], env);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("Starting a new session of codex-collab's own for this workspace, in the background…");
      expect(r.stdout).toContain(`Started ${own.name}`);
      expect(r.stdout).toContain("from codex-collab's own");
      expect(own.received).toHaveLength(1);
      // Its own is live now: --new cannot start a second under that name,
      // and says how to message it or start afresh.
      const again = await runCli(["send", "--new", "another"], env);
      expect(again.code).toBe(1);
      expect(again.stderr).toContain(`${own.name}, a session codex-collab started here, is live, and there is one session to a name.`);
      expect(again.stderr).toContain(`codex-collab send ${JSON.stringify(own.name)} "…"`);
      expect(again.stderr).toContain(`codex-collab peers stop ${JSON.stringify(own.name)}, then send --new again`);
      expect(again.stderr).toContain(`codex-collab send --new --name <label> "…"`);
      // Two live and no name: refused, with both names and --new.
      const unnamed = await runCli(["send", "which one?"], env);
      expect(unnamed.code).toBe(1);
      expect(unnamed.stderr).toContain(`codex-collab send ${JSON.stringify(users.name)} "…"`);
      // The default session is one of them, so a new one takes a label.
      expect(unnamed.stderr).toContain(`codex-collab send --new --name <label> "…"`);
      // Its own stops, the user's stays: peers says how to resume it, and
      // --new starts a new conversation instead of resuming that one.
      killFakeSleepers(binDir);
      for (const { file, entry } of registryEntries()) {
        if (entry.name === own.name) rmSync(file, { force: true });
      }
      await new Promise((resolve) => setTimeout(resolve, 900)); // its reaper sees it gone
      markSpawnedRecordsStopped(new Date());
      const listed = await runCli(["peers"]);
      expect(listed.stdout).toContain("Stopped, each resumed with its conversation by a send that names it:");
      expect(listed.stdout).toMatch(new RegExp(`${own.name.replace(/[()]/g, "\\$&")}  stopped .* ago  ·  codex-collab send ${JSON.stringify(own.name).replace(/[()]/g, "\\$&")} "…"`));
      const fresh = await runCli(["send", "--new", "start over"], env);
      expect(fresh.code).toBe(0);
      expect(fresh.stdout).toContain("Starting a new session of codex-collab's own for this workspace");
      expect(argsOf()).not.toContain("--resume");
      expect(readFileSync(join(binDir, "bg.log"), "utf-8")).toBe("bg\nbg\n");
      expect(users.received).toHaveLength(0);
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("--new --name starts a labelled session beside the default one; each is messaged by its label or name, and resumed by it once stopped", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-named-sessions");
    const main = startFake(spawnedSessionName(WS), { reply: (t) => `main says: ${t.split("\n")[0]}` });
    const docs = startFake(spawnedSessionName(WS, "docs"), { reply: (t) => `docs says: ${t.split("\n")[0]}` });
    writeFakeClaudeNamed(binDir, [
      { name: main.name, socketPath: main.socketPath, sessionId: "00000000-0000-4000-8000-0000000000a" },
      { name: docs.name, socketPath: docs.socketPath, sessionId: "00000000-0000-4000-8000-0000000000d" },
    ]);
    const env = { PATH: fixturePath(binDir) };
    const starts = () => readFileSync(join(binDir, "args.log"), "utf-8").trimEnd().split("\n");
    writeConfig({ linger: 600 });
    try {
      expect(docs.name).toMatch(/^claude\(ws-docs-[0-9a-f]{6}\)$/);
      // A label has rules, and goes only with --new.
      const loose = await runCli(["send", "--name", "docs", "hello"], env);
      expect(loose.code).toBe(1);
      expect(loose.stderr).toContain("--name gives a new session its label, so it goes with --new:");
      for (const bad of ["two words", "fix_it", "deadbeef"]) {
        const refused = await runCli(["send", "--new", "--name", bad, "hello"], env);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain(`"${bad}" cannot be a session's label. A label is lowercase letters, digits and dashes`);
      }
      expect(existsSync(join(binDir, "bg.log"))).toBe(false);

      // The default session, then one with a label beside it.
      const first = await runCli(["send", "one"], env);
      expect(first.stdout).toContain(`Started ${main.name}`);
      const mainTask = taskIdOf(first.stdout);
      const started = await runCli(["send", "--new", "--name", "Docs", "write the docs"], env);
      expect(started.code).toBe(0);
      expect(started.stdout).toContain(`Starting a new session of codex-collab's own for this workspace, ${docs.name}, in the background…`);
      expect(started.stdout).toContain(`Started ${docs.name}`);
      expect(started.stdout).toContain("docs says: write the docs");
      expect(starts()[1]).toContain(`--bg -n ${docs.name} `);
      expect((spawnedRecords() as Array<{ name: string; label?: string }>).map((r) => [r.name, r.label])).toEqual([[main.name, undefined], [docs.name, "docs"]]);

      // By its label, in any case, or by its name; never by guessing.
      expect((await runCli(["send", "docs", "and the changelog"], env)).stdout).toContain("docs says: and the changelog");
      expect((await runCli(["send", "DOCS", "and the readme"], env)).stdout).toContain("docs says: and the readme");
      expect((await runCli(["send", main.name, "two"], env)).stdout).toContain("main says: two");
      // A task's id, in full, stands for the session that task went to.
      const docsTask = taskIdOf(started.stdout);
      const viaTask = await runCli(["send", docsTask, "one more thing"], env);
      expect(viaTask.stdout).toContain(`Task ${docsTask} went to ${docs.name}: this message goes there too.`);
      expect(viaTask.stdout).toContain("docs says: one more thing");
      const noTask = await runCli(["send", "0000ffff", "hello"], env);
      expect(noTask.code).toBe(1);
      expect(noTask.stderr).toContain(`No live Claude Code session named "0000ffff" in this workspace, and no task of that id.`);
      const unnamed = await runCli(["send", "which one?"], env);
      expect(unnamed.code).toBe(1);
      expect(unnamed.stderr).toContain(`codex-collab send "docs" "…"`);
      expect(unnamed.stderr).toContain(`codex-collab send ${JSON.stringify(main.name)} "…"`);
      // One session to a name: a live one is not started over.
      const twice = await runCli(["send", "--new", "--name", "docs", "again"], env);
      expect(twice.code).toBe(1);
      expect(twice.stderr).toContain(`${docs.name}, a session codex-collab started here, is live, and there is one session to a name.`);
      expect(twice.stderr).toContain(`codex-collab peers stop "docs", then send --new --name docs again`);
      const listed = JSON.parse((await runCli(["peers", "--json"])).stdout) as Array<{ name: string; spawned: { label: string | null } | null }>;
      expect(listed.map((x) => [x.name, x.spawned?.label ?? null]).sort()).toEqual([[docs.name, "docs"], [main.name, null]].sort());
      expect(starts()).toHaveLength(2);

      // Both stop. Each keeps its record, and `peers` says how each comes back.
      await stopSpawnedAt(binDir, new Date(Date.now() - 60_000));
      const stopped = await runCli(["peers"]);
      expect(stopped.stdout).toContain("Stopped, each resumed with its conversation by a send that names it:");
      expect(stopped.stdout).toContain(`codex-collab send "docs" "…"`);
      expect(stopped.stdout).toContain(`codex-collab send ${JSON.stringify(main.name)} "…"`);
      // A name nobody has: refused, with who can be resumed and how one is started.
      const nobody = await runCli(["send", "tests", "run them"], env);
      expect(nobody.code).toBe(1);
      expect(nobody.stderr).toContain(`No live Claude Code session named "tests" in this workspace.`);
      expect(nobody.stderr).toContain(`Stopped, and resumed by name: `);
      expect(nobody.stderr).toContain(`To start one with that label: codex-collab send --new --name tests "…"`);
      // The labelled one is resumed by its label, with its own conversation;
      // the default one stays stopped. A session of the user's own whose
      // name merely begins with the label is not taken for it.
      const users = startFake("docs-of-the-user", { reply: () => "not for me" });
      registerFake(users);
      const resumed = await runCli(["send", "docs", "pick it up"], env);
      expect(users.received).toHaveLength(0);
      users.stop();
      for (const { file, entry } of registryEntries()) {
        if (entry.name === users.name) rmSync(file, { force: true });
      }
      expect(resumed.code).toBe(0);
      expect(resumed.stdout).toContain(`${docs.name} is not live — resuming ${docs.name}`);
      expect(resumed.stdout).toContain("docs says: pick it up");
      expect(starts()).toHaveLength(3);
      expect(starts()[2]).toContain(`--bg -n ${docs.name} --resume 00000000-0000-4000-8000-0000000000d2 `);
      // A plain send now finds one live session, and uses it.
      expect((await runCli(["send", "anyone?"], env)).stdout).toContain("docs says: anyone?");
      // The default one is still there to resume: by its name, or as here by
      // a task that went to it.
      const back = await runCli(["send", mainTask, "three"], env);
      expect(back.stdout).toContain(`Task ${mainTask} went to ${main.name}: this message goes there too.`);
      expect(back.stdout).toContain(`resuming ${main.name}`);
      expect(back.stdout).toContain("main says: three");
      expect(starts()[3]).toContain(`--bg -n ${main.name} --resume 00000000-0000-4000-8000-0000000000a1 `);
      // Resumed, it has a session id of its own, and the tasks that went to
      // it before still reach it: the conversation is the same.
      const stillThere = await runCli(["send", mainTask, "four"], env);
      expect(stillThere.stdout).toContain("main says: four");
      expect(stillThere.stdout).toContain(`Task ${mainTask} went to ${main.name}: this message goes there too.`);
      expect(starts()).toHaveLength(4);
      expect((await runCli(["send", docsTask, "five"], env)).stdout).toContain("docs says: five");
      expect(starts()).toHaveLength(4);

      // Stopped again, a label that is stopped already is said to be, and a
      // live session that begins the same way is left alone.
      await stopSpawnedAt(binDir, new Date(Date.now() - 60_000));
      const already = await runCli(["peers", "stop", "docs"]);
      expect(already.code).toBe(0);
      expect(already.stdout).toContain(`${docs.name} is stopped already. Its conversation is kept: \`codex-collab send "docs" "…"\``);
      // A follow-up whose conversation cannot be resumed goes nowhere, and
      // keeps its record: put right, the same follow-up resumes it.
      writeFileSync(join(binDir, "refuse"), "");
      const failed = await runCli(["send", mainTask, "six"], env);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain(`The conversation task ${mainTask} went to could not be resumed (`);
      expect(failed.stderr).toContain("Nothing was sent, and its record is kept");
      rmSync(join(binDir, "refuse"));
      const retried = await runCli(["send", mainTask, "six"], env);
      expect(retried.stdout).toContain(`resuming ${main.name}`);
      expect(retried.stdout).toContain("main says: six");
      expect(starts()).toHaveLength(5);
      // A new conversation under the label is not the one the old task went
      // to: a follow-up to that task is refused, and starts nothing.
      expect((await runCli(["send", "--new", "--name", "docs", "start over"], env)).stdout).toContain(`Started ${docs.name}`);
      expect(starts()).toHaveLength(6);
      const orphan = await runCli(["send", docsTask, "and then?"], env);
      expect(orphan.code).toBe(1);
      expect(orphan.stderr).toContain(`Task ${docsTask} went to ${docs.name}, which is not live, and its conversation is no longer on record to resume.`);
      expect(starts()).toHaveLength(6);
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("a label that would give the default session's name, in a workspace whose own name is cut to fit, is refused", async () => {
    // Twenty-five characters: the default name takes it whole, and with the
    // label "docs" it is cut to twenty, just before its own "-docs".
    const ws = join(TEST_HOME, "abcdefghijklmnopqrst-docs");
    mkdirSync(ws, { recursive: true });
    expect(spawnedSessionName(ws, "docs")).toBe(spawnedSessionName(ws));
    const refused = await runCliIn(["send", "--new", "--name", "docs", "hello"], ws, cliEnv({}));
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(`With the label "docs" the session's name would be ${spawnedSessionName(ws)}, the name of this workspace's default session`);
    expect(refused.stderr).toContain("Choose another label.");
  });

  test("two labels that come to one name, in a workspace whose own name is cut to fit each, do not share it: the second is refused", async () => {
    // "docs" leaves the workspace twenty characters and "abc-docs" sixteen,
    // and both names read claude(abcdefghijklmnop-abc-docs-<hash>).
    const ws = join(TEST_HOME, "abcdefghijklmnop-abc-project");
    mkdirSync(ws, { recursive: true });
    const name = spawnedSessionName(ws, "docs");
    expect(spawnedSessionName(ws, "abc-docs")).toBe(name);
    const binDir = join(TEST_HOME, "bin-label-clash");
    const fake = startFake(name, { reply: () => "ok" });
    writeFakeClaudeNamed(binDir, [{ name, socketPath: fake.socketPath, sessionId: "00000000-0000-4000-8000-0000000000c" }]);
    const env = cliEnv({ PATH: fixturePath(binDir) });
    try {
      expect((await runCliIn(["send", "--new", "--name", "docs", "hello"], ws, env)).stdout).toContain(`Started ${name}`);
      const second = await runCliIn(["send", "--new", "--name", "abc-docs", "hello"], ws, env);
      expect(second.code).toBe(1);
      expect(second.stderr).toContain(`With the label "abc-docs" the session's name would be ${name}, which is the name of the session labelled "docs" here`);
      // Stopped, the first keeps its record: the second label still cannot take it.
      await stopSpawnedAt(binDir, new Date(Date.now() - 60_000));
      const later = await runCliIn(["send", "--new", "--name", "abc-docs", "hello"], ws, env);
      expect(later.code).toBe(1);
      expect(later.stderr).toContain("Choose another label.");
      expect(readFileSync(join(binDir, "bg.log"), "utf-8")).toBe("bg\n");
      // Stopped too long ago to be resumed, it holds the name no longer.
      await stopSpawnedAt(binDir, new Date(Date.now() - 31 * 24 * 3600_000));
      const free = await runCliIn(["send", "--new", "--name", "abc-docs", "hello"], ws, env);
      expect(free.code).toBe(0);
      expect(free.stdout).toContain(`Started ${name}`);
    } finally {
      killFakeSleepers(binDir);
    }
  });

  test("a task that went to the user's own session reaches it while it is live, and is refused once it has gone", async () => {
    await settleSpawnState();
    const users = startFake("the-users-own", { reply: (t) => `theirs says: ${t.split("\n")[0]}` });
    registerFake(users);
    const sent = await runCli(["send", "a question"]);
    const id = taskIdOf(sent.stdout);
    expect((await runCli(["send", id, "and another"])).stdout).toContain("theirs says: and another");
    users.stop();
    clearRegistry();
    const gone = await runCli(["send", id, "still there?"]);
    expect(gone.code).toBe(1);
    expect(gone.stderr).toContain(`Task ${id} went to the-users-own, which is not live. It is a session of the user's own, which only they can open again.`);
  });

  test("--new starts nothing where starting sessions is off", async () => {
    writeConfig({ spawn: "off" });
    try {
      const off = await runCli(["send", "--new", "hello"]);
      expect(off.code).toBe(1);
      expect(off.stderr).toContain("--new starts a session, and starting one is off: `codex-collab config spawn on` enables it.");
    } finally {
      removeConfig();
    }
    const refused = await runCli(["send", "--new", "--no-spawn", "hello"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("--new starts a session, which --no-spawn rules out.");
  });

  test("a choice of model cannot change the user's own session, and send says so; an effort Claude has no level for is refused", async () => {
    const fake = startFake("fake-claude");
    registerFake(fake);
    const r = await runCli(["send", "hello", "--model", "haiku"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("fake-claude is the user's own session and runs on what they chose: --model and --effort apply only to a session `send` starts, so yours did not apply (`send --new` starts one).");
    expect(r.stdout).toContain("REPLY FROM fake-claude");
    // `ultra` is a Codex reasoning level; `claude --effort` has none by that name.
    const bad = await runCli(["send", "hello", "--effort", "ultra"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("Invalid effort for a Claude Code session: ultra");
    expect(bad.stderr).toContain("low, medium, high, xhigh, max");
    expect(fake.received).toHaveLength(1);
  });

  test("a stopped session is left alone with --fresh, with resuming off, and once it is older than the window", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-spawn-fresh");
    const fake = startFake(spawnedSessionName(WS), { reply: () => "ok" });
    writeFakeClaude(binDir, fake.socketPath);
    const env = { PATH: fixturePath(binDir) };
    const argsOf = () => readFileSync(join(binDir, "args.log"), "utf-8").trimEnd().split("\n");
    const stopAt = (when: Date) => stopSpawnedAt(binDir, when);
    writeConfig({ linger: 60 });
    try {
      expect((await runCli(["send", "one"], env)).stdout).toContain(`Started ${fake.name}`);
      // Codex wants a clean start: the stopped conversation is not resumed.
      // (--fresh is --new under its older name.)
      await stopAt(new Date());
      const fresh = await runCli(["send", "two", "--fresh"], env);
      expect(fresh.stdout).toContain("Starting a new session of codex-collab's own for this workspace, in the background…");
      expect(fresh.stdout).toContain(`Started ${fake.name}`);
      expect(argsOf()).not.toContain("--resume");
      // The user turned resuming off.
      await stopAt(new Date());
      writeConfig({ linger: 60, "spawn-resume": "off" });
      expect((await runCli(["send", "three"], env)).stdout).toContain(`Started ${fake.name}`);
      expect(argsOf()).not.toContain("--resume");
      // Stopped longer ago than the window allows.
      await stopAt(new Date(Date.now() - 2 * 3600_000));
      writeConfig({ linger: 60, "spawn-resume": 3600 });
      expect((await runCli(["send", "four"], env)).stdout).toContain(`Started ${fake.name}`);
      expect(argsOf()).not.toContain("--resume");
      // Within the window it is resumed — and a model Codex names now applies,
      // since a resumed session is a new process.
      await stopAt(new Date(Date.now() - 600_000));
      const resumed = await runCli(["send", "five", "--model", "haiku"], env);
      expect(resumed.stdout).toContain(`Resumed ${fake.name} (its conversation so far is intact; on haiku, high effort;`);
      expect(resumed.stdout).not.toContain("did not apply");
      // The session stopped last was the fourth start.
      expect(argsOf()[argsOf().indexOf("--resume") + 1]).toBe("s-4");
      expect(argsOf()[argsOf().indexOf("--model") + 1]).toBe("haiku");
      // With nothing chosen, a resumed session runs on the configured
      // default, as a new one would — not on what it was chosen for last time.
      await stopAt(new Date(Date.now() - 600_000));
      writeConfig({ linger: 60, "spawn-model": "sonnet" });
      const byDefault = await runCli(["send", "six"], env);
      expect(byDefault.stdout).toContain(`Resumed ${fake.name} (its conversation so far is intact; on sonnet, high effort;`);
      expect(argsOf()[argsOf().indexOf("--model") + 1]).toBe("sonnet");
      await stopAt(new Date(Date.now() - 600_000));
      writeConfig({ linger: 60 });
      const unset = await runCli(["send", "seven"], env);
      expect(unset.stdout).toContain(`Resumed ${fake.name} (its conversation so far is intact; on the user's Claude Code default model, high effort;`);
      expect(argsOf()).not.toContain("--model");
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("a started session that stops at a prompt is noticed, stopped and left resumable — not waited on until the timeout", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-spawn-blocked");
    // Never replies: it is, as far as the registry says, sitting at a prompt.
    const fake = startFake(spawnedSessionName(WS), { reply: null });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 60 });
    try {
      const started = Date.now();
      const live = runCliLive(["send", "edit the file", "--model", "haiku", "--timeout", "60"], { PATH: fixturePath(binDir), CODEX_COLLAB_BLOCKED_POLL_MS: "50" });
      await waitFor(() => fake.received.length === 1, 15_000);
      // What Claude Code reports for a session asking a question nobody is
      // attached to answer — as it does where auto mode is unavailable.
      for (const { file, entry } of registryEntries()) {
        if (entry.name === fake.name) writeFileSync(file, JSON.stringify({ ...entry, status: "waiting" }));
      }
      const r = await live.done;
      expect(r.code).toBe(5);
      expect(Date.now() - started).toBeLessThan(30_000);
      expect(r.stdout).toMatch(/task: [0-9a-f]{8}  status: blocked/);
      expect(r.stdout).toContain(`${fake.name} stopped at a prompt with nobody attached; it ran on haiku, high effort`);
      expect(r.stdout).toContain("session: stopped by codex-collab, conversation kept");
      expect(readFileSync(join(binDir, "stop.log"), "utf-8")).toContain("stop cafe0001\n");
      // The fake `claude stop` does nothing, as a session wedged at a prompt
      // may: the session is signalled all the same before it is called stopped.
      const sleeperPid = Number(readFileSync(join(binDir, "sleepers"), "utf-8").trim());
      await waitFor(() => { try { process.kill(sleeperPid, 0); return false; } catch { return true; } });
      // Stopped, so resumable: the next send carries the conversation on.
      expect(spawnedRecords()).toContainEqual(expect.objectContaining({ id: "cafe0001", model: "haiku", stoppedAt: expect.any(String) }));
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  /** The fake session's registry entry, as Claude Code rewrites it at a
   *  prompt; and its job's state, as Claude Code keeps it while a Remote
   *  Control bridge is up. */
  function atPrompt(name: string, since: number): void {
    for (const { file, entry } of registryEntries()) {
      if (entry.name === name) writeFileSync(file, JSON.stringify({ ...entry, status: "waiting", waitingFor: "input needed", statusUpdatedAt: since }));
    }
  }
  function bridged(jobId: string, outboundOnly = false): void {
    mkdirSync(join(JOBS, jobId), { recursive: true });
    writeFileSync(join(JOBS, jobId, "state.json"), JSON.stringify({ state: "running", tempo: "blocked", bridgeSessionId: "cse_01TEST", bridgeOutboundOnly: outboundOnly }));
  }

  test("watchForBlocked: Remote Control seen once holds for the prompt, and what it decides stays decided", async () => {
    const saved = { sessions: process.env.CODEX_COLLAB_SESSIONS_DIR, jobs: process.env.CODEX_COLLAB_JOBS_DIR };
    process.env.CODEX_COLLAB_SESSIONS_DIR = REGISTRY;
    process.env.CODEX_COLLAB_JOBS_DIR = JOBS;
    const pid = 4_190_001;
    const entryFile = join(REGISTRY, `${pid}.json`);
    const prompt = (since: number) => writeFileSync(entryFile, JSON.stringify({ pid, status: "waiting", waitingFor: "input needed", statusUpdatedAt: since }));
    const watches: Array<{ stop(): void }> = [];
    try {
      mkdirSync(REGISTRY, { recursive: true });
      // No bridge: nobody can answer, and the look count alone decides.
      prompt(Date.now());
      const nobody = watchForBlocked({ pid, spawned: { id: "feed0001" } }, { pollMs: 20, looks: 3, answerSec: 60 });
      watches.push(nobody);
      expect(await Promise.race([nobody.blocked, new Promise((r) => setTimeout(() => r("timeout"), 2000))])).toBe("blocked");
      expect(nobody.unansweredSec()).toBeNull();

      // A bridge, seen at the first look, then missing at every look after:
      // the user is still the one to answer, for the whole answer window.
      bridged("feed0002");
      prompt(Date.now());
      const reachable = watchForBlocked({ pid, spawned: { id: "feed0002" } }, { pollMs: 20, looks: 3, answerSec: 1 });
      watches.push(reachable);
      await new Promise((r) => setTimeout(r, 30));
      rmSync(join(JOBS, "feed0002"), { recursive: true, force: true });
      expect(await Promise.race([reachable.blocked, new Promise((r) => setTimeout(() => r("held"), 600))])).toBe("held");
      expect(await reachable.blocked).toBe("blocked");
      const recorded = reachable.unansweredSec();
      expect(recorded).toBeGreaterThanOrEqual(1);
      // Decided: the watch stops looking, and the wait it recorded holds
      // however long the stop that follows takes.
      await new Promise((r) => setTimeout(r, 1200));
      expect(reachable.unansweredSec()).toBe(recorded);
    } finally {
      for (const w of watches) w.stop();
      rmSync(entryFile, { force: true });
      rmSync(JOBS, { recursive: true, force: true });
      if (saved.sessions === undefined) delete process.env.CODEX_COLLAB_SESSIONS_DIR; else process.env.CODEX_COLLAB_SESSIONS_DIR = saved.sessions;
      if (saved.jobs === undefined) delete process.env.CODEX_COLLAB_JOBS_DIR; else process.env.CODEX_COLLAB_JOBS_DIR = saved.jobs;
    }
  });

  test("nextExpiryLook: a task ends at its end; while a prompt is open it looks again, never sooner than the recheck", () => {
    const now = 1_000_000;
    expect(nextExpiryLook(now, now - 1, false)).toBeNull();
    expect(nextExpiryLook(now, now, false)).toBeNull();
    expect(nextExpiryLook(now, now + 5000, false)).toBe(now + 5000);
    // A prompt that opened a moment before the end moves it a moment on:
    // the next look waits for the recheck all the same.
    expect(nextExpiryLook(now, now + 5, true)).toBe(now + 60_000);
    expect(nextExpiryLook(now, now - 5, true)).toBe(now + 60_000);
    expect(nextExpiryLook(now, now + 3_600_000, true)).toBe(now + 3_600_000);
  });

  test("watchForBlocked: a prompt gone within a few looks is no answer, and one back with the same start is not counted twice", async () => {
    const saved = { sessions: process.env.CODEX_COLLAB_SESSIONS_DIR, jobs: process.env.CODEX_COLLAB_JOBS_DIR };
    process.env.CODEX_COLLAB_SESSIONS_DIR = REGISTRY;
    process.env.CODEX_COLLAB_JOBS_DIR = JOBS;
    const pid = 4_190_003;
    const entryFile = join(REGISTRY, `${pid}.json`);
    const entry = (status: string, since: number) => writeFileSync(entryFile, JSON.stringify({ pid, status, statusUpdatedAt: since }));
    const watches: Array<{ stop(): void }> = [];
    try {
      mkdirSync(REGISTRY, { recursive: true });
      bridged("feed0004");
      entry("busy", Date.now());
      let answers = 0;
      const w = watchForBlocked({ pid, spawned: { id: "feed0004" } }, { pollMs: 40, looks: 5, answerSec: 60, onAnswered: () => answers++ });
      watches.push(w);
      // Waiting for two looks, then gone: what a hook or the classifier
      // clears, or a moment's misread. Its time counts; it answered nothing.
      entry("waiting", Date.now());
      await new Promise((r) => setTimeout(r, 90));
      entry("busy", Date.now());
      await new Promise((r) => setTimeout(r, 120));
      expect(answers).toBe(0);
      expect(w.lastAnsweredAt()).toBeNull();

      // A real prompt, gone for one look and back with the same start: the
      // time before the gap is counted once, so never more than the time
      // that passed.
      const before = w.answerableMs();
      const since = Date.now();
      entry("waiting", since);
      await new Promise((r) => setTimeout(r, 400));
      entry("busy", since);
      await new Promise((r) => setTimeout(r, 60));
      entry("waiting", since);
      await new Promise((r) => setTimeout(r, 400));
      entry("busy", Date.now());
      await new Promise((r) => setTimeout(r, 100));
      const counted = w.answerableMs() - before;
      // Counted twice, it would be the time that passed plus the 400ms
      // before the gap.
      expect(counted).toBeGreaterThanOrEqual(700);
      expect(counted).toBeLessThanOrEqual(Date.now() - since + 40);
      expect(answers).toBeGreaterThanOrEqual(1);
    } finally {
      for (const x of watches) x.stop();
      rmSync(entryFile, { force: true });
      rmSync(JOBS, { recursive: true, force: true });
      if (saved.sessions === undefined) delete process.env.CODEX_COLLAB_SESSIONS_DIR; else process.env.CODEX_COLLAB_SESSIONS_DIR = saved.sessions;
      if (saved.jobs === undefined) delete process.env.CODEX_COLLAB_JOBS_DIR; else process.env.CODEX_COLLAB_JOBS_DIR = saved.jobs;
    }
  });

  test("watchForBlocked counts the time at prompts the user can answer, and none at prompts nobody can", async () => {
    const saved = { sessions: process.env.CODEX_COLLAB_SESSIONS_DIR, jobs: process.env.CODEX_COLLAB_JOBS_DIR };
    process.env.CODEX_COLLAB_SESSIONS_DIR = REGISTRY;
    process.env.CODEX_COLLAB_JOBS_DIR = JOBS;
    const pid = 4_190_002;
    const entryFile = join(REGISTRY, `${pid}.json`);
    const entry = (status: string) => writeFileSync(entryFile, JSON.stringify({ pid, status, statusUpdatedAt: Date.now() }));
    const watches: Array<{ stop(): void }> = [];
    try {
      mkdirSync(REGISTRY, { recursive: true });
      bridged("feed0003");
      entry("busy");
      let answers = 0;
      const w = watchForBlocked({ pid, spawned: { id: "feed0003" } }, { pollMs: 20, looks: 3, answerSec: 60, onAnswered: () => answers++ });
      watches.push(w);
      await new Promise((r) => setTimeout(r, 100));
      expect(w.answerableMs()).toBe(0);
      expect(w.lastAnsweredAt()).toBeNull();
      // A question, open for about 400ms, then answered.
      entry("waiting");
      await new Promise((r) => setTimeout(r, 400));
      expect(w.atAnswerablePrompt()).toBe(true);
      entry("busy");
      await new Promise((r) => setTimeout(r, 100));
      expect(w.atAnswerablePrompt()).toBe(false);
      expect(answers).toBe(1);
      expect(Date.now() - w.lastAnsweredAt()!).toBeLessThan(200);
      const counted = w.answerableMs();
      expect(counted).toBeGreaterThanOrEqual(350);
      expect(counted).toBeLessThan(1000);
      // Nothing more is counted while it works.
      await new Promise((r) => setTimeout(r, 200));
      expect(w.answerableMs()).toBe(counted);

      // Where nobody can answer, no time is the user's.
      rmSync(join(JOBS, "feed0003"), { recursive: true, force: true });
      entry("busy");
      const nobody = watchForBlocked({ pid, spawned: { id: "feed0003" } }, { pollMs: 20, looks: 50, answerSec: 60 });
      watches.push(nobody);
      entry("waiting");
      await new Promise((r) => setTimeout(r, 300));
      expect(nobody.atAnswerablePrompt()).toBe(false);
      expect(nobody.answerableMs()).toBe(0);
    } finally {
      for (const x of watches) x.stop();
      rmSync(entryFile, { force: true });
      rmSync(JOBS, { recursive: true, force: true });
      if (saved.sessions === undefined) delete process.env.CODEX_COLLAB_SESSIONS_DIR; else process.env.CODEX_COLLAB_SESSIONS_DIR = saved.sessions;
      if (saved.jobs === undefined) delete process.env.CODEX_COLLAB_JOBS_DIR; else process.env.CODEX_COLLAB_JOBS_DIR = saved.jobs;
    }
  });

  /** An observed busy turn shows the receiver has armed its watches. */
  async function questionThenReply(name: string, o: { maxSec: number; linger: number; open: number; answer: number; reply: number | null; pollMs?: number }): Promise<{ outcome: string; afterAnswer: { createdAt: string; expiresAt: string }; endedSec: number }> {
    await settleSpawnState();
    const binDir = join(TEST_HOME, `bin-${name}`);
    const fake = startFake(spawnedSessionName(WS));
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: o.linger });
    const launchEnv = { PATH: fixturePath(binDir) };
    const env = { ...launchEnv, CODEX_COLLAB_BUSY_POLL_MS: "20", CODEX_COLLAB_BLOCKED_POLL_MS: String(o.pollMs ?? 50), CODEX_COLLAB_TASK_MAX_WAIT_SEC: String(o.maxSec) };
    try {
      const warm = await runCli(["send", "warm up the thread address"], launchEnv);
      expect(warm.stdout).toContain("pong: warm up the thread address");
      expect(taskRecord(taskIdOf(warm.stdout))?.senderName).toBe(channelName(WS, THREAD));
      fake.received.length = 0;
      fake.reply = null;
      // The task's own time is the longer of its maximum and the --timeout,
      // so the --timeout is kept below it.
      const message = "redo the title line";
      const send = runCli(["send", message, "--no-wait", "--timeout", "1"], env);
      const root = join(TEST_HOME, ".codex-collab", "workspaces");
      let initial: { stateDir: string; task: TaskRecord } | undefined;
      await waitFor(() => {
        if (!existsSync(root)) return false;
        for (const dir of readdirSync(root)) {
          const stateDir = join(root, dir);
          const task = listTasks(stateDir).find(task => task.threadId === THREAD && task.message === message && task.status === "running");
          if (task) { initial = { stateDir, task }; return true; }
        }
        return false;
      });
      const { stateDir, task: { id, createdAt, expiresAt, joinedTurn, target } } = initial!;
      expect(joinedTurn).toBe(false);
      expect(Date.parse(expiresAt) - Date.parse(createdAt)).toBe(o.maxSec * 1000);
      const setBusy = () => {
        const file = join(REGISTRY, `${target.pid}.json`);
        const entry = JSON.parse(readFileSync(file, "utf-8"));
        writeFileSync(file, JSON.stringify({ ...entry, status: "busy", statusUpdatedAt: Date.now() }));
      };
      bridged("cafe0001");
      setBusy();
      let armedAt: string | undefined;
      await waitFor(() => !!(armedAt = loadTask(stateDir, id)?.busySeenAt));
      const t0 = Date.parse(armedAt!);
      const at = async (sec: number) => {
        const wait = t0 + sec * 1000 - Date.now();
        if (wait < 0) throw new Error(`${name}: ${sec}s was already past when it came (${-wait}ms late)`);
        await new Promise((r) => setTimeout(r, wait));
      };
      await at(o.open);
      atPrompt(fake.name, Date.now());
      await at(o.answer);
      setBusy();
      await new Promise((r) => setTimeout(r, 300));
      const afterAnswer = loadTask(stateDir, id)!;
      if (o.reply !== null) {
        await got(fake);
        await at(o.reply);
        speak(fake, fake.received[0].replyPath, "title line redone");
      }
      expect(taskIdOf((await send).stdout)).toBe(id);
      const done = await runCli(["task", "wait", id, "--timeout", "20"], env);
      return { outcome: /status: (\w+)/.exec(done.stdout)![1], afterAnswer, endedSec: (Date.now() - Date.parse(createdAt)) / 1000 };
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
      rmSync(JOBS, { recursive: true, force: true });
    }
  }

  test("a task's time stands still while a question to the user is open: answered before its end, the reply after it still counts", async () => {
    // Six seconds of the task's own; the question is open for two of them.
    // Its end moves from 6s to 8s; the reply comes at 7.2s.
    const r = await questionThenReply("paused-answered", { maxSec: 6, linger: 3, open: 1.5, answer: 3.5, reply: 7.2 });
    expect(r.outcome).toBe("replied");
    // The record says so as soon as the question is answered.
    expect(Date.parse(r.afterAnswer.expiresAt) - Date.parse(r.afterAnswer.createdAt)).toBeGreaterThan(7500);
  });

  test("an answered question leaves the session at least the linger to reply, however little of the task's time was left", async () => {
    // Four seconds of the task's own, a question open for one: that alone
    // would end it at 5s. Answered at 2.5s, the session has the linger (4s)
    // from then: until 6.5s. The reply comes at 5.8s.
    const r = await questionThenReply("paused-floor", { maxSec: 4, linger: 4, open: 1.5, answer: 2.5, reply: 5.8 });
    expect(r.outcome).toBe("replied");
  });

  test("an answer moves the wait in progress: past its own time, a task ends at the answer plus the linger, even under a minute", async () => {
    // Two seconds of the task's own, a question open across them: at 2s it
    // looks again a minute on. Answered at 3s with a linger of 3s, it ends
    // at 6s, and no reply comes.
    const r = await questionThenReply("paused-rearm", { maxSec: 2, linger: 3, open: 1, answer: 3, reply: null });
    expect(r.outcome).toBe("expired");
    expect(r.endedSec).toBeLessThan(15);
    expect(Date.parse(r.afterAnswer.expiresAt) - Date.parse(r.afterAnswer.createdAt)).toBeGreaterThanOrEqual(5900);
  }, 40_000);

  test("a question that opens after the watch last looked, just before the task's end, still keeps it open", async () => {
    // The watch looks every 20s here, so it never sees the question, open
    // from 1s to 3s; the task's own time ends at 2s, and the reply comes at
    // 3.5s.
    const r = await questionThenReply("paused-unseen", { maxSec: 2, linger: 60, open: 1, answer: 3, reply: 3.5, pollMs: 20_000 });
    expect(r.outcome).toBe("replied");
  });

  test("a question still open when the task's time runs out keeps it open, and the reply after the answer counts", async () => {
    const r = await questionThenReply("paused-open", { maxSec: 3, linger: 60, open: 1.5, answer: 5, reply: 5.5 });
    expect(r.outcome).toBe("replied");
  });

  test("a started session at a prompt the user can answer through Remote Control is waited on, and its answer is the task's", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-spawn-remote");
    const fake = startFake(spawnedSessionName(WS), { reply: null });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 60 });
    const env = { PATH: fixturePath(binDir), CODEX_COLLAB_BLOCKED_POLL_MS: "50" };
    try {
      const live = runCliLive(["send", "redo the title line", "--timeout", "3"], env);
      await waitFor(() => fake.received.length === 1, 15_000);
      bridged("cafe0001");
      // It asks the user — who steers it through Remote Control — a question.
      atPrompt(fake.name, Date.now());
      const r = await live.done;
      expect(r.code).toBe(3);
      expect(r.stdout).toContain(`session: ${fake.name} is at a prompt (input needed) the user can answer through Remote Control; codex-collab stops it once it has gone unanswered for 1m 0s`);
      expect(existsSync(join(binDir, "stop.log"))).toBe(false);
      const id = /task: ([0-9a-f]{8})/.exec(r.stdout)![1];
      const status = await runCli(["task", "status", id], env);
      expect(status.stdout).toContain("  session   waiting, at a prompt (input needed) the user can answer through Remote Control");
      // Answered: the turn goes on, and its reply is the task's.
      speak(fake, fake.received[0].replyPath, "title line redone");
      const done = await runCli(["task", "wait", id, "--timeout", "10"], env);
      expect(done.code).toBe(0);
      expect(done.stdout).toContain("title line redone");
      expect(existsSync(join(binDir, "stop.log"))).toBe(false);
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
      rmSync(JOBS, { recursive: true, force: true });
    }
  });

  test("a prompt the user could answer through Remote Control and has not, for the linger, is stopped and said so", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-spawn-unanswered");
    const fake = startFake(spawnedSessionName(WS), { reply: null });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 2 });
    try {
      const live = runCliLive(["send", "edit the file", "--timeout", "60"], { PATH: fixturePath(binDir), CODEX_COLLAB_BLOCKED_POLL_MS: "50" });
      await waitFor(() => fake.received.length === 1, 15_000);
      bridged("cafe0001");
      atPrompt(fake.name, Date.now() - 10_000);
      const r = await live.done;
      expect(r.code).toBe(5);
      expect(r.stdout).toMatch(/task: [0-9a-f]{8}  status: blocked/);
      expect(r.stdout).toMatch(new RegExp(`${fake.name.replace(/[()]/g, "\\$&")} stopped at a prompt the user could answer through Remote Control, and nobody had for 1\\ds; it ran on`));
      expect(r.stdout).toContain("session: stopped by codex-collab, conversation kept");
      expect(readFileSync(join(binDir, "stop.log"), "utf-8")).toContain("stop cafe0001\n");
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
      rmSync(JOBS, { recursive: true, force: true });
    }
  });

  test("a bridge that only mirrors the session takes no answer: a prompt there is nobody's, as before", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-spawn-outbound");
    const fake = startFake(spawnedSessionName(WS), { reply: null });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 60 });
    try {
      const live = runCliLive(["send", "edit the file", "--timeout", "60"], { PATH: fixturePath(binDir), CODEX_COLLAB_BLOCKED_POLL_MS: "50" });
      await waitFor(() => fake.received.length === 1, 15_000);
      bridged("cafe0001", true);
      atPrompt(fake.name, Date.now());
      const r = await live.done;
      expect(r.code).toBe(5);
      expect(r.stdout).toContain(`${fake.name} stopped at a prompt with nobody attached`);
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
      rmSync(JOBS, { recursive: true, force: true });
    }
  });

  test("a user's own session that is at a prompt is reported as such when the wait runs out, and is never stopped", async () => {
    const fake = startFake("asking-claude", { reply: null });
    registerFake(fake, { status: "waiting" });
    const r = await runCli(["send", "hello", "--timeout", "1"], { CODEX_COLLAB_BLOCKED_POLL_MS: "50" });
    expect(r.code).toBe(3);
    expect(r.stdout).toContain("no reply from asking-claude within 1s");
    expect(r.stdout).toContain("session: asking-claude is at a prompt in its own terminal");
    expect(r.stdout).not.toContain("stopped by codex-collab");
    expect(r.stdout).not.toContain("status: blocked");
    // Still registered: the user's session is theirs.
    expect(existsSync(fake.entryPath)).toBe(true);
  });

  test("two sends racing with no session live start one session between them", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-race");
    // Replies are held until both messages are in, so both sends are live
    // at once: two tasks of one thread, and one channel host between them.
    const fake = startFake(spawnedSessionName(WS), { reply: null });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 2 });
    try {
      const env = { PATH: fixturePath(binDir) };
      const a = runCli(["send", "first"], env);
      const b = runCli(["send", "second"], env);
      await waitFor(() => fake.received.length === 2, 15_000);
      expect(new Set(fake.received.map((m) => m.replyPath)).size).toBe(1);
      expect(new Set(fake.received.map((m) => m.fromName))).toEqual(new Set([channelName(WS, THREAD)]));
      expect(addressEntries()).toHaveLength(1);
      // One reply to both: each is the session's next word after its message.
      speak(fake, fake.received[0].replyPath, "ok: both");
      const [ra, rb] = await Promise.all([a, b]);
      expect(ra.code).toBe(0);
      expect(rb.code).toBe(0);
      expect(readFileSync(join(binDir, "bg.log"), "utf-8")).toBe("bg\n");
      expect(ra.stdout).toContain("  ok: both");
      expect(rb.stdout).toContain("  ok: both");
      // One session, so one record — kept, as stopped, once the reaper is done.
      await waitFor(() => (spawnedRecords() as Array<{ stoppedAt?: string }>).some((r) => r.stoppedAt), 15_000);
      expect(spawnedRecords()).toHaveLength(1);
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("an interrupted send leaves its task being waited on: the reply is still collected, and the receiver goes with it", async () => {
    const fake = startFake("quiet-claude", { reply: null });
    registerFake(fake);
    const live = runCliLive(["send", "hold on", "--timeout", "60"]);
    await waitFor(() => fake.received.length === 1 && /as task/.test(live.stdout()));
    const id = taskIdOf(live.stdout());
    expect(addressEntries()).toHaveLength(1);
    signalCli(live.child.pid!, "SIGINT");
    expect((await live.done).code).toBe(130);
    // The message was delivered and Claude is working on it: interrupting the
    // command that asked cannot take that back, so the answer is kept.
    expect(addressEntries()).toHaveLength(1);
    const receiver = (taskRecord(id)!.receiver as { pid: number }).pid;
    expect(alive(receiver)).toBe(true);
    speak(fake, fake.received[0].replyPath, "still here");
    const result = await runCli(["task", "wait", id]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("  still here");
    await waitFor(() => !alive(receiver));
    expect(addressEntries()).toHaveLength(1);
  });

  test("a message from no Codex thread has an address of its own, which goes with its task", async () => {
    const fake = startFake("fake-claude");
    registerFake(fake);
    const r = await runCli(["send", "from a shell"], { CODEX_THREAD_ID: "" });
    expect(r.code).toBe(0);
    const id = taskIdOf(r.stdout);
    expect(r.stdout).toContain("  pong: from a shell");
    expect(fake.received[0].fromName).toBe(`codex(shell-${workspaceSuffix(WS)}-${id})`);
    expect(fake.received[0].text).toContain("(From a Codex session. Reply to this peer when you are done; your reply is kept for it.)");
    // Its registration and socket are gone by the time the reply is reported.
    const own = registryEntries().filter(({ entry }) => String(entry.name).includes(id));
    expect(own).toEqual([]);
    expect(await endpointExists(fake.received[0].replyPath)).toBe(false);
  });

  test("a session that goes away before it replies ends the task as lost, and a receiver that is killed as failed", async () => {
    const fake = startFake("leaving-claude", { reply: null });
    registerFake(fake);
    const sent = await runCli(["send", "are you staying?", "--no-wait"]);
    const id = taskIdOf(sent.stdout);
    await got(fake);
    // The session exits: Claude Code removes its entry and its socket.
    fake.stop();
    const lost = await runCli(["task", "wait", id, "--timeout", "20"]);
    expect(lost.code).toBe(1);
    expect(lost.stdout).toContain(`task: ${id}  status: lost`);
    expect(lost.stdout).toContain("leaving-claude ended before it replied");
    // A tool says what happened; what to do about it is the reader's.
    expect(lost.stdout).not.toMatch(/send again|carry on|--fresh/);

    // A receiver with an address of its own (a message from no Codex thread),
    // killed outright, leaves it behind.
    const other = startFake("staying-claude", { reply: null });
    registerFake(other);
    const again = await runCli(["send", "and you?", "--no-wait"], { CODEX_THREAD_ID: "" });
    const killedId = taskIdOf(again.stdout);
    const receiver = (taskRecord(killedId)!.receiver as { pid: number }).pid;
    process.kill(receiver, "SIGKILL");
    await waitFor(() => { try { process.kill(receiver, 0); return false; } catch { return true; } });
    // Nothing wrote a verdict; whoever asks works it out from the record.
    expect(taskRecord(killedId)).toEqual(expect.objectContaining({ status: "running" }));
    const failed = await runCli(["task", "wait", killedId, "--timeout", "20"]);
    expect(failed.code).toBe(1);
    expect(failed.stdout).toContain(`task: ${killedId}  status: failed`);
    expect(failed.stdout).toContain("the process collecting the reply is gone");
    // Killed outright, it removed nothing: its registration and its socket
    // are still there — until the next receiver, or `clean`, comes by.
    await got(other, 1);
    const leftover = other.received[0].replyPath;
    expect(existsSync(join(REGISTRY, `${receiver}.json`))).toBe(true);
    expect(await endpointExists(leftover)).toBe(!onWindows);
    other.reply = () => "here";
    expect((await runCli(["send", "--to", "staying-claude", "still there?"], { CODEX_THREAD_ID: "" })).stdout).toContain("  here");
    expect(existsSync(join(REGISTRY, `${receiver}.json`))).toBe(false);
    expect(await endpointExists(leftover)).toBe(false);
  });

  test("a session is lost only once its registration has stayed gone: one unreadable moment is no evidence", async () => {
    const fake = startFake("rewriting-claude", { reply: null });
    registerFake(fake);
    const entry = JSON.parse(readFileSync(fake.entryPath, "utf-8"));
    const saved = process.env.CODEX_COLLAB_SESSIONS_DIR;
    process.env.CODEX_COLLAB_SESSIONS_DIR = REGISTRY;
    try {
      const target = { name: fake.name, pid: entry.pid, socketPath: fake.socketPath, sessionId: entry.sessionId, procStart: entry.procStart, spawned: null };
      let lost = false;
      const watch = watchForLost(target, { pollMs: 40, looks: 3 });
      void watch.lost.then(() => { lost = true; });
      // Claude Code rewrites its entry while it runs: gone for a look or two.
      unlinkSync(fake.entryPath);
      await new Promise((res) => setTimeout(res, 60));
      writeFileSync(fake.entryPath, JSON.stringify(entry));
      await new Promise((res) => setTimeout(res, 300));
      expect(lost).toBe(false);
      // Another session under the same pid is not the one that was asked.
      writeFileSync(fake.entryPath, JSON.stringify({ ...entry, sessionId: "11111111-0000-4000-8000-000000000000" }));
      await waitFor(() => lost, 3000);
      watch.stop();
    } finally {
      if (saved === undefined) delete process.env.CODEX_COLLAB_SESSIONS_DIR;
      else process.env.CODEX_COLLAB_SESSIONS_DIR = saved;
    }
  });

  test("a started session that goes away leaves the task lost, and every report says its conversation is kept", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-lost-spawn");
    const fake = startFake(spawnedSessionName(WS), { reply: null });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 60 });
    try {
      const sent = await runCli(["send", "long job", "--no-wait"], { PATH: fixturePath(binDir) });
      const id = taskIdOf(sent.stdout);
      // The session ends before it replies.
      killFakeSleepers(binDir);
      clearRegistry();
      const lost = await runCli(["task", "wait", id, "--timeout", "20"]);
      expect(lost.code).toBe(1);
      expect(lost.stdout).toContain(`task: ${id}  status: lost`);
      // `lost` is the reply, never the work: a Codex session that reads it as
      // unrecoverable starts over and throws the conversation away.
      expect(lost.stdout).toContain("session: started by codex-collab, conversation kept");
      expect((await runCli(["task", "status", id])).stdout).toContain("session   conversation kept");
      for (const out of [lost.stdout, (await runCli(["tasks"])).stdout]) {
        expect(out).not.toMatch(/send again|carry on/);
      }
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("a task that ends with no reply says what the session's own transcript says went wrong", async () => {
    const projects = join(TEST_HOME, "projects-api-error");
    const sid = "00000000-0000-4000-8000-0000000000aa";  // what registerFake writes
    mkdirSync(join(projects, "-ws"), { recursive: true });
    const fake = startFake("erroring-claude", { reply: null });
    registerFake(fake);
    const sent = await runCli(["send", "please do this", "--no-wait"], { CODEX_COLLAB_PROJECTS_DIR: projects });
    const id = taskIdOf(sent.stdout);
    // Claude Code's word for a turn that died on an API error, written after
    // the message was delivered.
    writeFileSync(join(projects, "-ws", `${sid}.jsonl`), JSON.stringify({
      type: "assistant", timestamp: new Date(Date.now() + 1000).toISOString(),
      isApiErrorMessage: true, apiErrorStatus: 529, error: "server_error",
    }) + "\n");
    fake.stop();
    const lost = await runCli(["task", "wait", id, "--timeout", "20"], { CODEX_COLLAB_PROJECTS_DIR: projects });
    expect(lost.code).toBe(1);
    expect(lost.stdout).toContain(`task: ${id}  status: lost`);
    expect(lost.stdout).toMatch(/^error: 529 server_error at \S+$/m);
    // Recorded, so it survives the session and the command that asked.
    expect(taskRecord(id)).toEqual(expect.objectContaining({ status: "lost", error: expect.stringContaining("529 server_error") }));
    expect((await runCli(["task", "status", id], { CODEX_COLLAB_PROJECTS_DIR: projects })).stdout).toContain("529 server_error");
  });

  test("a user's own session whose turn died keeps the task and its address; the error is recorded", async () => {
    const projects = join(TEST_HOME, "projects-stalled");
    const sid = "00000000-0000-4000-8000-0000000000aa";
    mkdirSync(join(projects, "-ws"), { recursive: true });
    // Stamped well after the delivery, however slowly this machine gets there:
    // an error stamped before it would be some earlier turn's.
    writeFileSync(join(projects, "-ws", `${sid}.jsonl`), JSON.stringify({
      type: "assistant", timestamp: new Date(Date.now() + 10_000).toISOString(),
      isApiErrorMessage: true, apiErrorStatus: 529, error: "server_error",
    }) + "\n");
    const fake = startFake("dying-claude", { reply: null });
    registerFake(fake);
    const env = { CODEX_COLLAB_PROJECTS_DIR: projects, CODEX_COLLAB_STALL_POLL_MS: "40" };
    const r = await runCli(["send", "the whole job, in detail", "--timeout", "3"], env);
    // A person is in that session and can set the turn going again, so the
    // task is still open and its reply still has somewhere to land.
    expect(r.code).toBe(3);
    const id = taskIdOf(r.stdout);
    expect(fake.received).toHaveLength(1);
    await waitFor(() => !!(taskRecord(id) as { error?: string })?.error, 10_000);
    expect(taskRecord(id)).toEqual(expect.objectContaining({ status: "running", error: expect.stringContaining("529 server_error") }));
    // The thread is told, since nothing else would tell it: the task is open.
    await waitFor(() => inboxTexts().some((t) => t.startsWith(`task ${id} `)), 10_000);
    expect(inboxTexts().find((t) => t.startsWith(`task ${id} `))).toMatch(/is still open \(dying-claude ended its turn without replying: 529 server_error at [^)]+\)\. dying-claude is a session the user works in/);
    expect((await runCli(["task", "status", id], env)).stdout).toContain("529 server_error");
    // That report printed the error: no hook hands the notice over again.
    const hooked = runCliSync(["hook"], { cwd: WS, env: cliEnv(env), input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: THREAD }), encoding: "utf-8" });
    expect(hooked.stdout).not.toContain(`task ${id} `);
    // And the reply, whenever the turn is picked up again, still arrives.
    speak(fake, fake.received[0].replyPath, "recovered later");
    const waited = await runCli(["task", "wait", id], env);
    expect(waited.code).toBe(0);
    expect(waited.stdout).toContain("  recovered later");
    // The turn finished after all, so the note about it dying is not what
    // the next reader should be told.
    expect(taskRecord(id)).toEqual(expect.objectContaining({ status: "replied" }));
    expect(taskRecord(id)).not.toHaveProperty("error");
    const after = await runCli(["task", "status", id], env);
    // By its reason: the thread's id is random, and may hold those digits.
    expect(after.stdout).not.toContain("server_error");
    expect(after.stdout).not.toContain("without replying");
  });

  test("a started session whose turn died ends the task as failed, and nothing is sent to it", async () => {
    await settleSpawnState();
    const projects = join(TEST_HOME, "projects-stalled-bg");
    const sid = "cafe0001-0000-4000-8000-00000000cafe";
    mkdirSync(join(projects, "-ws"), { recursive: true });
    const binDir = join(TEST_HOME, "bin-stalled-bg");
    const fake = startFake(spawnedSessionName(WS), { reply: null });
    writeFakeClaude(binDir, fake.socketPath, sid);
    writeConfig({ linger: 600 });
    try {
      // Stamped well after the delivery, however slowly this machine gets there.
      writeFileSync(join(projects, "-ws", `${sid}.jsonl`), JSON.stringify({
        type: "assistant", timestamp: new Date(Date.now() + 10_000).toISOString(),
        isApiErrorMessage: true, apiErrorStatus: 529, error: "server_error",
      }) + "\n");
      const r = await runCli(["send", "the whole job", "--timeout", "25"], { PATH: fixturePath(binDir), CODEX_COLLAB_PROJECTS_DIR: projects, CODEX_COLLAB_STALL_POLL_MS: "40" });
      // Nobody is attached to set this one going again.
      expect(r.code).toBe(1);
      expect(r.stdout).toMatch(/status: failed/);
      expect(r.stdout).toContain("ended its turn without replying: 529 server_error at ");
      expect(fake.received).toHaveLength(1);
      expect(r.stdout).not.toMatch(/send again|carry on|most likely/);
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("a task still waiting says nothing of an error the session carried on from", async () => {
    const projects = join(TEST_HOME, "projects-carried-on");
    const sid = "00000000-0000-4000-8000-0000000000aa";
    mkdirSync(join(projects, "-ws"), { recursive: true });
    // Hit an error, then went on working: the turn did not end there, so it
    // says nothing about this task, which is still waiting on a reply.
    // Both after the message is delivered — well after, however slowly this
    // machine gets there — so neither is filtered out by time: what settles
    // it is that the error is not the last thing said.
    writeFileSync(join(projects, "-ws", `${sid}.jsonl`), [
      JSON.stringify({ type: "assistant", timestamp: new Date(Date.now() + 10_000).toISOString(), isApiErrorMessage: true, apiErrorStatus: 529, error: "server_error" }),
      JSON.stringify({ type: "assistant", timestamp: new Date(Date.now() + 11_000).toISOString() }),
      "",
    ].join("\n"));
    const fake = startFake("working-claude", { reply: null });
    registerFake(fake, { status: "busy" });
    const env = { CODEX_COLLAB_PROJECTS_DIR: projects };
    const r = await runCli(["send", "a long job", "--timeout", "1"], env);
    expect(r.code).toBe(3);
    expect(r.stdout).toContain("no reply from working-claude within 1s");
    // By its reason: the thread's id is random, and may hold those digits.
    expect(r.stdout).not.toContain("server_error");
    expect((await runCli(["task", "status", taskIdOf(r.stdout)], env)).stdout).not.toContain("server_error");
  });

  test("a started session that hit an error and carried on is never reported as dead", async () => {
    await settleSpawnState();
    const projects = join(TEST_HOME, "projects-recovers");
    const sid = "cafe0002-0000-4000-8000-00000000cafe";
    mkdirSync(join(projects, "-ws"), { recursive: true });
    const binDir = join(TEST_HOME, "bin-recovers");
    // Replies, but only after the stall watcher has had many looks at it.
    const fake = startFake(spawnedSessionName(WS), { reply: null });
    writeFakeClaude(binDir, fake.socketPath, sid);
    writeConfig({ linger: 600 });
    try {
      // The error is in its transcript, and it is NOT the last thing said:
      // the session hit it and carried on. This is the case that must not be
      // called dead — the branch that would end a started session's task.
      writeFileSync(join(projects, "-ws", `${sid}.jsonl`), [
        JSON.stringify({ type: "assistant", timestamp: new Date(Date.now() + 10_000).toISOString(), isApiErrorMessage: true, apiErrorStatus: 500, error: "server_error" }),
        JSON.stringify({ type: "assistant", timestamp: new Date(Date.now() + 10_100).toISOString() }),
        "",
      ].join("\n"));
      const env = { PATH: fixturePath(binDir), CODEX_COLLAB_PROJECTS_DIR: projects, CODEX_COLLAB_STALL_POLL_MS: "20" };
      const live = runCliLive(["send", "a long job", "--timeout", "25"], env);
      await waitFor(() => fake.received.length === 1, 15_000);
      // Long past the watcher's twenty looks at 20ms, and still nothing.
      await new Promise((res) => setTimeout(res, 2000));
      speak(fake, fake.received[0].replyPath, "slow but here");
      const r = await live.done;
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("  slow but here");
      expect(r.stdout).not.toContain("failed");
      expect(taskRecord(taskIdOf(r.stdout))).toEqual(expect.objectContaining({ status: "replied" }));
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("a message that cannot be delivered fails the send, with the reason, and an unknown task id is an error", async () => {
    const fake = startFake("deaf-claude", { reply: null });
    registerFake(fake);
    // Registered and alive, but nothing listens at its socket any more.
    fake.server.stop(true);
    try { unlinkSync(fake.socketPath); } catch { /* gone */ }
    if (!onWindows) writeFileSync(fake.socketPath, "");
    const r = await runCli(["send", "--to", "deaf-claude", "hello?"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Could not reach deaf-claude");
    expect(r.stderr).toContain("`codex-collab peers` shows who is live");
    expect(r.stdout).not.toContain("Sent to");
    if (!onWindows) unlinkSync(fake.socketPath);

    const none = await runCli(["task", "status", "ffffffff"]);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain('No task "ffffffff" in this workspace');
    const bare = await runCli(["task", "wait"]);
    expect(bare.code).toBe(1);
    expect(bare.stderr).toContain("No task id given");
  });

  test("`send <peer> -` reads the message from stdin", async () => {
    const fake = startFake("fake-claude");
    registerFake(fake);
    const r = await runCli(["send", "fake-claude", "-"], {}, "from stdin\nline two\n");
    expect(r.code).toBe(0);
    expect(fake.received[0].text.startsWith("from stdin\nline two\n\n(From Codex thread")).toBe(true);
  });

  test("`send <peer> --file <path>` reads the message from a file", async () => {
    const fake = startFake("fake-claude");
    registerFake(fake);
    codexRecord(WS);
    const file = join(WS, "task-from-file.md");
    writeFileSync(file, "from a file\nline two\n");
    const r = await runCli(["send", "fake-claude", "--file", file]);
    expect(r.code).toBe(0);
    expect(fake.received[0].text.startsWith("from a file\nline two\n\n(From Codex thread")).toBe(true);
    // With --to, and with the path given relative to where send runs.
    const second = startFake("second-claude");
    registerFake(second);
    writeFileSync(join(WS, "relative-task.md"), "relative path");
    const rel = await runCli(["send", "--to", "second-claude", "--file", "relative-task.md"]);
    expect(rel.code).toBe(0);
    expect(second.received[0].text.startsWith("relative path\n\n(From Codex thread")).toBe(true);
    codexRecord(null);
  });

  test("with --file, a lone argument is the session's name even when it is not live, and the rest is refused", async () => {
    codexRecord(WS);
    const file = join(WS, "task-for-nobody.md");
    writeFileSync(file, "the task");
    // Read as a name: refused as a session that is not live, never sent as
    // the message.
    const missing = await runCli(["send", "nobody-claude", "--file", file, "--no-spawn"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('No live Claude Code session named "nobody-claude"');
    const extra = await runCli(["send", "nobody-claude", "and more", "--file", file]);
    expect(extra.code).toBe(1);
    expect(extra.stderr).toContain(`--file reads the message from ${file}, so the command line takes at most the session's name: "and more" is left over.`);
    const gone = await runCli(["send", "--file", join(WS, "no-such-task.md")]);
    expect(gone.code).toBe(1);
    expect(gone.stderr).toContain(`Could not read the message from ${join(WS, "no-such-task.md")}: no such file`);
    const empty = join(WS, "empty-task.md");
    writeFileSync(empty, "  \n");
    const blank = await runCli(["send", "--file", empty]);
    expect(blank.code).toBe(1);
    expect(blank.stderr).toContain(`${empty} holds no message`);
    // A pipe would wait for a writer for ever: refused at once, as anything
    // but a regular file is.
    const fifo = join(WS, "task-pipe");
    rmSync(fifo, { force: true });
    if (onWindows) mkdirSync(fifo);
    else spawnSync("mkfifo", [fifo], { windowsHide: true });
    const piped = await runCli(["send", "--file", fifo]);
    expect(piped.code).toBe(1);
    expect(piped.stderr).toContain(`Could not read the message from ${fifo}: not a regular file`);
    expect((await runCli(["send", "--file", WS])).stderr).toContain("not a regular file");
    rmSync(fifo, { force: true, recursive: true });
    const both = await runCli(["send", "--file", file, "-"]);
    expect(both.code).toBe(1);
    expect(both.stderr).toContain("--file and - each say where the message comes from: give one of them.");
    const noPath = await runCli(["send", "--file"]);
    expect(noPath.code).toBe(1);
    expect(noPath.stderr).toContain("--file requires the path of a file holding the message");
    codexRecord(null);
  });

  test("run by Codex, --file reads only inside the folder the session works in; -d and the run folder widen nothing", async () => {
    const fake = startFake("fake-claude");
    registerFake(fake);
    const elsewhere = join(TEST_HOME, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, "secret.md"), "not for sending");
    const realWs = realpathSync(WS);
    const link = join(WS, "link-to-secret.md");
    rmSync(link, { force: true });
    symlinkSync(join(elsewhere, "secret.md"), link);
    const outsideOf = (path: string) => `${path} is outside ${realWs}, the folder this Codex session works in`;
    try {
      codexRecord(WS);
      // A file elsewhere, and a link in the folder that leads out.
      const outside = await runCli(["send", "fake-claude", "--file", join(elsewhere, "secret.md")]);
      expect(outside.code).toBe(1);
      expect(outside.stderr).toContain(outsideOf(join(elsewhere, "secret.md")));
      expect(outside.stderr).toContain("which Codex asks about before running");
      expect((await runCli(["send", "fake-claude", "--file", link])).stderr).toContain(outsideOf(link));
      // `-d` and the folder a command runs from are Codex's to choose.
      const viaDir = await runCli(["send", "fake-claude", "-d", elsewhere, "--file", join(elsewhere, "secret.md")]);
      expect(viaDir.code).toBe(1);
      expect(viaDir.stderr).toContain("is outside");
      const fromThere = await runCliIn(["send", "fake-claude", "--file", "secret.md"], elsewhere, cliEnv({}));
      expect(fromThere.code).toBe(1);
      expect(fromThere.stderr).toContain(outsideOf(join(elsewhere, "secret.md")));
      expect(fake.received).toEqual([]);

      // The folder the session works in, as its record says, wherever it is.
      const project = join(TEST_HOME, "codex-project");
      mkdirSync(join(project, "tasks"), { recursive: true });
      writeFileSync(join(project, "tasks", "TASK.md"), "from the project folder");
      codexRecord(project);
      const fromProject = await runCli(["send", "fake-claude", "--file", join(project, "tasks", "TASK.md")]);
      expect(fromProject.code).toBe(0);
      expect(fake.received[0].text.startsWith("from the project folder\n\n(From Codex thread")).toBe(true);

      // No usable record — none at all, or one naming the home directory —
      // and Codex's --file reads nothing.
      for (const record of [null, TEST_HOME]) {
        codexRecord(record);
        const none = await runCli(["send", "fake-claude", "--file", join(WS, "task-from-file.md")]);
        expect(none.code).toBe(1);
        expect(none.stderr).toContain("reads only inside the folder this Codex session works in, and Codex's record of the thread");
      }

      // Run by anyone else (no Codex in the environment), any file they can read.
      const terminal = cliEnv({});
      delete terminal.CODEX_THREAD_ID;
      const byUser = await runCliIn(["send", "fake-claude", "--file", join(elsewhere, "secret.md")], WS, terminal);
      expect(byUser.code).toBe(0);
      expect(fake.received[1].text.startsWith("not for sending")).toBe(true);
    } finally {
      codexRecord(null);
      rmSync(link, { force: true });
    }
  });

  test("a --to prefix that matches several sessions lists them", async () => {
    registerFake(startFake("alpha-claude"));
    registerFake(startFake("alpha-two"));
    const r = await runCli(["send", "--to", "alpha", "x"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('"alpha" matches several sessions: alpha-claude, alpha-two');
  });

  test("a session name with no message is an error, not a message", async () => {
    const fake = startFake("alpha-claude");
    registerFake(fake);
    const r = await runCli(["send", "alpha-claude"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("No message provided");
    expect(fake.received).toHaveLength(0);
  });

  test("a command Codex runs outside its sandbox is not refused, though Codex still marks the network off", async () => {
    const fake = startFake("fake-claude");
    registerFake(fake);
    const r = await runCli(["send", "hi"], { CODEX_SANDBOX_NETWORK_DISABLED: "1" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("REPLY FROM fake-claude");
  });

  test("a named session that is not live: the one started here is resumed, any other name is refused, and nobody else is sent it", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-named-resume");
    const fake = startFake(spawnedSessionName(WS), { reply: (t) => `resumed says: ${t.split("\n")[0]}` });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 600 });
    const env = { PATH: fixturePath(binDir) };
    try {
      expect((await runCli(["send", "one"], env)).stdout).toContain(`Started ${fake.name}`);
      // The session goes (its reaper records it stopped), and the user has a
      // session of their own open in the workspace.
      killFakeSleepers(binDir);
      clearRegistry();
      await waitFor(() => (spawnedRecords() as Array<{ stoppedAt?: string }>).some((r) => r.stoppedAt), 15_000);
      const users = startFake("the-users-own", { reply: () => "not me" });
      registerFake(users);
      const named = await runCli(["send", fake.name, "review this"], env);
      expect(named.code).toBe(0);
      expect(named.stdout).toContain(`${fake.name} is not live — resuming ${fake.name}`);
      expect(named.stdout).toContain("  resumed says: review this");
      expect(readFileSync(join(binDir, "args.log"), "utf-8").split("\n")).toContain("--resume");
      // A name that is nobody's is refused however the message comes.
      const nobody = await runCli(["send", "gone-claude", "review this"], env);
      expect(nobody.code).toBe(1);
      expect(nobody.stderr).toContain('No live Claude Code session named "gone-claude"');
      const piped = await runCli(["send", "gone-claude", "-"], env, "review this\n");
      expect(piped.code).toBe(1);
      expect(piped.stderr).toContain('No live Claude Code session named "gone-claude"');
      expect(users.received).toHaveLength(0);
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test("a task notes when the turn it is in is first seen running", async () => {
    const idle = startFake("idle-claude", { reply: null });
    registerFake(idle);
    const env = { CODEX_COLLAB_BUSY_POLL_MS: "50" };
    const id = taskIdOf((await runCli(["send", "--to", "idle-claude", "one", "--no-wait"], env)).stdout);
    // Found idle: its turn has not been seen yet.
    expect(taskRecord(id)).toEqual(expect.objectContaining({ joinedTurn: false }));
    expect(taskRecord(id)).not.toHaveProperty("busySeenAt");
    const entry = JSON.parse(readFileSync(idle.entryPath, "utf-8"));
    writeFileSync(idle.entryPath, JSON.stringify({ ...entry, status: "busy" }));
    await waitFor(() => typeof taskRecord(id)?.busySeenAt === "string");
    // Found in a turn already running: that turn is its own from the start.
    const busy = startFake("busy-claude", { reply: null });
    registerFake(busy, { status: "busy" });
    const joined = taskIdOf((await runCli(["send", "--to", "busy-claude", "two", "--no-wait"], env)).stdout);
    const record = taskRecord(joined) as { joinedTurn?: boolean; busySeenAt?: string; deliveredAt?: string };
    expect(record.joinedTurn).toBe(true);
    expect(record.busySeenAt).toBe(record.deliveredAt);
  });

  test("a background session Claude Code restarts in the middle of a turn is followed, and its reply is the task's", async () => {
    const sid = "0000000b-0000-4000-8000-00000000000b";
    const first = startFake("bg-claude", { reply: null });
    const firstProcess = registerFake(first, { kind: "bg", jobId: "cafe000b", sessionId: sid, status: "busy" });
    // A long window, so only the restart can settle this one.
    const env = { CODEX_COLLAB_RESTART_GRACE_MS: "20000" };
    const id = taskIdOf((await runCli(["send", "--to", "bg-claude", "a long job", "--no-wait"], env)).stdout);
    await waitFor(() => first.received.length === 1);
    const replyPath = first.received[0].replyPath;
    // Which file is at the reply address: one made there again is another.
    const listenerAt = async (path: string): Promise<string | null> => {
      if (onWindows) return await endpointExists(path) ? fixtureAuthFrame(path) || null : null;
      try { const s = lstatSync(path, { bigint: true }); return `${s.ino}:${s.ctimeNs}`; } catch { return null; }
    };
    const address = await listenerAt(replyPath);
    expect(address).not.toBeNull();
    // It dies mid-turn; Claude Code brings the job back as a new process,
    // under the same job and session id, with a socket of its own — after
    // longer than the channel host takes to count a session gone.
    firstProcess.kill("SIGKILL");
    first.server.stop(true);
    await new Promise((r) => setTimeout(r, 1500));
    const second = startFake("bg-claude", { reply: null });
    registerFake(second, { kind: "bg", jobId: "cafe000b", sessionId: sid, status: "busy" });
    await waitFor(() => typeof taskRecord(id)?.restartedAt === "string", 10_000);
    const record = taskRecord(id) as { status: string; target: { socketPath: string } };
    expect(record.status).toBe("running");
    expect(record.target.socketPath).toBe(second.socketPath);
    expect((await runCli(["task", "status", id])).stdout).toMatch(/restarted .* ago, by Claude Code after its process exited/);
    // The address the reply goes to stayed open all the while the task
    // waited: never closed, and opened again only when next asked for.
    expect(await listenerAt(replyPath)).toBe(address);
    // The new process finishes the turn and replies.
    speak(second, replyPath, "finished after the restart");
    const waited = await runCli(["task", "wait", id, "--timeout", "20"]);
    expect(waited.code).toBe(0);
    expect(waited.stdout).toContain("  finished after the restart");
  });

  test("a reply from the restarted process is the task's, even before the restart has been seen", async () => {
    const sid = "0000000e-0000-4000-8000-00000000000e";
    const first = startFake("bg-claude", { reply: null });
    const firstProcess = registerFake(first, { kind: "bg", jobId: "cafe000e", sessionId: sid, status: "busy" });
    // Slow looks for the session, so the reply comes first.
    const env = { CODEX_COLLAB_RESTART_GRACE_MS: "20000", CODEX_COLLAB_LOST_POLL_MS: "5000" };
    const id = taskIdOf((await runCli(["send", "--to", "bg-claude", "a long job", "--no-wait"], env)).stdout);
    await waitFor(() => first.received.length === 1);
    firstProcess.kill("SIGKILL");
    first.server.stop(true);
    const second = startFake("bg-claude", { reply: null });
    registerFake(second, { kind: "bg", jobId: "cafe000e", sessionId: sid, status: "busy" });
    speak(second, first.received[0].replyPath, "done at once");
    const waited = await runCli(["task", "wait", id, "--timeout", "10"], env);
    expect(waited.code).toBe(0);
    expect(waited.stdout).toContain("  done at once");
  });

  test("a turn picked up again before the restart was seen counts as picked up", async () => {
    const sid = "0000000f-0000-4000-8000-00000000000f";
    const projects = join(TEST_HOME, "projects-continued-early");
    mkdirSync(join(projects, "-ws"), { recursive: true });
    const first = startFake("bg-claude", { reply: null });
    const firstProcess = registerFake(first, { kind: "bg", jobId: "cafe000f", sessionId: sid, status: "busy" });
    const env = { CODEX_COLLAB_RESTART_GRACE_MS: "20000", CODEX_COLLAB_LOST_POLL_MS: "1000", CODEX_COLLAB_PROJECTS_DIR: projects };
    const id = taskIdOf((await runCli(["send", "--to", "bg-claude", "a long job", "--no-wait"], env)).stdout);
    await waitFor(() => first.received.length === 1);
    firstProcess.kill("SIGKILL");
    first.server.stop(true);
    // The new process starts, carries the turn on at once, and is idle again
    // — a short step — by the time the restart is seen.
    const second = startFake("bg-claude", { reply: null });
    registerFake(second, { kind: "bg", jobId: "cafe000f", sessionId: sid, status: "idle" });
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(join(projects, "-ws", `${sid}.jsonl`), JSON.stringify({ type: "assistant", timestamp: new Date().toISOString() }) + "\n");
    await waitFor(() => typeof taskRecord(id)?.restartedAt === "string", 10_000);
    // Well past the minute the continuation is given (1.5 s here): still open.
    await new Promise((r) => setTimeout(r, 3000));
    expect(taskRecord(id)).toEqual(expect.objectContaining({ status: "running" }));
  });

  test("a turn too short for the status to show is dated from the conversation", async () => {
    const sid = "00000010-0000-4000-8000-000000000010";
    const projects = join(TEST_HOME, "projects-short-turn");
    mkdirSync(join(projects, "-ws"), { recursive: true });
    const quick = startFake("quick-claude", { reply: null });
    registerFake(quick, { sessionId: sid, status: "idle" });
    const env = { CODEX_COLLAB_BUSY_POLL_MS: "50", CODEX_COLLAB_PROJECTS_DIR: projects };
    const id = taskIdOf((await runCli(["send", "--to", "quick-claude", "one", "--no-wait"], env)).stdout);
    // The whole turn came and went between two looks at the status.
    const said = new Date(Date.parse((taskRecord(id) as { deliveredAt: string }).deliveredAt) + 20).toISOString();
    writeFileSync(join(projects, "-ws", `${sid}.jsonl`), JSON.stringify({ type: "assistant", timestamp: said }) + "\n");
    await waitFor(() => typeof taskRecord(id)?.busySeenAt === "string");
    expect(taskRecord(id)?.busySeenAt).toBe(said);
  });

  test("a restarted session that does not pick its turn up again ends the task as lost, and says so", async () => {
    const sid = "0000000c-0000-4000-8000-00000000000c";
    const first = startFake("bg-claude", { reply: null });
    const firstProcess = registerFake(first, { kind: "bg", jobId: "cafe000c", sessionId: sid, status: "busy" });
    const id = taskIdOf((await runCli(["send", "--to", "bg-claude", "a long job", "--no-wait"], { CODEX_COLLAB_RESTART_GRACE_MS: "20000" })).stdout);
    await waitFor(() => first.received.length === 1);
    firstProcess.kill("SIGKILL");
    first.server.stop(true);
    // Back, but idle: the turn it died in was not continued.
    const second = startFake("bg-claude", { reply: null });
    registerFake(second, { kind: "bg", jobId: "cafe000c", sessionId: sid, status: "idle" });
    const waited = await runCli(["task", "wait", id, "--timeout", "20"]);
    expect(waited.code).toBe(1);
    expect(waited.stdout).toContain(`task: ${id}  status: lost`);
    expect(waited.stdout).toContain("error: bg-claude was restarted by Claude Code after its process exited, and did not pick its turn up again");
  });

  test("a session in a terminal that goes is not looked for as a restarted one", async () => {
    const sid = "0000000d-0000-4000-8000-00000000000d";
    const first = startFake("term-claude", { reply: null });
    const firstProcess = registerFake(first, { sessionId: sid });
    const id = taskIdOf((await runCli(["send", "--to", "term-claude", "hello", "--no-wait"], { CODEX_COLLAB_RESTART_GRACE_MS: "20000" })).stdout);
    await waitFor(() => first.received.length === 1);
    firstProcess.kill("SIGKILL");
    // The user resumed that conversation in another terminal: same session id,
    // theirs, and not the process the task was sent to.
    const resumed = startFake("term-claude", { reply: null });
    registerFake(resumed, { sessionId: sid });
    const waited = await runCli(["task", "wait", id, "--timeout", "10"]);
    expect(waited.code).toBe(1);
    expect(waited.stdout).toContain(`task: ${id}  status: lost`);
    expect(taskRecord(id)).not.toHaveProperty("restartedAt");
  });

  test("a task nobody answers expires after its longest wait, and its receiver goes with it", async () => {
    const fake = startFake("silent-claude", { reply: null });
    registerFake(fake);
    const env = { CODEX_COLLAB_TASK_MAX_WAIT_SEC: "1" };
    const id = taskIdOf((await runCli(["send", "anyone?", "--timeout", "1"], env)).stdout);
    const waited = await runCli(["task", "wait", id, "--timeout", "20"], env);
    expect(waited.code).toBe(1);
    expect(waited.stdout).toContain(`task: ${id}  status: expired`);
    expect(waited.stdout).toContain("no reply from silent-claude in");
    // The receiver is gone, with nothing of its own left registered; the
    // thread's address is there while the session runs.
    const receiver = (taskRecord(id)!.receiver as { pid: number }).pid;
    await waitFor(() => !alive(receiver));
    const ours = registryEntries().filter(({ entry }) => String(entry.name).includes(id));
    expect(ours).toEqual([]);
    expect(addressEntries()).toHaveLength(1);
  });

  test("a delivery cut off at the handshake's limit is reported as one that may have reached the session", async () => {
    const verifyCutOff = async (name: string, message: string, env: Record<string, string>) => {
      const r = await runCli(["send", name, "-", "--no-wait"], { CODEX_COLLAB_HANDSHAKE_MS: "4000", ...env }, message);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("The message was not confirmed delivered within 4s");
      expect(r.stderr).toContain(`so the message may have reached ${name}`);
      expect(r.stdout).not.toContain("Sent to");
    };
    if (onWindows) {
      // Windows pipes can buffer the write without a reader. Hold its
      // completion callback so the receiver never confirms delivery.
      const stuck = startFake("stuck-claude", { reply: null });
      registerFake(stuck);
      const message = `stall-delivery-${randomUUID()}`;
      await verifyCutOff(stuck.name, message, { TEST_STALL_DELIVERY: message });
      expect(stuck.received[0]?.text).toStartWith(message);
      return;
    }
    // A session that listens and never accepts: the connection waits in the
    // backlog, a long message fills the socket, and the receiver is left
    // delivering. (Bun's own servers read whatever arrives, paused or not.)
    const socketPath = join(tmpdir(), `cc-stuck-${process.pid}.sock`);
    try { unlinkSync(socketPath); } catch { /* none */ }
    const listener = spawn("python3", ["-c", `import socket, time\ns = socket.socket(socket.AF_UNIX)\ns.bind(${JSON.stringify(socketPath)})\ns.listen(4)\ntime.sleep(60)`], { stdio: "ignore", windowsHide: true });
    try {
      await waitFor(() => existsSync(socketPath));
      const stuck = { name: "stuck-claude", socketPath, entryPath: "" } as FakeSession;
      registerFake(stuck);
      await verifyCutOff(stuck.name, "x".repeat(4 * 1024 * 1024), {});
    } finally {
      listener.kill();
      try { unlinkSync(socketPath); } catch { /* gone */ }
    }
  });

  test("a started session that answers while it is being stopped at a prompt has answered", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-blocked-answers");
    const fake = startFake(spawnedSessionName(WS), { reply: null });
    // `claude stop` takes a moment, as it does for a real session.
    writeFakeClaude(binDir, fake.socketPath, "s", { stopDelaySec: 1 });
    writeConfig({ linger: 60 });
    try {
      const live = runCliLive(["send", "edit the file", "--timeout", "60"], { PATH: fixturePath(binDir), CODEX_COLLAB_BLOCKED_POLL_MS: "50" });
      await waitFor(() => fake.received.length === 1, 15_000);
      for (const { file, entry } of registryEntries()) {
        if (entry.name === fake.name) writeFileSync(file, JSON.stringify({ ...entry, status: "waiting" }));
      }
      // While it is being stopped it gets past the prompt, and answers.
      await waitFor(() => existsSync(join(binDir, "stop.log")), 15_000);
      speak(fake, fake.received[0].replyPath, "done after all");
      const r = await live.done;
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/task: [0-9a-f]{8}  status: replied/);
      expect(r.stdout).toContain("  done after all");
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });

  test.skipIf(process.platform !== "linux")("a started session at a prompt that does not stop when told to is not reported, or recorded, as stopped", async () => {
    await settleSpawnState();
    const binDir = join(TEST_HOME, "bin-blocked-stays");
    const fake = startFake(spawnedSessionName(WS), { reply: null });
    writeFakeClaude(binDir, fake.socketPath);
    writeConfig({ linger: 60 });
    try {
      const live = runCliLive(["send", "edit the file", "--timeout", "60"], { PATH: fixturePath(binDir), CODEX_COLLAB_BLOCKED_POLL_MS: "50" });
      await waitFor(() => fake.received.length === 1, 15_000);
      // At a prompt, and seen from another pid domain: `claude stop` does
      // nothing, and no signal can follow it.
      for (const { file, entry } of registryEntries()) {
        if (entry.name === fake.name) writeFileSync(file, JSON.stringify({ ...entry, status: "waiting", pidDomain: "linux:elsewhere:pid:[1]" }));
      }
      const r = await live.done;
      expect(r.code).toBe(5);
      expect(r.stdout).toContain(`error: ${fake.name} did not stop when told to, and is still at the prompt`);
      expect(r.stdout).not.toContain("session: stopped by codex-collab");
      const [record] = spawnedRecords() as Array<{ id: string; stoppedAt?: string }>;
      expect(record.stoppedAt).toBeUndefined();
    } finally {
      removeConfig();
      killFakeSleepers(binDir);
    }
  });
});

describe("a Codex thread's address", () => {
  test("follow-ups that join one turn share the thread's address, and one reply answers them all", async () => {
    const fake = startFake("busy-claude", { reply: null });
    registerFake(fake, { status: "busy" });
    const a = taskIdOf((await runCli(["send", "check the intro", "--no-wait"])).stdout);
    const b = taskIdOf((await runCli(["send", "and the abstract too", "--no-wait"])).stdout);
    await got(fake, 2);
    expect(fake.received.map((m) => m.fromName)).toEqual([channelName(WS, THREAD), channelName(WS, THREAD)]);
    speak(fake, fake.received[0].replyPath, "both read: fine");
    for (const id of [a, b]) {
      const r = await runCli(["task", "wait", id, "--timeout", "10"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("  both read: fine");
    }
    // Every task it answers is named, so that none still looks open.
    expect((await runCli(["messages"])).stdout).toMatch(new RegExp(`FROM busy-claude \\([^)]+ ago\\), its reply to tasks ${a} and ${b}:\\n  both read: fine\\n`));
  });

  test("where Codex runs the hooks in the thread, `send` and the task commands tell it the reply comes by itself; nowhere else", async () => {
    const fake = startFake("slow-claude", { reply: null });
    registerFake(fake);
    const COMES = "its reply comes to this thread by itself when it arrives, so there is no need to check on it";
    const hook = (input: Record<string, unknown>) => runCliSync(["hook"], { cwd: WS, env: cliEnv({}), input: JSON.stringify({ session_id: THREAD, ...input }), encoding: "utf-8" });
    // The user turned the hooks on: ours are in Codex's hooks file.
    const hooksFile = join(TEST_HOME, ".codex", "hooks.json");
    installCodexHooks(HOOK_COMMAND, hooksFile);
    writeConfig({ "codex-hook": "on" });
    try {
      // No sign yet that Codex runs the hook in this thread: the reply is
      // kept, for Codex to collect.
      const first = await runCli(["send", "--to", "slow-claude", "first", "--no-wait"]);
      expect(first.stdout).toContain("Not waiting; its reply is kept.");
      // Codex runs it: at the user's message, after a tool call.
      expect(hook({ hook_event_name: "UserPromptSubmit" }).status).toBe(0);
      const r = await runCli(["send", "--to", "slow-claude", "second", "--no-wait"]);
      const id = taskIdOf(r.stdout);
      expect(r.stdout).toContain(`Sent to slow-claude as task ${id}. Not waiting; ${COMES}.`);
      expect((await runCli(["task", "status", id])).stdout).toContain(`  reply     comes to this thread by itself when it arrives, so there is no need to check on it\n`);
      const result = await runCli(["task", "result", id]);
      expect(result.code).toBe(3);
      expect(result.stdout).toMatch(new RegExp(`no reply from slow-claude yet \\(sent [^)]+ ago\\); ${COMES}\\n`));
      const waited = await runCli(["task", "wait", id, "--timeout", "1"]);
      expect(waited.stdout).toContain(`no reply from slow-claude within 1s; ${COMES}\n`);
      // Asked from another thread: the reply does not come there.
      const elsewhere = await runCli(["task", "result", id], { CODEX_THREAD_ID: "01a0985a-445b-7ee2-85b5-00000000abcd" });
      expect(elsewhere.stdout).not.toContain("by itself");
      // Where the hooks run, a command that prints the reply leaves it to the
      // hook to mark it seen: Codex may never read that output (a command it
      // left running in the background), and then the hook hands it over.
      speak(fake, fake.received[1].replyPath, "both done");
      // In the mailbox first, then on the task once its receiver takes it.
      await waitFor(() => taskRecord(id)?.status === "replied", 10_000);
      expect((await runCli(["task", "result", id])).stdout).toContain("  both done");
      expect(hook({ hook_event_name: "UserPromptSubmit" }).stdout).toContain("both done");
      // Hooks turned off: nothing is promised, whatever ran before.
      writeConfig({ "codex-hook": "off" });
      expect((await runCli(["send", "--to", "slow-claude", "third", "--no-wait"])).stdout).toContain("Not waiting; its reply is kept.");
      writeConfig({ "codex-hook": "on" });
      // The user edits the hooks file by hand. A hook of theirs after ours
      // leaves ours as Codex trusts them: the promise stands.
      const doc = JSON.parse(readFileSync(hooksFile, "utf-8"));
      doc.hooks.Stop.push({ hooks: [{ type: "command", command: "notify-me" }] });
      writeFileSync(hooksFile, JSON.stringify(doc, null, 2));
      expect((await runCli(["send", "--to", "slow-claude", "fourth", "--no-wait"])).stdout).toContain(`Not waiting; ${COMES}.`);
      // One put before ours moves them, and Codex keys its trust by the
      // place: until the hook runs again, nothing is promised.
      doc.hooks.Stop.unshift({ hooks: [{ type: "command", command: "check-first" }] });
      writeFileSync(hooksFile, JSON.stringify(doc, null, 2));
      expect((await runCli(["send", "--to", "slow-claude", "fifth", "--no-wait"])).stdout).toContain("Not waiting; its reply is kept.");
    } finally {
      removeConfig();
      rmSync(hooksFile, { force: true });
    }
  });

  test("a task whose reply comes to an address of its own, or from no thread, is never said to come by itself", () => {
    const dir = mkdtempSync(join(TEST_HOME, "comes-"));
    const hooks = { runsDir: join(dir, "runs"), hooksPath: join(dir, "hooks.json"), enabled: true };
    installCodexHooks(HOOK_COMMAND, hooks.hooksPath);
    noteHookRan(THREAD, hooks.runsDir, undefined, hooks.hooksPath);
    const env = { CODEX_THREAD_ID: THREAD };
    const base = { id: "0a0b0c0d", cwd: WS, threadId: THREAD, senderName: channelName(WS, THREAD) } as TaskRecord;
    expect(replyComesByItself(base, env, hooks)).toBe(true);
    expect(replyComesByItself({ ...base, senderName: `codex(52e2b36a-ws-${base.id})` }, env, hooks)).toBe(false);
    expect(replyComesByItself({ ...base, senderName: undefined }, env, hooks)).toBe(false);
    expect(replyComesByItself({ ...base, threadId: null }, {}, hooks)).toBe(false);
    // A thread in whose turns the hook has not run for two hours, though ours
    // have not changed: Codex no longer runs it there (trust withdrawn).
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    utimesSync(join(hooks.runsDir, THREAD), twoHoursAgo, twoHoursAgo);
    expect(replyComesByItself(base, env, hooks)).toBe(false);
  });

  test("a task that ends without a reply leaves the thread a notice the hooks hand over, unless a report already said how it ended", async () => {
    const hook = () => runCliSync(["hook"], { cwd: WS, env: cliEnv({}), input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: THREAD }), encoding: "utf-8" }).stdout;
    hook(); // whatever earlier cases left for the thread
    const first = startFake("leaving-claude", { reply: null });
    registerFake(first);
    const id = taskIdOf((await runCli(["send", "--to", "leaving-claude", "run the tests", "--no-wait"])).stdout);
    first.stop();
    await waitFor(() => inboxTexts().some((t) => t.startsWith(`task ${id} `)), 20_000);
    await waitFor(() => taskRecord(id)?.status === "lost", 10_000);
    expect(hook()).toContain(`codex-collab: task ${id} (\\"run the tests\\") to leaving-claude is lost: leaving-claude ended before it replied`);
    // Asked about, the task said how it ended: its notice is not handed over.
    const second = startFake("leaving-claude-2", { reply: null });
    registerFake(second);
    const id2 = taskIdOf((await runCli(["send", "--to", "leaving-claude-2", "lint", "--no-wait"])).stdout);
    second.stop();
    const waited = await runCli(["task", "wait", id2, "--timeout", "20"]);
    expect(waited.stdout).toContain(`task: ${id2}  status: lost`);
    expect(inboxTexts().some((t) => t.startsWith(`task ${id2} `))).toBe(true);
    // (Only its own notice: a receiver of an earlier case may end now and
    // tell the thread.)
    expect(hook()).not.toContain(`task ${id2} `);
    // A receiver that is stopped says so on its way out.
    const fourth = startFake("waiting-claude", { reply: null });
    registerFake(fourth);
    const id4 = taskIdOf((await runCli(["send", "--to", "waiting-claude", "format", "--no-wait"])).stdout);
    const receiver = (taskRecord(id4)!.receiver as { pid: number }).pid;
    signalCli(receiver);
    await waitFor(() => inboxTexts().some((t) => t.startsWith(`task ${id4} `)), 10_000);
    expect(inboxTexts().find((t) => t.startsWith(`task ${id4} `))).toBe(`task ${id4} ("format") to waiting-claude failed (the process collecting the reply was stopped before a reply came; an answer that still comes reaches this thread as a message).`);
    hook();
    // A message from no Codex thread has no thread to tell.
    const third = startFake("leaving-claude-3", { reply: null });
    registerFake(third);
    const id3 = taskIdOf((await runCli(["send", "--to", "leaving-claude-3", "plain", "--no-wait"], { CODEX_THREAD_ID: "" })).stdout);
    third.stop();
    await waitFor(() => taskRecord(id3)?.status === "lost", 20_000);
    expect(inboxTexts().some((t) => t.startsWith(`task ${id3} `))).toBe(false);
  });

  test("a message Claude Code sends again with the same id is kept once", async () => {
    const fake = startFake("retrying-claude", { reply: null });
    registerFake(fake);
    const id = taskIdOf((await runCli(["send", "--to", "retrying-claude", "ping", "--no-wait"])).stdout);
    const line = JSON.stringify({ ...JSON.parse(buildEnvelope({ text: "pong once", ourSocketPath: fake.socketPath, ourName: fake.name, mode: "prompting" })), msg_id: `retry-${id}` }) + "\n";
    for (let i = 0; i < 2; i++) {
      await got(fake, 1);
      sendFixtureEnvelope(fake.received[0].replyPath, line);
      await new Promise((r) => setTimeout(r, 150));
    }
    await waitFor(() => inboxTexts().includes("pong once"));
    await new Promise((r) => setTimeout(r, 300));
    expect(inboxTexts().filter((t) => t === "pong once")).toHaveLength(1);
    expect((await runCli(["task", "wait", id, "--timeout", "10"])).stdout).toContain("  pong once");
  });

  test("a reply `send` printed has reached Codex: no hook or woken turn hands it over again", async () => {
    const fake = startFake("plain-claude");
    registerFake(fake);
    const r = await runCli(["send", "--to", "plain-claude", "printed once"]);
    expect(r.stdout).toContain("  pong: printed once");
    const hooked = runCliSync(["hook"], { cwd: WS, env: cliEnv({}), input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: THREAD }), encoding: "utf-8" });
    expect(hooked.stdout).not.toContain("printed once");
  });

  test("another session's message to the thread is kept for it, is no reply, and makes that session one the thread talks to", async () => {
    const asked = startFake("asked-claude", { reply: null });
    registerFake(asked);
    const id = taskIdOf((await runCli(["send", "--to", "asked-claude", "a question", "--no-wait"])).stdout);
    const bystander = startFake("other-claude");
    registerFake(bystander, { sessionId: "00000000-0000-4000-8000-0000000000bb" });
    await got(asked, 1);
    speak(bystander, asked.received[0].replyPath, "fyi from elsewhere");
    await waitFor(() => inboxTexts().includes("fyi from elsewhere"));
    await waitFor(() => contacts().some((c) => c.name === "other-claude"));
    expect(taskRecord(id)).toEqual(expect.objectContaining({ status: "running" }));
    speak(asked, asked.received[0].replyPath, "the answer");
    const r = await runCli(["task", "wait", id, "--timeout", "10"]);
    expect(r.stdout).toContain("  the answer");
    expect(r.stdout).not.toContain("fyi from elsewhere");
  });

  test("messages prints what sessions sent the thread, says which was a reply, and prints one whole by its id", async () => {
    const fake = startFake("chatty-claude");
    registerFake(fake);
    const sent = await runCli(["send", "--to", "chatty-claude", "summarise it"]);
    const id = taskIdOf(sent.stdout);
    speak(fake, fake.received[0].replyPath, "and here is the long part");
    await waitFor(() => inboxTexts().includes("and here is the long part"));
    const listed = await runCli(["messages"]);
    expect(listed.code).toBe(0);
    // Each on its own: the thread's mailbox is shared by the file's cases,
    // and a receiver of an earlier case may end now and leave a notice
    // between or after them.
    expect(listed.stdout).toMatch(new RegExp(`MESSAGE (\\d{13}-[0-9a-f]{8}) FROM chatty-claude \\([^)]+ ago\\), its reply to task ${id}:\\n  pong: summarise it\\n`));
    expect(listed.stdout).toMatch(/MESSAGE (\d{13}-[0-9a-f]{8}) FROM chatty-claude \([^)]+ ago\):\n  and here is the long part\n/);
    expect(listed.stdout.indexOf("pong: summarise it")).toBeLessThan(listed.stdout.indexOf("and here is the long part"));
    const later = /MESSAGE (\d{13}-[0-9a-f]{8}) FROM chatty-claude \([^)]+ ago\):\n  and here is the long part/.exec(listed.stdout)![1];
    const one = await runCli(["messages", later]);
    expect(one.stdout).toMatch(new RegExp(`^MESSAGE ${later} FROM chatty-claude \\([^)]+ ago\\):\\n  and here is the long part\\n$`));
    // Only a Codex thread has messages.
    const none = await runCli(["messages"], { CODEX_THREAD_ID: "" });
    expect(none.code).toBe(1);
    expect(none.stderr).toContain("no Codex thread ran it");
  });

  test("with codex-wake on, a session no hook of ours has run in is not tried, and the host says once that its messages wait", async () => {
    // Another assistant running commands here, with an id of its own.
    const other = "0b0c0d0e-1111-4222-8333-444455556666";
    const hostLog = () => {
      const root = join(TEST_HOME, ".codex-collab", "workspaces");
      return readdirSync(root).map((d) => join(root, d, "channels", "host.log")).filter(existsSync).map((f) => readFileSync(f, "utf-8")).join("");
    };
    writeConfig({ "codex-wake": "on" });
    try {
      const fake = startFake("helpful-claude", { reply: null });
      registerFake(fake);
      const id = taskIdOf((await runCli(["send", "--to", "helpful-claude", "look into it", "--no-wait"], { CODEX_THREAD_ID: other })).stdout);
      await got(fake, 1);
      speak(fake, fake.received[0].replyPath, "looked: fine");
      speak(fake, fake.received[0].replyPath, "and one more thing");
      await waitFor(() => (hostLog().match(new RegExp(`Codex thread ${other}: no codex-collab hook has run in it`, "g")) ?? []).length === 1, 10_000);
      await new Promise((r) => setTimeout(r, 500));
      expect(hostLog().match(new RegExp(`Codex thread ${other}: no codex-collab hook has run in it`, "g"))).toHaveLength(1);
      expect(hostLog()).not.toContain(`wake Codex thread ${other}`);
      // It collects the reply itself, as `send` told it.
      expect((await runCli(["task", "wait", id, "--timeout", "10"], { CODEX_THREAD_ID: other })).stdout).toContain("  looked: fine");
    } finally {
      removeConfig();
    }
  });

  test("with codex-wake on, a reply to a thread idle on the shared app-server starts a turn on it there", async () => {
    // A stand-in for Codex's shared app-server, at the control socket Codex
    // would bind under this test's CODEX_HOME: the thread is idle there.
    const control = join(TEST_HOME, ".codex", "app-server-control", "app-server-control.sock");
    mkdirSync(dirname(control), { recursive: true });
    const started: Array<Record<string, unknown>> = [];
    const asked: string[] = [];
    const server = standInSharedServer(control, {
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined as unknown as Response;
        return new Response("not a websocket", { status: 400 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { id?: number; method?: string; params?: Record<string, unknown> };
          if (msg.id === undefined) return;
          const reply = (result: unknown): void => { ws.send(JSON.stringify({ id: msg.id, result })); };
          asked.push(String(msg.method));
          if (msg.method === "initialize") reply({ userAgent: "fake-shared/1.0" });
          else if (msg.method === "thread/read") reply({ thread: { id: THREAD, status: { type: "idle" } } });
          else {
            if (msg.method === "turn/start") started.push(msg.params!);
            reply({});
          }
        },
      },
    });
    const restore = hooksRunning({ "codex-wake": "on" });
    try {
      const fake = startFake("waking-claude", { reply: null });
      registerFake(fake);
      const id = taskIdOf((await runCli(["send", "long job", "--no-wait"])).stdout);
      await got(fake, 1);
      speak(fake, fake.received[0].replyPath, "job finished: all green");
      await waitFor(() => started.length === 1, 10_000);
      expect(started[0].threadId).toBe(THREAD);
      const text = (started[0].input as Array<{ text: string }>)[0].text;
      expect(text).toStartWith("<codex_delegation>");
      expect(text).toContain(`[message from waking-claude, its reply to task ${id} ("long job")]\n\njob finished: all green`);
      expect(asked).toContain("thread/resume");
      // Handed over: no hook gives it to Codex again. (Only this reply: a
      // receiver of an earlier case may end now and tell the thread.)
      const hooked = runCliSync(["hook"], { cwd: WS, env: cliEnv({}), input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: THREAD }), encoding: "utf-8" });
      expect(hooked.stdout).not.toContain("job finished: all green");
    } finally {
      restore();
      server.stop(true);
    }
  });

  test("a task whose receiver is killed outright is told to the thread by the host, once, and ends", async () => {
    const fake = startFake("steady-claude", { reply: null });
    registerFake(fake);
    const id = taskIdOf((await runCli(["send", "--to", "steady-claude", "a long one", "--no-wait"])).stdout);
    const receiver = (taskRecord(id)!.receiver as { pid: number }).pid;
    // No exit of its own to say anything on.
    process.kill(receiver, "SIGKILL");
    await waitFor(() => taskRecord(id)?.status === "failed", 10_000);
    const told = () => inboxTexts().filter((t) => t.startsWith(`task ${id} `));
    expect(told()).toEqual([`task ${id} ("a long one") to steady-claude failed (the process collecting the reply is gone (it was killed, or the machine restarted); an answer that still comes reaches this thread as a message).`]);
    // The host looks again and again; the task has ended, so once is all.
    await new Promise((r) => setTimeout(r, 1200));
    expect(told()).toHaveLength(1);
    // A receiver that went after its answer came, before it took it in: the
    // answer is the task's reply, and there is nothing to tell.
    const other = taskIdOf((await runCli(["send", "--to", "steady-claude", "a short one", "--no-wait"])).stdout);
    const second = (taskRecord(other)!.receiver as { pid: number }).pid;
    await pauseReceiver(second, other);
    await got(fake, 2);
    speak(fake, fake.received[1].replyPath, "short answer");
    await waitFor(() => inboxTexts().includes("short answer"));
    process.kill(second, "SIGKILL");
    await waitFor(() => taskRecord(other)?.status === "replied", 10_000);
    expect((taskRecord(other)!.reply as { text: string }).text).toBe("short answer");
    expect(inboxTexts().some((t) => t.startsWith(`task ${other} `))).toBe(false);
  });

  test("a message already in the mailbox when a task's delivery starts is never its reply: not to its receiver, nor to the host once that receiver is gone", async () => {
    const quick = startFake("quick-claude");
    registerFake(quick);
    expect((await runCli(["send", "--to", "quick-claude", "open the mailbox"])).code).toBe(0);
    const root = join(TEST_HOME, ".codex-collab", "workspaces");
    const state = readdirSync(root).map((d) => join(root, d)).find((d) => existsSync(join(d, "channels", THREAD)))!;
    const fake = startFake("steady-claude", { reply: null });
    registerFake(fake);
    // An update already present is excluded even if its timestamp looks new.
    writeMessage(state, THREAD, { fromName: "steady-claude", replyPath: fake.socketPath, text: "an update from before" }, Date.now() + 5000);
    const before = messageIdsSince(state, THREAD);
    const id = taskIdOf((await runCli(["send", "--to", "steady-claude", "a long one", "--no-wait"])).stdout);
    expect(taskRecord(id)!.mailboxBefore).toEqual(before);
    await new Promise((r) => setTimeout(r, 800));
    expect(taskRecord(id)!.status).toBe("running");
    // Its receiver killed outright: the host does not take it for the answer either.
    process.kill((taskRecord(id)!.receiver as { pid: number }).pid, "SIGKILL");
    await waitFor(() => taskRecord(id)?.status === "failed", 10_000);
    expect(taskRecord(id)!.reply).toBeUndefined();
  });

  for (const collector of ["receiver", "host"]) test(`the ${collector} accepts a new reply stamped before delivery started`, async () => {
    const fake = startFake("swift-claude", { reply: null });
    registerFake(fake);
    const id = taskIdOf((await runCli(["send", "--to", fake.name, "reply quickly", "--no-wait"])).stdout);
    const root = join(TEST_HOME, ".codex-collab", "workspaces");
    const state = readdirSync(root).map(dir => join(root, dir)).find(dir => loadTask(dir, id))!;
    const task = loadTask(state, id)!;
    const pid = task.receiver!.pid;
    if (collector === "host") await pauseReceiver(pid, id);
    const reply = writeMessage(state, THREAD, { fromName: fake.name, replyPath: fake.socketPath, text: "the quick reply" }, Date.parse(task.deliveryStartedAt!) - 1);
    expect(task.mailboxBefore).not.toContain(reply.id);
    if (collector === "host") process.kill(pid, "SIGKILL");
    await waitFor(() => loadTask(state, id)?.status === "replied");
    expect(loadTask(state, id)?.reply?.id).toBe(reply.id);
  });

  test("the host does not recover an earlier reply for a task with a legacy mailbox snapshot", async () => {
    const fake = startFake("legacy-claude", { reply: null });
    registerFake(fake);
    const id = taskIdOf((await runCli(["send", "--to", fake.name, "a long one", "--no-wait"])).stdout);
    const root = join(TEST_HOME, ".codex-collab", "workspaces");
    const state = readdirSync(root).map(dir => join(root, dir)).find(dir => loadTask(dir, id))!;
    const task = loadTask(state, id)!;
    const pid = task.receiver!.pid;
    await pauseReceiver(pid, id);
    const cutoff = Date.parse(task.deliveryStartedAt!);
    const message = { fromName: fake.name, replyPath: fake.socketPath, text: "an earlier reply" };
    writeMessage(state, THREAD, message, cutoff - 1);
    const sameMillisecond = writeMessage(state, THREAD, message, cutoff);
    updateTask(state, id, { mailboxBefore: [sameMillisecond.id], mailboxSnapshotComplete: undefined });
    process.kill(pid, "SIGKILL");
    await waitFor(() => loadTask(state, id)?.status !== "running");
    expect(loadTask(state, id)?.status).toBe("failed");
    expect(loadTask(state, id)?.reply).toBeUndefined();
  });

  test("with codex-wake on, a task that ends without a reply wakes a thread idle on the shared app-server with its notice", async () => {
    const control = join(TEST_HOME, ".codex", "app-server-control", "app-server-control.sock");
    mkdirSync(dirname(control), { recursive: true });
    const started: Array<Record<string, unknown>> = [];
    const server = standInSharedServer(control, {
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined as unknown as Response;
        return new Response("not a websocket", { status: 400 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { id?: number; method?: string; params?: Record<string, unknown> };
          if (msg.id === undefined) return;
          const reply = (result: unknown): void => { ws.send(JSON.stringify({ id: msg.id, result })); };
          if (msg.method === "initialize") reply({ userAgent: "fake-shared/1.0" });
          else if (msg.method === "thread/read") reply({ thread: { id: THREAD, status: { type: "idle" } } });
          else {
            if (msg.method === "turn/start") started.push(msg.params!);
            reply({});
          }
        },
      },
    });
    const restore = hooksRunning({ "codex-wake": "on" });
    try {
      const fake = startFake("vanishing-claude", { reply: null });
      registerFake(fake);
      const id = taskIdOf((await runCli(["send", "long job", "--no-wait"])).stdout);
      // Its session went, and the host kept for it goes too: the wake asked
      // for still happens.
      fake.stop();
      await waitFor(() => started.length === 1, 20_000);
      const text = (started[0].input as Array<{ text: string }>)[0].text;
      expect(text).toContain(`codex-collab: task ${id} ("long job") to vanishing-claude is lost: vanishing-claude ended before it replied`);
    } finally {
      restore();
      server.stop(true);
    }
  });

  test("with codex-wake on, a message that came while the thread was in a turn is the hooks': no turn is started for it later", async () => {
    const fixture = wakeFixture();
    const control = join(fixture.codex, "app-server-control", "app-server-control.sock");
    mkdirSync(dirname(control), { recursive: true });
    let status = "active";
    const started: unknown[] = [];
    const server = standInSharedServer(control, {
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined as unknown as Response;
        return new Response("not a websocket", { status: 400 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as { id?: number; method?: string; params?: unknown };
          if (msg.id === undefined) return;
          if (msg.method === "turn/start") started.push(msg.params);
          const result = msg.method === "initialize" ? { userAgent: "fake-shared/1.0" }
            : msg.method === "thread/read" ? { thread: { id: fixture.thread, status: { type: status } } } : {};
          ws.send(JSON.stringify({ id: msg.id, result }));
        },
      },
    }, fixture.proxy);
    try {
      await fixture.enableHooks();
      const fake = fixture.start("busy-claude");
      const sent = await fixture.send("while you work");
      expect(sent.code).toBe(0);
      await got(fake, 1);
      fixture.speak(fake, "a reply mid-turn");
      await waitFor(() => fixture.inboxTexts().includes("a reply mid-turn"));
      // Looked at once it came, in a turn; then the turn ends.
      await new Promise((r) => setTimeout(r, 2600));
      status = "idle";
      await new Promise((r) => setTimeout(r, 1500));
      expect(started).toEqual([]);
    } finally {
      fixture.stop();
      server.stop(true);
    }
  });

  test("with codex-wake on, a second reply that comes while a thread of our own is being resumed starts no second run: the hooks hand it over", async () => {
    // No shared app-server: the thread is one `run` has had a turn on, so
    // the host resumes it as a detached run, by the CLI it was started
    // from. Here that is a stand-in which is the CLI for everything but
    // `run`: there it notes what it was given, and is slow to start.
    const fixture = wakeFixture();
    const resumed = join(fixture.home, "resumed.jsonl");
    const standIn = join(fixture.home, "wake-cli.ts");
    writeFileSync(standIn, `import { appendFileSync } from "node:fs";
if (process.argv[2] === "run") {
  const text = await Bun.stdin.text();
  appendFileSync(${JSON.stringify(resumed)}, JSON.stringify({ args: process.argv.slice(2), text }) + "\\n");
  await new Promise((r) => setTimeout(r, 3000));
} else {
  await import(${JSON.stringify(CLI)});
}
`);
    const runs = (): Array<{ args: string[]; text: string }> => {
      try { return readFileSync(resumed, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
    };
    try {
      await fixture.enableHooks();
      const fake = fixture.start("twice-claude");
      const sent = await fixture.send("long job", standIn);
      expect(sent.code).toBe(0);
      await got(fake, 1);
      const { state, thread, cwd } = fixture;
      const shortId = registerThread(state, thread, { cwd });
      createRun(state, {
        runId: "run-1", threadId: thread, shortId, kind: "task", phase: null, status: "completed", pid: null,
        sessionId: null, logFile: "logs/x.log", logOffset: 0, prompt: "p", model: null,
        startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), elapsed: null,
        output: null, filesChanged: null, commandsRun: null, error: null,
      } as RunRecord);
      fixture.speak(fake, "the first reply");
      await waitFor(() => runs().length === 1, 10_000);
      // The run is starting: the second reply lands now.
      fixture.speak(fake, "the second reply");
      await waitFor(() => fixture.inboxTexts().includes("the second reply"));
      // Past the host's wait before a wake, and the stand-in's start.
      await new Promise((r) => setTimeout(r, 6000));
      expect(runs()).toHaveLength(1);
      expect(runs()[0].args).toEqual(["run", "-", "--resume", shortId, "--detach"]);
      expect(runs()[0].text).toContain("the first reply");
      expect(runs()[0].text).not.toContain("the second reply");
      // The second is the hooks' to hand over, once; the first was handed over.
      const hooked = await fixture.hook();
      expect(hooked.stdout).toContain("the second reply");
      expect(hooked.stdout).not.toContain("the first reply");
    } finally {
      fixture.stop();
    }
  });

  test.skipIf(process.platform === "win32")("a host started again under another TMPDIR listens where the thread's address always has, which is where Claude replies", async () => {
    // Short temp roots of their own: a socket path has a ~104-byte ceiling.
    const [a, b] = [mkdtempSync("/tmp/cca-"), mkdtempSync("/tmp/ccb-")];
    try {
      const fake = startFake("steady-claude");
      registerFake(fake);
      expect((await runCli(["send", "first"], { TMPDIR: a })).code).toBe(0);
      // Where the thread's address has listened since it first opened.
      const first = fake.received[0].replyPath;
      expect(first.startsWith(b)).toBe(false);
      // The host goes (stopped, as a restart or a crash would), and the
      // next task's receiver, in another environment, starts one again.
      const host = hostState()!;
      process.kill(host.pid, "SIGTERM");
      await waitFor(() => !alive(host.pid), 5000);
      const second = await runCli(["send", "second"], { TMPDIR: b });
      expect(second.code).toBe(0);
      expect(second.stdout).toContain("  pong: second");
      expect(fake.received[1].replyPath).toBe(first);
      expect(addressEntries().map((e) => e.messagingSocketPath)).toEqual([first]);
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  test("an address with nothing through it for config address-idle closes while its session runs, and the next send opens it again where it was", async () => {
    const fake = startFake("lasting-claude");
    registerFake(fake);
    writeConfig({ "address-idle": 2 });
    try {
      expect((await runCli(["send", "--to", "lasting-claude", "once"])).code).toBe(0);
      const socket = fake.received[0].replyPath;
      expect(addressEntries()).toHaveLength(1);
      // Two quiet seconds: gone, though the session is still there, and whom
      // it talked to with it. The host forgets them once the address is shut,
      // so the look waits for both.
      await waitFor(async () => addressEntries().length === 0 && !await endpointExists(socket) && contacts().length === 0, 8000);
      expect(contacts()).toEqual([]);
      const again = await runCli(["send", "--to", "lasting-claude", "twice"]);
      expect(again.stdout).toContain("  pong: twice");
      expect(fake.received[1].replyPath).toBe(socket);
    } finally {
      removeConfig();
    }
  });

  test("an address stays open past config address-idle while a task of its thread waits, and the reply comes", async () => {
    const quick = startFake("quick-claude");
    registerFake(quick);
    const slow = startFake("slow-claude", { reply: null });
    registerFake(slow);
    try {
      // A host that looks every 300 ms (this run's setting)…
      expect((await runCli(["send", "--to", "quick-claude", "start the host"])).code).toBe(0);
      // …and a task whose receiver asks for the address only every 5 s.
      const id = taskIdOf((await runCli(["send", "--to", "slow-claude", "a long one", "--no-wait"], { CODEX_COLLAB_CHANNEL_CHECK_MS: "5000" })).stdout);
      await got(slow, 1);
      const socket = slow.received[0].replyPath;
      writeConfig({ "address-idle": 1 });
      // Past the idle limit twice over, between two of the receiver's asks.
      await new Promise((r) => setTimeout(r, 2500));
      const listening = await endpointExists(socket);
      if (!listening) console.error(hostEvidence(id));
      expect(listening).toBe(true);
      speak(slow, socket, "still here");
      await waitFor(() => taskRecord(id)?.status === "replied", 10_000);
      expect((taskRecord(id)!.reply as { text: string }).text).toBe("still here");
    } finally {
      removeConfig();
    }
  });

  test("a socket removed under a running host is made again where it was, and the reply still comes", async () => {
    const fake = startFake("swept-claude");
    registerFake(fake);
    const before = await runCli(["send", "--to", "swept-claude", "before"]);
    expect(before.code).toBe(0);
    const socket = fake.received[0].replyPath;
    // Temp space cleared while the host runs: its socket is gone.
    if (onWindows) {
      const id = taskIdOf(before.stdout);
      const root = join(TEST_HOME, ".codex-collab", "workspaces");
      const state = readdirSync(root).map(dir => join(root, dir))
        .find(dir => existsSync(join(dir, "tasks", `${id}.json`)))!;
      const pid = readHostState(state)!.pid;
      const hostLog = hostLogFile(state);
      const logOffset = readFileSync(hostLog, "utf-8").length;
      const reopened = `opened ${channelName(WS, THREAD)} for Codex thread ${THREAD}`;
      const removed = `its socket ${socket} was removed; listening there again`;
      fixtureTrace?.pipeSteps.push(`${new Date().toISOString()} requested pipe drop from host ${pid}: ${socket}`);
      writeFileSync(join(TEST_HOME, `drop-${pid}`), socket);
      await waitFor(() => {
        const log = readFileSync(hostLog, "utf-8").slice(logOffset);
        const drop = log.indexOf(removed);
        return drop !== -1 && log.indexOf(reopened, drop + removed.length) !== -1;
      });
      fixtureTrace?.pipeSteps.push(`${new Date().toISOString()} observed host reopen the pipe`);
      expect(readHostState(state)?.pid).toBe(pid);
    } else unlinkSync(socket);
    const after = await runCli(["send", "--to", "swept-claude", "after"]);
    expect(after.stdout).toContain("  pong: after");
    expect(fake.received[1].replyPath).toBe(socket);
    expect(await endpointExists(socket)).toBe(true);
    expect(addressEntries()).toHaveLength(1);
  });

  test("the address goes once no session the thread talks to runs, and the host with it, leaving nothing", async () => {
    const fake = startFake("brief-claude");
    registerFake(fake);
    expect((await runCli(["send", "hi"])).code).toBe(0);
    const host = hostState()!;
    expect(alive(host.pid)).toBe(true);
    const [entry] = addressEntries();
    const holder = entry.pid as number;
    expect(alive(holder)).toBe(true);
    const socket = fake.received[0].replyPath;
    expect(await endpointExists(socket)).toBe(true);
    // The session exits: Claude Code removes its entry.
    fake.stop();
    await waitFor(async () => addressEntries().length === 0 && !await endpointExists(socket) && !alive(holder), 5000);
    await waitFor(async () => !alive(host.pid) && hostState() === null && !await endpointExists(host.control), 5000);
  });

  test("a host started while another has claimed the addresses leaves them to it, and one started after that host went takes them", async () => {
    const fake = startFake("claimed-claude");
    registerFake(fake);
    expect((await runCli(["send", "--to", "claimed-claude", "hi"])).code).toBe(0);
    const first = hostState()!;
    const root = join(TEST_HOME, ".codex-collab", "workspaces");
    const claim = readdirSync(root).map((d) => join(root, d, "channels")).find((c) => existsSync(join(c, "host.json")))! + "/host.claim";
    const claimant = () => (existsSync(claim) ? JSON.parse(readFileSync(claim, "utf-8")).pid as number : null);
    // A host has the claim while it runs, and lets go when it stops.
    expect(claimant()).toBe(first.pid);
    signalCli(first.pid);
    await waitFor(() => !alive(first.pid) && claimant() === null, 5000);
    // One getting ready: its claim, and no state yet (a stand-in process).
    const getting = spawnRegistryHolder();
    try {
      writeFileSync(claim, JSON.stringify({ pid: getting.pid, procStart: null, pidDomain: null, startedAt: new Date().toISOString() }));
      const second = await runCli(["channel-host", "--dir", WS]);
      expect(second.code).toBe(0);
      expect(second.stdout).toContain(`host ${getting.pid} holds this workspace's addresses`);
      expect(hostState()).toBeNull();
      expect(claimant()).toBe(getting.pid!);
      // That one is killed outright, its claim left behind: the next host takes over.
      getting.kill("SIGKILL");
      await waitFor(() => !alive(getting.pid!), 5000);
      const third = runCliLive(["channel-host", "--dir", WS]);
      await waitFor(() => !!hostState() && alive(hostState()!.pid), 10_000);
      expect(claimant()).toBe(hostState()!.pid);
      signalCli(third.child.pid!);
      await third.done;
      expect(claimant()).toBeNull();
    } finally {
      getting.kill("SIGKILL");
    }
  });

  test("a host killed outright is replaced while a task waits: what it left is removed, the address comes back, and the reply still arrives", async () => {
    const fake = startFake("steady-claude", { reply: null });
    registerFake(fake);
    const id = taskIdOf((await runCli(["send", "a long one", "--no-wait"])).stdout);
    const host = hostState()!;
    const [entry] = addressEntries();
    const holder = entry.pid as number;
    process.kill(host.pid, "SIGKILL");
    // Its holder reads its stdin from it, and goes with it.
    await waitFor(() => !alive(holder), 5000);
    // The task's receiver brings a host back, which takes the address again
    // and removes the entry the dead one left.
    await waitFor(() => {
      const now = hostState();
      const entries = addressEntries();
      return !!now && now.pid !== host.pid && alive(now.pid) && entries.length === 1 && entries[0].pid !== holder;
    }, 10_000);
    expect(existsSync(join(REGISTRY, `${holder}.json`))).toBe(false);
    speak(fake, fake.received[0].replyPath, "made it");
    const r = await runCli(["task", "wait", id, "--timeout", "10"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("  made it");
  });
});
