// src/claude-sessions.test.ts — listing, spawning, and reaping Claude Code sessions
//
// The registry is a fake under CODEX_COLLAB_SESSIONS_DIR; "live" sessions
// are backed by a sleeping child of this test, so liveness and start-time
// checks run for real. Nothing here touches the user's registry or starts
// a real `claude`.

import { beforeEach, afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import net from "node:net";
import { config, mailboxRoot, resolveWorkspaceDir } from "./config";
import { createTask, updateTask } from "./claude-tasks";
import {
  CLAUDE_CHILD_MARKERS,
  CLAUDE_EFFORTS,
  CLAUDE_MODEL_TIERS,
  CODEX_COMMAND_MARKERS,
  DEFAULT_SPAWN_EFFORT,
  DEFAULT_SPAWN_LINGER_SEC,
  describeModelChoice,
  isAutocompactWindow,
  isClaudeEffort,
  jobsDir,
  isModelName,
  isSpawnEffortSetting,
  forgetSpawnedSession,
  jobHasWorkInFlight,
  jobSessionId,
  listClaudeSessions,
  markSpawnedSessionStopped,
  parseBackgroundId,
  readSpawnedSessions,
  reaperLog,
  reaperVerdict,
  addressOf,
  adoptAbandonedSessions,
  holdsConversation,
  recordSpawnedSession,
  resolveSession,
  resumableSession,
  resumedSessionBrief,
  runReaper,
  sessionLabel,
  sessionStatusNow,
  SPAWN_MAX_LIFETIME_SEC,
  spawnClaudeSession,
  spawnEffortFor,
  spawnEnv,
  spawnedSessionBrief,
  spawnedSessionName,
  spawnedSessionsFile,
  STOPPED_RECORD_KEEP_MS,
  stoppedSessionNamed,
  stoppedSessions,
  stopSpawnedSession,
  setProcProbesForTests,
  setProcStartReaderForTests,
  WorkspaceNotTrustedError,
  type SpawnedSession,
} from "./claude-sessions";
import { processLockHolder, buildRegistryEntry, procIdentity, procStartOf, procStartTicksOf, spawnRegistryHolder } from "./claude-registry";
import { isHelperAlive, isLinuxZombieStat, readPidFiles, readPidRecords, removeDirWithRetry, terminateChildAndWait, terminatePidRecordsAndWait, waitForPidsExit, type TerminateResult } from "./test-helpers";

const onWindows = process.platform === "win32";
// Process-heavy fixture tests (compiled fake `claude` + detached `hold` /
// `stop` subprocesses) can exceed Bun's 5s default timeout on Windows where
// Bun subprocess creation intermittently stalls for several seconds.
const FIXTURE_TEST_TIMEOUT_MS = 30_000;
const claudeProjectKey = (path: string) => onWindows ? path.replaceAll("\\", "/") : path;
const deadChild = () => spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore", windowsHide: true });
const fakeClaudeSource = join(import.meta.dir, "session-fixture.ts");
const claudeAddress = (name: string) => onWindows ? `\\\\.\\pipe\\LOCAL\\claude-test-${name}-${randomUUID()}` : join(root, `${name}.sock`);
let defaultAddress: string;

async function listeningAddress(name: string) {
  const address = claudeAddress(name);
  const server = net.createServer(socket => socket.end());
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(address, resolve));
  return {
    address,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

test("job state follows the Claude profile unless explicitly overridden", () => {
  const env = process.env;
  const profile = env.CLAUDE_CONFIG_DIR;
  const jobs = env.CODEX_COLLAB_JOBS_DIR;
  try {
    delete env.CODEX_COLLAB_JOBS_DIR;
    env.CLAUDE_CONFIG_DIR = join(tmpdir(), "other-claude");
    expect(jobsDir()).toBe(join(env.CLAUDE_CONFIG_DIR, "jobs"));
    env.CODEX_COLLAB_JOBS_DIR = join(tmpdir(), "fixture-jobs");
    expect(jobsDir()).toBe(env.CODEX_COLLAB_JOBS_DIR);
  } finally {
    if (profile === undefined) delete env.CLAUDE_CONFIG_DIR; else env.CLAUDE_CONFIG_DIR = profile;
    if (jobs === undefined) delete env.CODEX_COLLAB_JOBS_DIR; else env.CODEX_COLLAB_JOBS_DIR = jobs;
  }
});

let root: string;
let registry: string;
let wsA: string;
let wsB: string;
let sleeper: ChildProcess;
let sleeperStart: string;
const previousRegistry = process.env.CODEX_COLLAB_SESSIONS_DIR;
const previousJobs = process.env.CODEX_COLLAB_JOBS_DIR;
const previousRestartGrace = process.env.CODEX_COLLAB_RESTART_GRACE_MS;
const previousCodexHome = process.env.CODEX_HOME;
const previousClaudeConfig = process.env.CODEX_COLLAB_CLAUDE_CONFIG;
let jobs: string;

interface FakeClaudeHandle {
  dir: string;
  bin: string;
  stopLog: string;
  pidFile: string;
  holdPidFile: string;
  stopFile: string;
  argsLog: string;
  bgLog: string;
  handledPids: Set<string>;
  cleanup: (opts?: Parameters<typeof terminatePidRecordsAndWait>[1]) => Promise<void>;
}

const testFixtures = new Set<FakeClaudeHandle>();
const allFixtures = new Set<FakeClaudeHandle>();
const testChildren = new Set<ChildProcess>();

function trackChild(child: ChildProcess): ChildProcess {
  testChildren.add(child);
  child.once("exit", () => testChildren.delete(child));
  return child;
}

function formatCleanupFailure(dir: string, result: TerminateResult): string {
  const parts: string[] = [];
  if (result.surviving.length > 0) parts.push(`surviving PIDs: ${result.surviving.map((r) => r.pid).join(", ")}`);
  if (result.unverifiable.length > 0) parts.push(`unverifiable PIDs: ${result.unverifiable.map((r) => r.pid).join(", ")}`);
  return `Fixture cleanup failed for ${dir} (${parts.join("; ")})`;
}

async function cleanupFakeClaude(
  fake: FakeClaudeHandle,
  opts: Parameters<typeof terminatePidRecordsAndWait>[1] = {},
): Promise<void> {
  if (existsSync(fake.dir)) {
    try { writeFileSync(fake.stopFile, "stop\n"); } catch { /* dir gone */ }
  }
  const records = readPidRecords([fake.pidFile, join(fake.dir, "sleepers"), fake.holdPidFile]);
  const result = await terminatePidRecordsAndWait(records, { ...opts, handled: fake.handledPids });
  if (!result.ok) throw new Error(formatCleanupFailure(fake.dir, result));
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "cc-sessions-")));
  defaultAddress = claudeAddress("default");
  if (onWindows) {
    const build = Bun.spawn([process.execPath, "build", fakeClaudeSource, "--compile", "--outfile", join(root, "claude.exe")], { cwd: root, stderr: "pipe", windowsHide: true });
    const [status, stderr] = await Promise.all([build.exited, new Response(build.stderr).text()]);
    if (status !== 0) throw new Error(stderr || "Could not build the Claude fixture");
  }
  registry = join(root, "sessions");
  jobs = join(root, "jobs");
  wsA = join(root, "ws-a");
  wsB = join(root, "ws-b");
  for (const d of [registry, jobs, wsA, join(wsA, "sub"), wsB]) mkdirSync(d, { recursive: true });
  // A workspace is a git checkout: its subdirectories resolve to its root.
  spawnSync("git", ["init", "-q", wsA], { windowsHide: true });
  process.env.CODEX_COLLAB_SESSIONS_DIR = registry;
  // Claude Code's job states, faked as the registry is: the reaper and the
  // spawn read them, and must never read the user's.
  process.env.CODEX_COLLAB_JOBS_DIR = jobs;
  // Claude Code's restart window, which a signalled session must stay gone
  // past: a moment, here, not half a minute.
  process.env.CODEX_COLLAB_RESTART_GRACE_MS = "300";
  // Codex's and Claude Code's configs, where trust is kept: a spawn refused
  // for trust reads both, and may write Claude Code's.
  process.env.CODEX_HOME = join(root, "codex-home");
  mkdirSync(process.env.CODEX_HOME, { recursive: true });
  process.env.CODEX_COLLAB_CLAUDE_CONFIG = join(root, "claude.json");
  // A live process that is not this one: listClaudeSessions skips our own pid
  // (that is where a `send` registers itself).
  sleeper = spawnRegistryHolder();
  await new Promise((r) => setTimeout(r, 50));
  sleeperStart = procStartOf(sleeper.pid!);
}, FIXTURE_TEST_TIMEOUT_MS);

afterEach(async () => {
  const errors: string[] = [];
  for (const fake of [...testFixtures]) {
    try {
      await cleanupFakeClaude(fake);
      testFixtures.delete(fake);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  for (const child of [...testChildren]) {
    const ok = await terminateChildAndWait(child);
    if (ok) testChildren.delete(child);
    else errors.push(`Tracked child process did not exit (pid ${child.pid ?? "unknown"})`);
  }
  if (errors.length > 0) throw new Error(`afterEach teardown failed:\n${errors.join("\n")}`);
}, 15_000);

afterAll(async () => {
  if (previousRegistry === undefined) delete process.env.CODEX_COLLAB_SESSIONS_DIR;
  else process.env.CODEX_COLLAB_SESSIONS_DIR = previousRegistry;
  if (previousJobs === undefined) delete process.env.CODEX_COLLAB_JOBS_DIR;
  else process.env.CODEX_COLLAB_JOBS_DIR = previousJobs;
  if (previousRestartGrace === undefined) delete process.env.CODEX_COLLAB_RESTART_GRACE_MS;
  else process.env.CODEX_COLLAB_RESTART_GRACE_MS = previousRestartGrace;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  if (previousClaudeConfig === undefined) delete process.env.CODEX_COLLAB_CLAUDE_CONFIG;
  else process.env.CODEX_COLLAB_CLAUDE_CONFIG = previousClaudeConfig;

  const errors: string[] = [];
  if (!(await terminateChildAndWait(sleeper))) {
    errors.push(`Registry holder sleeper did not exit (pid ${sleeper?.pid ?? "unknown"})`);
  }
  for (const child of [...testChildren]) {
    const ok = await terminateChildAndWait(child);
    if (ok) testChildren.delete(child);
    else errors.push(`Tracked child process did not exit (pid ${child.pid ?? "unknown"})`);
  }
  const reapFixtures = async (): Promise<string[]> => {
    const roundErrors: string[] = [];
    for (const fake of [...allFixtures]) {
      try {
        await cleanupFakeClaude(fake);
        // Only drop from testFixtures; keep in allFixtures until root is removed
        // so late-starting helpers can still be reaped if rmSync retries.
        testFixtures.delete(fake);
      } catch (err) {
        roundErrors.push(err instanceof Error ? err.message : String(err));
      }
    }
    return roundErrors;
  };
  let lastFixtureErrors = await reapFixtures();

  if (root) {
    try {
      await removeDirWithRetry(root, {
        beforeRetry: async () => {
          lastFixtureErrors = await reapFixtures();
        },
      });
    } catch (err) {
      errors.push(`Failed to remove fixture root ${root}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  errors.push(...lastFixtureErrors);
  if (errors.length === 0) allFixtures.clear();
  if (errors.length > 0) throw new Error(`afterAll teardown failed (root: ${root ?? "none"}):\n${errors.join("\n")}`);
}, FIXTURE_TEST_TIMEOUT_MS);

function register(file: string, overrides: Record<string, unknown>): void {
  const entry = {
    ...buildRegistryEntry({
      pid: sleeper.pid!,
      cwd: wsA,
      name: "live-a",
      socketPath: defaultAddress,
      version: "2.1.261",
      procStart: sleeperStart,
      sessionId: "00000000-0000-4000-8000-000000000001",
    }),
    ...overrides,
    ...(onWindows && "procStart" in overrides ? { procStartFt: overrides.procStart } : {}),
  };
  writeFileSync(join(registry, file), JSON.stringify(entry));
}

function clearRegistry(): void {
  rmSync(registry, { recursive: true, force: true });
  mkdirSync(registry, { recursive: true });
}

describe("listClaudeSessions", () => {
  test("lists a live session in the workspace, and hides it from another workspace", async () => {
    clearRegistry();
    register(`${sleeper.pid}.json`, {});
    const inA = await listClaudeSessions({ cwd: wsA });
    expect(inA.map((s) => s.name)).toEqual(["live-a"]);
    expect(inA[0].socketPath).toBe(defaultAddress);
    expect(inA[0].status).toBe("idle");
    expect(await listClaudeSessions({ cwd: wsB })).toEqual([]);
    expect((await listClaudeSessions({ cwd: wsB, all: true })).map((s) => s.name)).toEqual(["live-a"]);
  });

  test("a subdirectory of the workspace sees the session at its root", async () => {
    clearRegistry();
    register(`${sleeper.pid}.json`, {});
    expect((await listClaudeSessions({ cwd: join(wsA, "sub") })).map((s) => s.name)).toEqual(["live-a"]);
  });

  test("where ps cannot run (Codex's sandbox), a session whose socket is still in place lists", async () => {
    clearRegistry();
    const socket = await listeningAddress("live");
    register(`${sleeper.pid}.json`, { messagingSocketPath: socket.address });
    setProcStartReaderForTests(() => { throw new Error("Operation not permitted"); });
    try {
      expect((await listClaudeSessions({ cwd: wsA })).map((s) => s.name)).toEqual(["live-a"]);
      // The session exited and took its socket with it.
      await socket.close();
      expect(await listClaudeSessions({ cwd: wsA })).toEqual([]);
    } finally {
      await socket.close();
      setProcStartReaderForTests(null);
    }
  });

  test("a session Claude Code registered on Linux (start time in clock ticks) lists, and a recycled pid does not", async () => {
    clearRegistry();
    // What Claude Code writes for its own sessions on Linux: field 22 of
    // /proc/<pid>/stat, not `ps -o lstart=`. Probed through the seam so the
    // case holds on a host with no /proc; `ps` must not even be consulted.
    setProcProbesForTests({
      ticksOf: (pid) => (pid === sleeper.pid ? "236353382" : null),
      lstartOf: () => { throw new Error("ps must not decide a ticks entry"); },
    });
    try {
      register(`${sleeper.pid}.json`, { procStart: "236353382" });
      const [s] = await listClaudeSessions({ cwd: wsA });
      expect(s.name).toBe("live-a");
      expect(s.verified).toBe(true);
      expect(s.procStart).toBe("236353382");
      // Same pid, another start time: the pid was recycled.
      register(`${sleeper.pid}.json`, { procStart: "111" });
      expect(await listClaudeSessions({ cwd: wsA })).toEqual([]);
    } finally {
      setProcProbesForTests(null);
    }
  });

  test("from another pid domain (Codex's sandbox from 0.154), a session lists on its socket, unverified", async () => {
    clearRegistry();
    const socket = await listeningAddress("foreign");
    register(`${sleeper.pid}.json`, { messagingSocketPath: socket.address, pidDomain: "linux:m:pid:[4026531836]", procStart: "236353382" });
    // In another PID namespace every host pid answers ESRCH — which must
    // not be read as "the session is dead": the domain is checked first.
    setProcProbesForTests({
      ownDomain: () => "linux:m:pid:[4026533467]",
      signal: () => { throw Object.assign(new Error("No such process"), { code: "ESRCH" }); },
    });
    try {
      const [s] = await listClaudeSessions({ cwd: wsA });
      expect(s.name).toBe("live-a");
      expect(s.verified).toBe(false);
      await socket.close();
      expect(await listClaudeSessions({ cwd: wsA })).toEqual([]);
    } finally {
      await socket.close();
      setProcProbesForTests(null);
    }
  });

  test("entries that cannot be messaged are left out", async () => {
    clearRegistry();
    // No socket: an older Claude Code, or a record of another kind.
    register(`${sleeper.pid}.json`, { messagingSocketPath: undefined });
    expect(await listClaudeSessions({ cwd: wsA })).toEqual([]);
    // codex-collab's own registrations (a broker, a thread peer, a task's receiver).
    register(`${sleeper.pid}.json`, { messagingSocketPath: join(config.dataDir, "workspaces", "x", "peer.sock") });
    expect(await listClaudeSessions({ cwd: wsA })).toEqual([]);
    register(`${sleeper.pid}.json`, { messagingSocketPath: join(mailboxRoot(), "task-abc12345.sock") });
    expect(await listClaudeSessions({ cwd: wsA })).toEqual([]);
    // A dead pid, a filename that does not match, a recycled pid.
    register("999999.json", { pid: 999999 });
    register(`${sleeper.pid}.json`, { pid: sleeper.pid! + 1 });
    expect(await listClaudeSessions({ cwd: wsA })).toEqual([]);
    register(`${sleeper.pid}.json`, { procStart: "Mon Jan  1 00:00:00 2001" });
    expect(await listClaudeSessions({ cwd: wsA })).toEqual([]);
    // Our own pid is where a send registers itself — never a peer.
    register(`${process.pid}.json`, { pid: process.pid, procStart: procStartOf(process.pid) });
    expect(await listClaudeSessions({ cwd: wsA })).toEqual([]);
  });

  test("interactive sessions sort before background ones, then by name", async () => {
    clearRegistry();
    register(`${sleeper.pid}.json`, { name: "zed", kind: "interactive" });
    // A second live process for a second entry.
    const other = trackChild(spawnRegistryHolder());
    try {
      const start = procStartOf(other.pid!);
      register(`${other.pid}.json`, { pid: other.pid, procStart: start, name: "alpha", kind: "bg" });
      const names = (await listClaudeSessions({ cwd: wsA })).map((s) => `${s.name}:${s.kind}`);
      expect(names).toEqual(["zed:interactive", "alpha:bg"]);
    } finally {
      await terminateChildAndWait(other);
    }
  });

  test("a session codex-collab started is marked from the workspace's records", async () => {
    clearRegistry();
    register(`${sleeper.pid}.json`, { name: "claude(ws-a-abc123)", kind: "bg" });
    const stateDir = join(root, "state-spawned");
    recordSpawnedSession(stateDir, { id: "abc12345", pid: sleeper.pid!, name: "claude(ws-a-abc123)", startedAt: "2026-09-13T00:00:00.000Z", lingerSec: 60, sessionId: "00000000-0000-4000-8000-000000000001" });
    const [s] = await listClaudeSessions({ cwd: wsA, stateDir });
    expect(s.spawned?.id).toBe("abc12345");
    expect((await listClaudeSessions({ cwd: wsA }))[0].spawned).toBeNull();
  });

  test("listed from every workspace, a session codex-collab started is marked from its own workspace's records", async () => {
    clearRegistry();
    register(`${sleeper.pid}.json`, { name: "claude(ws-b-def456)", kind: "bg", cwd: wsB });
    const stateA = join(root, "state-a");
    const stateB = join(root, "state-b");
    recordSpawnedSession(stateB, { id: "def45678", pid: sleeper.pid!, name: "claude(ws-b-def456)", startedAt: "2026-09-13T00:00:00.000Z", lingerSec: 60, sessionId: "00000000-0000-4000-8000-000000000001" });
    const stateDirOf = (cwd: string) => (resolveWorkspaceDir(cwd) === resolveWorkspaceDir(wsB) ? stateB : join(root, "state-other"));
    const [s] = await listClaudeSessions({ cwd: wsA, all: true, stateDir: stateA, stateDirOf });
    expect(s.spawned?.id).toBe("def45678");
    // From its own workspace, its records are the caller's own.
    expect((await listClaudeSessions({ cwd: wsB, stateDir: stateB }))[0].spawned?.id).toBe("def45678");
  });

  test("a pid a started session once had, now the user's session, is not ours", async () => {
    clearRegistry();
    // The user's own session, under a pid a started session had before its
    // reaper died: another start time, another session id.
    register(`${sleeper.pid}.json`, { name: "the-users-own" });
    const stateDir = join(root, "state-reused-pid");
    recordSpawnedSession(stateDir, {
      id: "abc12346", pid: sleeper.pid!, name: "claude(ws-a-abc123)", startedAt: "2026-09-13T00:00:00.000Z", lingerSec: 60,
      procStart: "Mon Jan  1 00:00:00 2001", sessionId: "11111111-1111-4111-8111-111111111111",
    });
    expect((await listClaudeSessions({ cwd: wsA, stateDir }))[0].spawned).toBeNull();
    // The same pid AND the same start time is the same process.
    recordSpawnedSession(stateDir, {
      id: "abc12347", pid: sleeper.pid!, name: "claude(ws-a-abc123)", startedAt: "2026-09-13T00:00:00.000Z", lingerSec: 60,
      procStart: sleeperStart, sessionId: "11111111-1111-4111-8111-111111111111",
    });
    expect((await listClaudeSessions({ cwd: wsA, stateDir }))[0].spawned?.id).toBe("abc12347");
  });

  test("a started session Claude Code brought back under a new pid is still ours, under that pid", async () => {
    clearRegistry();
    register(`${sleeper.pid}.json`, { name: "claude(ws-a-abc123)", kind: "bg" });
    const stateDir = join(root, "state-respawned");
    // Recorded under the pid it had before Claude Code restarted it.
    recordSpawnedSession(stateDir, {
      id: "abc12348", pid: 4242, name: "claude(ws-a-abc123)", startedAt: "2026-09-13T00:00:00.000Z", lingerSec: 60,
      procStart: "123", sessionId: "00000000-0000-4000-8000-000000000001",
    });
    const [s] = await listClaudeSessions({ cwd: wsA, stateDir });
    expect(s.spawned).toEqual(expect.objectContaining({ id: "abc12348", pid: sleeper.pid, procStart: sleeperStart }));
    // Naming its job, it is the same job.
    register(`${sleeper.pid}.json`, { name: "claude(ws-a-abc123)", kind: "bg", jobId: "abc12348" });
    expect((await listClaudeSessions({ cwd: wsA, stateDir }))[0].spawned?.id).toBe("abc12348");
    // Another job under the same session id is not it.
    register(`${sleeper.pid}.json`, { name: "claude(ws-a-abc123)", kind: "bg", jobId: "ffff0000" });
    expect((await listClaudeSessions({ cwd: wsA, stateDir }))[0].spawned).toBeNull();
  });

  test("the user's own session continuing a started session's conversation is theirs", async () => {
    clearRegistry();
    // `claude --resume <id>` in a terminal keeps the session id: same id,
    // an interactive session, the user's.
    register(`${sleeper.pid}.json`, { name: "the-users-own", kind: "interactive" });
    const stateDir = join(root, "state-user-resumed");
    recordSpawnedSession(stateDir, {
      id: "abc12349", pid: 4242, name: "claude(ws-a-abc123)", startedAt: "2026-09-13T00:00:00.000Z", lingerSec: 60,
      procStart: "123", sessionId: "00000000-0000-4000-8000-000000000001",
    });
    expect((await listClaudeSessions({ cwd: wsA, stateDir }))[0].spawned).toBeNull();
  });
});

test.skipIf(!onWindows)("lists a Windows session with an unreadable start time only while its local pipe listens", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-session-pipe-"));
  const previous = process.env.CODEX_COLLAB_SESSIONS_DIR;
  const pipe = `\\\\.\\pipe\\LOCAL\\claude-test-${randomUUID()}`;
  const pid = process.pid + 1;
  const entry = { pid, cwd: dir, name: "unverified-claude", messagingSocketPath: pipe, procStartFt: "134000000000000000" };
  const file = join(dir, `${pid}.json`);
  const server = net.createServer(socket => socket.end());
  const accepted = new Promise<boolean>(resolve => server.once("connection", () => resolve(true)));
  const scan = () => listClaudeSessions({ cwd: dir, all: true });
  const probe = () => { throw Object.assign(new Error("Access denied"), { code: "EPERM" }); };
  try {
    process.env.CODEX_COLLAB_SESSIONS_DIR = dir;
    setProcProbesForTests({ signal: probe, lstartOf: probe });
    writeFileSync(file, JSON.stringify(entry));
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(pipe, resolve));
    expect(await scan()).toEqual([expect.objectContaining({ pid, socketPath: pipe, verified: false })]);
    expect(await Promise.race([accepted, Bun.sleep(500).then(() => false)])).toBe(true);

    setProcProbesForTests({ signal: probe, lstartOf: () => "134000000000000001" });
    expect(await scan()).toEqual([]);

    setProcProbesForTests({ signal: probe, lstartOf: probe });
    await new Promise<void>(resolve => server.close(() => resolve()));
    expect(await scan()).toEqual([]);
  } finally {
    server.close();
    setProcProbesForTests(null);
    if (previous === undefined) delete process.env.CODEX_COLLAB_SESSIONS_DIR;
    else process.env.CODEX_COLLAB_SESSIONS_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!onWindows)("reads the same Windows FILETIME as PowerShell without rounding it", async () => {
  const holder = spawnRegistryHolder();
  const exited = new Promise<void>((resolve) => holder.once("exit", () => resolve()));
  try {
    const pid = holder.pid!;
    const reference = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `(Get-Process -ErrorAction Stop -Id ${pid}).StartTime.ToFileTimeUtc()`],
      { encoding: "utf-8", timeout: 15_000, windowsHide: true });
    expect(reference.status).toBe(0);
    const procStartFt = reference.stdout.trim();
    expect(procStartFt).toMatch(/^\d{18}$/);
    expect(procStartOf(pid)).toBe(procStartFt);
    expect(procIdentity({ pid, procStartFt })).toBe("live");
    expect(procIdentity({ pid, procStartFt: String(BigInt(procStartFt) + 1n) })).toBe("dead");
    expect(procIdentity({ pid, procStartFt }, {
      lstartOf: () => { throw new Error("Process is inaccessible"); },
    })).toBe("unverifiable");
    holder.stdin.end();
    await exited;
    expect(procIdentity({ pid, procStartFt })).toBe("dead");
  } finally {
    holder.kill();
    await exited;
  }
}, 20_000);

describe("process identity", () => {
  test.skipIf(process.platform !== "linux")("procStartTicksOf counts fields from the last parenthesis, whatever the process is called", () => {
    const stat = join(root, "stat-fixture");
    // comm holds spaces AND parentheses; starttime (field 22) is 236353382.
    writeFileSync(stat, "4242 (tmux: server (1) x) S 1 4242 4242 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 1 0 236353382 8000000 300 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 3 0 0 0 0 0\n");
    expect(procStartTicksOf(4242, stat)).toBe("236353382");
    writeFileSync(stat, "not a stat line");
    expect(procStartTicksOf(4242, stat)).toBeNull();
    expect(procStartTicksOf(4242, join(root, "no-such-stat"))).toBeNull();
    // The real thing, for this very process.
    expect(procStartTicksOf(process.pid)).toMatch(/^\d+$/);
  });

  test("procIdentity accepts either representation of the start time, and only an exact match", () => {
    const pid = sleeper.pid!;
    const alive = { signal: () => {} };
    const ticks = { ...alive, ticksOf: () => "236353382", lstartOf: () => "Sat Sep 19 10:38:10 2026" };
    expect(procIdentity({ pid, procStart: "236353382" }, ticks)).toBe("live");
    expect(procIdentity({ pid, procStart: "236353383" }, ticks)).toBe("dead");
    // codex-collab's own entries, and Claude Code's where there is no /proc.
    expect(procIdentity({ pid, procStart: "Sat Sep 19 10:38:10 2026" }, ticks)).toBe("live");
    expect(procIdentity({ pid, procStart: "Sat Sep 19 10:38:11 2026" }, ticks)).toBe("dead");
    // No /proc (macOS): a ticks-shaped string can only be compared to lstart.
    expect(procIdentity({ pid, procStart: "236353382" }, { ...alive, ticksOf: () => null, lstartOf: () => "Sat Sep 19 10:38:10 2026" })).toBe("dead");
    // No start time on record: the pid answering is all there is.
    expect(procIdentity({ pid }, alive)).toBe("live");
    expect(procIdentity({ pid: "7" }, alive)).toBe("dead");
  });

  test("procIdentity: a gone pid is dead; one nothing can read, or from another domain, is unverifiable", () => {
    const pid = sleeper.pid!;
    const esrch = () => { throw Object.assign(new Error("No such process"), { code: "ESRCH" }); };
    const eperm = () => { throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" }); };
    const noPs = () => { throw new Error("Operation not permitted"); };
    expect(procIdentity({ pid, procStart: "x" }, { signal: esrch })).toBe("dead");
    // Codex's sandbox up to 0.153.4: kill answers EPERM and ps cannot run.
    expect(procIdentity({ pid, procStart: "x" }, { signal: eperm, ticksOf: () => null, lstartOf: noPs })).toBe("unverifiable");
    // Another pid domain: ESRCH there says nothing, so it is never asked.
    const foreign = { ownDomain: () => "linux:m:pid:[2]", signal: esrch };
    expect(procIdentity({ pid, procStart: "1", pidDomain: "linux:m:pid:[1]" }, foreign)).toBe("unverifiable");
    expect(procIdentity({ pid, procStart: "1", pidDomain: "linux:other-machine:pid:[2]" }, foreign)).toBe("unverifiable");
    // The same domain, or a domain that cannot be told here: the usual checks.
    expect(procIdentity({ pid, procStart: "1", pidDomain: "linux:m:pid:[2]" }, { ...foreign, signal: () => {}, ticksOf: () => "1" })).toBe("live");
    expect(procIdentity({ pid, procStart: "1", pidDomain: "linux:m:pid:[1]" }, { ownDomain: () => null, signal: () => {}, ticksOf: () => "1" })).toBe("live");
  });

  test("procIdentity maps Win32 live, dead, and inaccessible states without calling process.kill", () => {
    const pid = sleeper.pid!;
    const kill = spyOn(process, "kill");
    try {
      const live = { win32: () => ({ state: "live" as const, startTime: "134411180206553878" }), ticksOf: () => null };
      expect(procIdentity({ pid, procStartFt: "134411180206553878" }, live)).toBe("live");
      expect(procIdentity({ pid, procStartFt: "134411180206553879" }, live)).toBe("dead");
      expect(procIdentity({ pid }, live)).toBe("live");

      const dead = { win32: () => ({ state: "dead" as const }), ticksOf: () => null };
      expect(procIdentity({ pid, procStartFt: "134411180206553878" }, dead)).toBe("dead");
      expect(procIdentity({ pid }, dead)).toBe("dead");

      // ERROR_ACCESS_DENIED: liveness could not be confirmed with SYNCHRONIZE.
      // If the query-only fallback read a mismatched creation time, PID reuse
      // proves the session is dead; otherwise it stays unverifiable so callers
      // like listClaudeSessions still fall back to checking the local pipe.
      const denied = { win32: () => ({ state: "inaccessible" as const }), ticksOf: () => null };
      const deniedWithStart = {
        win32: () => ({ state: "inaccessible" as const, startTime: "134411180206553879" }),
        ticksOf: () => null,
      };
      expect(procIdentity({ pid, procStartFt: "134411180206553878" }, deniedWithStart)).toBe("dead");
      expect(procIdentity({ pid, procStartFt: "134411180206553879" }, deniedWithStart)).toBe("unverifiable");
      expect(procIdentity({ pid, procStartFt: "134411180206553878" }, denied)).toBe("unverifiable");
      expect(procIdentity({ pid }, denied)).toBe("unverifiable");

      // Handle opened, but GetProcessTimes failed: unverifiable when start time is required.
      const noTimes = { win32: () => ({ state: "live" as const, startTime: null }), ticksOf: () => null };
      expect(procIdentity({ pid, procStartFt: "134411180206553878" }, noTimes)).toBe("unverifiable");
      expect(procIdentity({ pid }, noTimes)).toBe("live");

      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });

  test.skipIf(!onWindows)("procIdentity on Windows probes liveness and FILETIME without process.kill", () => {
    const pid = sleeper.pid!;
    const kill = spyOn(process, "kill");
    try {
      expect(procIdentity({ pid, procStartFt: sleeperStart })).toBe("live");
      expect(procIdentity({ pid, procStartFt: "1" })).toBe("dead");
      expect(procIdentity({ pid: 99999999, procStartFt: sleeperStart })).toBe("dead");
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
});

describe("resolveSession", () => {
  const sessions = ["Explore messaging", "explore-two", "claude(ws-a-abc123)"].map((name) => ({
    pid: 1, name, status: "idle" as const, kind: "interactive", cwd: "/", entrypoint: "cli", tmux: null, socketPath: "/s", sessionId: null, procStart: null, verified: true, statusUpdatedAt: null, spawned: null,
  }));
  test("exact name wins, a unique prefix resolves, an ambiguous one lists candidates", () => {
    expect(resolveSession(sessions, "explore-two").session?.name).toBe("explore-two");
    expect(resolveSession(sessions, "claude(").session?.name).toBe("claude(ws-a-abc123)");
    const r = resolveSession(sessions, "expl");
    expect(r.session).toBeNull();
    expect(r.ambiguous.map((s) => s.name)).toEqual(["Explore messaging", "explore-two"]);
    expect(resolveSession(sessions, "nobody")).toEqual({ session: null, ambiguous: [] });
  });

  test("a session codex-collab started answers to its label, in any case, before any prefix is tried", () => {
    const record = (label?: string): SpawnedSession => ({ id: "aaaa1111", pid: 1, name: "n", startedAt: "t", lingerSec: 60, ...(label ? { label } : {}) });
    const own = [
      { ...sessions[2], spawned: record() },
      { ...sessions[2], name: "claude(ws-a-docs-abc123)", spawned: record("docs") },
      // A user's session that happens to begin with the same word.
      { ...sessions[0], name: "docs for the release" },
    ];
    expect(resolveSession(own, "docs").session?.name).toBe("claude(ws-a-docs-abc123)");
    expect(resolveSession(own, "Docs").session?.name).toBe("claude(ws-a-docs-abc123)");
    // The default session has no label; it is found by its name, as before.
    expect(resolveSession(own, "claude(ws-a-abc123)").session?.spawned?.label).toBeUndefined();
    expect(resolveSession(own, "claude(ws-a-").ambiguous.map((s) => s.name)).toEqual(["claude(ws-a-abc123)", "claude(ws-a-docs-abc123)"]);
  });
});

describe("spawned-session records", () => {
  test("record, read, replace by pid, forget", () => {
    const stateDir = join(root, "state-records");
    const a: SpawnedSession = { id: "aaaaaaaa", pid: 11, name: "a", startedAt: "t", lingerSec: 1 };
    const b: SpawnedSession = { id: "bbbbbbbb", pid: 12, name: "b", startedAt: "t", lingerSec: 1 };
    recordSpawnedSession(stateDir, a);
    recordSpawnedSession(stateDir, b);
    expect(readSpawnedSessions(stateDir).map((s) => s.id)).toEqual(["aaaaaaaa", "bbbbbbbb"]);
    recordSpawnedSession(stateDir, { ...a, id: "aaaaaaa2" });
    expect(readSpawnedSessions(stateDir).map((s) => s.id)).toEqual(["bbbbbbbb", "aaaaaaa2"]);
    forgetSpawnedSession(stateDir, "bbbbbbbb");
    forgetSpawnedSession(stateDir, "aaaaaaa2");
    expect(readSpawnedSessions(stateDir)).toEqual([]);
    expect(existsSync(join(stateDir, "spawned-claude.json"))).toBe(false);
    // Forgetting never creates a state dir: a reaper outliving its
    // workspace's state must not bring it back.
    const missing = join(root, "state-never-made");
    forgetSpawnedSession(missing, "x");
    expect(existsSync(missing)).toBe(false);
  });
});

describe("stopped sessions and resuming", () => {
  const rec = (id: string, extra: Partial<SpawnedSession> = {}): SpawnedSession =>
    ({ id, pid: 4242, name: "claude(ws-a-x)", startedAt: "t", lingerSec: 60, sessionId: `sess-${id}`, ...extra });

  test("a stopped session stays on record for a while, the latest only, and a running one supersedes it", () => {
    const stateDir = join(root, "state-stopped");
    const now = Date.parse("2026-09-19T12:00:00.000Z");
    recordSpawnedSession(stateDir, rec("aaaa1111"));
    expect(resumableSession(stateDir, 3600, now)).toBeNull(); // still running
    markSpawnedSessionStopped(stateDir, "aaaa1111", new Date(now - 30 * 60_000));
    expect(resumableSession(stateDir, 3600, now)?.id).toBe("aaaa1111");
    // Outside the window, or with resuming off, it is left alone.
    expect(resumableSession(stateDir, 600, now)).toBeNull();
    expect(resumableSession(stateDir, 0, now)).toBeNull();
    // A newer session, once stopped, replaces it: one to resume, not a history.
    recordSpawnedSession(stateDir, rec("bbbb2222", { pid: 4343 }));
    expect(readSpawnedSessions(stateDir).map((s) => s.id)).toEqual(["bbbb2222"]);
    markSpawnedSessionStopped(stateDir, "bbbb2222", new Date(now - 60_000));
    expect(resumableSession(stateDir, 3600, now)?.id).toBe("bbbb2222");
    // Nothing to resume by: the record goes.
    recordSpawnedSession(stateDir, rec("cccc3333", { pid: 4444, sessionId: null }));
    markSpawnedSessionStopped(stateDir, "cccc3333");
    expect(readSpawnedSessions(stateDir)).toEqual([]);
    // Unknown ids and a workspace with no records are no-ops.
    markSpawnedSessionStopped(stateDir, "nope");
    markSpawnedSessionStopped(join(root, "state-never"), "nope");
    expect(existsSync(join(root, "state-never"))).toBe(false);
  });

  test("each name keeps its own stopped session: a plain send resumes the default one, and any is found by its name or label", () => {
    const stateDir = join(root, "state-named");
    const now = Date.parse("2026-11-21T12:00:00.000Z");
    const ago = (min: number) => new Date(now - min * 60_000);
    recordSpawnedSession(stateDir, rec("aaaa1111", { pid: 5001 }));
    recordSpawnedSession(stateDir, rec("bbbb2222", { pid: 5002, name: "claude(ws-a-docs-x)", label: "docs" }));
    recordSpawnedSession(stateDir, rec("cccc3333", { pid: 5003, name: "claude(ws-a-tests-x)", label: "tests" }));
    markSpawnedSessionStopped(stateDir, "aaaa1111", ago(30));
    markSpawnedSessionStopped(stateDir, "bbbb2222", ago(20));
    // Stopping one leaves the others' records as they are, running or stopped.
    expect(readSpawnedSessions(stateDir).map((s) => [s.id, !!s.stoppedAt])).toEqual([["cccc3333", false], ["aaaa1111", true], ["bbbb2222", true]]);
    expect(stoppedSessions(stateDir, now).map((s) => s.id)).toEqual(["bbbb2222", "aaaa1111"]);
    // A plain send means the default session, though a labelled one stopped later.
    expect(resumableSession(stateDir, 3600, now)?.id).toBe("aaaa1111");
    // By label, in any case, or by full name; whenever it stopped.
    expect(stoppedSessionNamed(stateDir, "docs", now)?.id).toBe("bbbb2222");
    expect(stoppedSessionNamed(stateDir, "DOCS", now)?.id).toBe("bbbb2222");
    expect(stoppedSessionNamed(stateDir, "claude(ws-a-docs-x)", now)?.id).toBe("bbbb2222");
    expect(stoppedSessionNamed(stateDir, "claude(ws-a-x)", now + 10 * 24 * 3600_000)?.id).toBe("aaaa1111");
    expect(resumableSession(stateDir, 3600, now + 10 * 24 * 3600_000)).toBeNull();
    // A running session is not a stopped one, and nobody is not anybody.
    expect(stoppedSessionNamed(stateDir, "tests", now)).toBeNull();
    expect(stoppedSessionNamed(stateDir, "nobody", now)).toBeNull();
    // Started again under its name, a session takes the place of its own
    // stopped record only.
    recordSpawnedSession(stateDir, rec("dddd4444", { pid: 5004, name: "claude(ws-a-docs-x)", label: "docs" }), { now });
    expect(readSpawnedSessions(stateDir).map((s) => s.id).sort()).toEqual(["aaaa1111", "cccc3333", "dddd4444"]);
    // A stopped record's pid is history: a session that happens to be given
    // it takes nobody's record away.
    recordSpawnedSession(stateDir, rec("ffff6666", { pid: 5001, name: "claude(ws-a-other-x)", label: "other" }), { now });
    expect(readSpawnedSessions(stateDir).map((s) => s.id).sort()).toEqual(["aaaa1111", "cccc3333", "dddd4444", "ffff6666"]);
    forgetSpawnedSession(stateDir, "ffff6666");
    // A label addresses its session unless a live session has that very
    // name, which a send would take first; then the full name does.
    expect(addressOf({ name: "claude(ws-a-docs-x)", label: "docs" }, [{ name: "someone" }])).toBe("docs");
    expect(addressOf({ name: "claude(ws-a-docs-x)", label: "docs" }, [{ name: "docs" }])).toBe("claude(ws-a-docs-x)");
    expect(addressOf({ name: "claude(ws-a-x)" }, [])).toBe("claude(ws-a-x)");
    // Past the time Claude Code keeps a conversation, a stopped record is
    // no longer offered, and goes at the next write.
    const later = now + STOPPED_RECORD_KEEP_MS + 3600_000;
    expect(stoppedSessions(stateDir, later)).toEqual([]);
    recordSpawnedSession(stateDir, rec("eeee5555", { pid: 5005, name: "claude(ws-a-more-x)", label: "more" }), { now: later });
    expect(readSpawnedSessions(stateDir).map((s) => s.id).sort()).toEqual(["cccc3333", "dddd4444", "eeee5555"]);
  });

  describe("a session whose `send` was killed while it started", () => {
    let name: string;
    let gone: string;
    beforeAll(() => {
      name = spawnedSessionName(wsA, "docs");
      gone = JSON.stringify({ pid: Bun.spawnSync([process.execPath, "-e", "0"], { windowsHide: true }).pid });
    }, FIXTURE_TEST_TIMEOUT_MS);
    /** What the killed `send` leaves in the records, after what is there. */
    const leave = (stateDir: string, over: Record<string, unknown> = {}) => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(spawnedSessionsFile(stateDir), JSON.stringify([...raw(stateDir), { starting: gone, name, label: "docs", startedAt: new Date().toISOString(), lingerSec: 90, model: "haiku", effort: "low", ...over }]));
    };
    const raw = (stateDir: string): Array<Record<string, unknown>> => { try { return JSON.parse(readFileSync(spawnedSessionsFile(stateDir), "utf-8")); } catch { return []; } };
    const live = (over: Record<string, unknown> = {}) => register(`${sleeper.pid}.json`, { name, kind: "bg", jobId: "abcd1234", ...over });
    const adopt = async (stateDir: string) => {
      const reaped: SpawnedSession[] = [];
      await adoptAbandonedSessions({ cwd: wsA, stateDir, startReaper: (s) => reaped.push(s) });
      return { reaped: reaped.map((r) => r.id), records: readSpawnedSessions(stateDir), starting: raw(stateDir).filter((r) => r.starting).length };
    };
    beforeEach(clearRegistry);

    test("is recorded as it was started, in place of the one it resumed, and gets its reaper", async () => {
      const stateDir = join(root, "state-adopt");
      const stopped = rec("aaaa1111", { name, label: "docs", previous: ["sess-older"] });
      recordSpawnedSession(stateDir, stopped);
      markSpawnedSessionStopped(stateDir, "aaaa1111");
      leave(stateDir, { resumes: stopped });
      // Not up yet: it is waited for, and is no session of ours until then.
      expect(await adopt(stateDir)).toMatchObject({ reaped: [], records: [{ id: "aaaa1111" }], starting: 1 });
      // Another record written meanwhile leaves it there.
      recordSpawnedSession(stateDir, rec("bbbb2222", { name: "claude(ws-a-other-x)", label: "other" }));
      forgetSpawnedSession(stateDir, "bbbb2222");
      live();
      const { reaped, records, starting } = await adopt(stateDir);
      expect(reaped).toEqual(["abcd1234"]);
      expect(records).toEqual([expect.objectContaining({ id: "abcd1234", pid: sleeper.pid, name, label: "docs", lingerSec: 90, model: "haiku", effort: "low", previous: ["sess-older", "sess-aaaa1111"] })]);
      expect(starting).toBe(0);
      expect((await listClaudeSessions({ cwd: wsA, stateDir }))[0].spawned?.id).toBe("abcd1234");
    });

    test("recorded already, still gets a reaper, and keeps its record", async () => {
      const stateDir = join(root, "state-adopt-known");
      leave(stateDir);
      live();
      recordSpawnedSession(stateDir, rec("abcd1234", { name, pid: sleeper.pid!, model: "opus" }));
      expect(await adopt(stateDir)).toMatchObject({ reaped: ["abcd1234"], records: [{ model: "opus" }], starting: 0 });
    });

    test("is not mistaken for one in a terminal, or for one being started now", async () => {
      for (const [what, entry] of [["terminal", { kind: "interactive" }], ["now", {}]] as const) {
        const stateDir = join(root, `state-adopt-not-${what}`);
        leave(stateDir);
        if (what === "now") leave(stateDir, { starting: processLockHolder.self() });
        live(entry);
        expect(await adopt(stateDir)).toMatchObject({ reaped: [], records: [] });
      }
    });

    test("is given up on once no start could take that long", async () => {
      const stateDir = join(root, "state-adopt-old");
      leave(stateDir, { startedAt: new Date(Date.now() - 11 * 60_000).toISOString() });
      live();
      expect(await adopt(stateDir)).toMatchObject({ reaped: [], records: [] });
      // And it goes with the next record written.
      recordSpawnedSession(stateDir, rec("cccc3333"));
      expect(raw(stateDir).map((r) => r.id)).toEqual(["cccc3333"]);
    });
  });

  test("a stopped record's pid never marks a live session as ours", async () => {
    clearRegistry();
    register(`${sleeper.pid}.json`, { name: "someone-elses" });
    const stateDir = join(root, "state-stale-pid");
    // The pid a stopped session once had now belongs to another session.
    recordSpawnedSession(stateDir, rec("dddd4444", { pid: sleeper.pid!, procStart: sleeperStart }));
    expect((await listClaudeSessions({ cwd: wsA, stateDir }))[0].spawned?.id).toBe("dddd4444");
    markSpawnedSessionStopped(stateDir, "dddd4444");
    expect((await listClaudeSessions({ cwd: wsA, stateDir }))[0].spawned).toBeNull();
  });

  test("resuming continues the recorded conversation: `claude --bg --resume <session-id>`, a brief that says so, and the stopped record replaced", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-resume");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: true });
    const stateDir = join(root, "state-resume");
    recordSpawnedSession(stateDir, rec("eeee5555", { model: "sonnet", effort: "low", previous: ["sess-older"] }));
    markSpawnedSessionStopped(stateDir, "eeee5555");
    try {
      const session = await spawnClaudeSession({
        cwd: wsA, stateDir, lingerSec: 60, claudeBin: fake.bin, startReaper: () => {},
        resume: resumableSession(stateDir, 3600)!, model: "sonnet", effort: "low",
      });
      const args = readFileSync(fake.argsLog, "utf-8").trimEnd().split("\n");
      expect(args.slice(0, 3)).toEqual(["--bg", "-n", spawnedSessionName(wsA)]);
      expect(args[args.indexOf("--resume") + 1]).toBe("sess-eeee5555");
      // A resumed session is a new process: mode, settings and the choice of
      // model are passed again, as for a new one.
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("auto");
      expect(args).toContain("--settings");
      expect(args[args.indexOf("--model") + 1]).toBe("sonnet");
      expect(args[args.length - 1]).toBe(resumedSessionBrief());
      expect(args[args.length - 1]).toContain("your conversation so far is intact");
      // One record again: the running session, under its new job id.
      expect(readSpawnedSessions(stateDir)).toEqual([expect.objectContaining({ id: "deadbeef", pid: session.pid, model: "sonnet" })]);
      expect(readSpawnedSessions(stateDir)[0].stoppedAt).toBeUndefined();
      // Claude Code gives the resumed session an id of its own; the record
      // keeps the ones its conversation had, which earlier tasks name.
      const record = readSpawnedSessions(stateDir)[0];
      expect(record.sessionId).not.toBe("sess-eeee5555");
      expect(record.previous).toEqual(["sess-older", "sess-eeee5555"]);
      expect(holdsConversation(record, "sess-eeee5555")).toBe(true);
      expect(holdsConversation(record, "sess-older")).toBe(true);
      expect(holdsConversation(record, "sess-of-another")).toBe(false);
    } finally {
      await killSleeper(fake);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);
});

describe("spawn helpers", () => {
  test("parseBackgroundId reads claude --bg's announcement", () => {
    expect(parseBackgroundId("Starting background service…\nbackgrounded · f1c306d5 · codex-probe\n  claude agents")).toBe("f1c306d5");
    expect(parseBackgroundId("something else")).toBeNull();
    // With FORCE_COLOR set Claude Code colours the id even into a pipe, and
    // the session is running by then: unread, it would have no record.
    expect(parseBackgroundId("backgrounded · \x1b[36mf1c306d5\x1b[39m · codex-probe")).toBe("f1c306d5");
  });

  test("what a job's state file says: its session, and the work Claude Code counts in flight", () => {
    const jobs = join(root, "jobs-helpers");
    const previous = process.env.CODEX_COLLAB_JOBS_DIR;
    process.env.CODEX_COLLAB_JOBS_DIR = jobs;
    const job = (id: string, state: unknown) => {
      mkdirSync(join(jobs, id), { recursive: true });
      writeFileSync(join(jobs, id, "state.json"), JSON.stringify(state));
    };
    try {
      job("aaaa0001", { sessionId: "aaaa0001-0000-4000-8000-000000000000", inFlight: { tasks: 0, queued: 0, kinds: [], drainableMonitors: 0 } });
      expect(jobSessionId("aaaa0001")).toBe("aaaa0001-0000-4000-8000-000000000000");
      expect(jobHasWorkInFlight("aaaa0001")).toBe(false);
      // A monitor or an MCP task leaves the registry saying idle; this is
      // where it shows.
      job("aaaa0002", { inFlight: { tasks: 1, queued: 0, kinds: ["monitor_mcp"], drainableMonitors: 0 } });
      expect(jobHasWorkInFlight("aaaa0002")).toBe(true);
      // Monitors Claude Code would drain on retiring the session do not hold it.
      job("aaaa0003", { inFlight: { tasks: 1, queued: 0, kinds: ["monitor_mcp"], drainableMonitors: 1 } });
      expect(jobHasWorkInFlight("aaaa0003")).toBe(false);
      job("aaaa0004", { inFlight: { tasks: 0, queued: 1, kinds: [] } });
      expect(jobHasWorkInFlight("aaaa0004")).toBe(true);
      // A session cron (a /loop, a scheduled wakeup) holds it with nothing running.
      job("aaaa0005", { inFlight: { tasks: 0, queued: 0, kinds: ["session_cron"] } });
      expect(jobHasWorkInFlight("aaaa0005")).toBe(true);
      // No file, no field, or a shape we do not know: no evidence either way.
      expect(jobHasWorkInFlight("aaaa0006")).toBe(false);
      job("aaaa0007", { state: "idle" });
      expect(jobHasWorkInFlight("aaaa0007")).toBe(false);
      expect(jobSessionId("aaaa0007")).toBeNull();
      // A job Claude Code has settled — done, failed or stopped, and not at
      // work — keeps the counts it had: a message it has since handled stays
      // queued there. Those hold nothing. New work makes the job active again.
      for (const state of ["done", "failed", "stopped"]) {
        job("aaaa0008", { state, tempo: "idle", inFlight: { tasks: 0, queued: 1, kinds: [] } });
        expect(jobHasWorkInFlight("aaaa0008")).toBe(false);
      }
      job("aaaa0009", { state: "done", tempo: "active", inFlight: { tasks: 0, queued: 1, kinds: [] } });
      expect(jobHasWorkInFlight("aaaa0009")).toBe(true);
      job("aaaa000a", { state: "working", tempo: "idle", inFlight: { tasks: 0, queued: 1, kinds: [] } });
      expect(jobHasWorkInFlight("aaaa000a")).toBe(true);
      expect(jobHasWorkInFlight("../../etc")).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.CODEX_COLLAB_JOBS_DIR;
      else process.env.CODEX_COLLAB_JOBS_DIR = previous;
    }
  });

  test("a model is a name `claude --model` can take, an effort one of Claude's levels, and a choice reads plainly", () => {
    for (const ok of ["haiku", "claude-opus-5", "claude-opus-5[1m]", "us.anthropic.claude-sonnet-5:0"]) expect(isModelName(ok)).toBe(true);
    for (const bad of ["", "rm -rf /", "opus;ls", "$(x)", 5, undefined]) expect(isModelName(bad)).toBe(false);
    expect(CLAUDE_EFFORTS.every(isClaudeEffort)).toBe(true);
    // Codex's levels that Claude has no name for.
    for (const bad of ["none", "minimal", "ultra", "", undefined]) expect(isClaudeEffort(bad)).toBe(false);
    expect(describeModelChoice()).toBe("the user's Claude Code default model and effort");
    expect(describeModelChoice("opus", "high")).toBe("opus, high effort");
    expect(describeModelChoice("haiku")).toBe("haiku, the user's Claude Code default effort");
    expect(describeModelChoice(undefined, "low")).toBe("the user's Claude Code default model, low effort");
    // `config spawn-effort`: unset is ours, `auto` is Claude Code's, and a
    // value that is no level (hand-edited) is ours as well.
    expect(DEFAULT_SPAWN_EFFORT).toBe("high");
    expect(spawnEffortFor(undefined)).toBe("high");
    expect(spawnEffortFor("xhigh")).toBe("xhigh");
    expect(spawnEffortFor("auto")).toBeUndefined();
    expect(spawnEffortFor("ultra")).toBe("high");
    for (const ok of [...CLAUDE_EFFORTS, "auto"]) expect(isSpawnEffortSetting(ok)).toBe(true);
    for (const bad of ["ultra", "", 3, undefined]) expect(isSpawnEffortSetting(bad)).toBe(false);
    // Most capable first, by alias: nothing here names a version.
    expect(CLAUDE_MODEL_TIERS.map((t) => t.alias)).toEqual(["fable", "opus", "sonnet"]);
  });

  test("the compaction window a started session takes is what Claude Code accepts", () => {
    // `claude --autocompact` takes auto, or 100k-1M as a number, `500k`, or
    // `500` as shorthand; anything else it refuses at the command line, which
    // would fail the spawn rather than start a session on the wrong window.
    for (const ok of ["auto", "500k", "500", "100k", "1000k", "200000", "1000000"]) expect(isAutocompactWindow(ok)).toBe(true);
    for (const bad of ["5000", "99k", "2000k", "2000000", "", "lots", "500kb", "-500k", 500000, null]) expect(isAutocompactWindow(bad)).toBe(false);
  });

  test("spawnedSessionName mirrors the front door's shape", () => {
    expect(spawnedSessionName(wsA)).toMatch(/^claude\(ws-a-[0-9a-f]{6}\)$/);
    expect(spawnedSessionName(join(wsA, "sub"))).toBe(spawnedSessionName(wsA));
    // A label goes between the workspace and the hash, and is never cut: the
    // workspace's part gives way to keep the name within forty characters.
    expect(spawnedSessionName(wsA, "docs")).toMatch(/^claude\(ws-a-docs-[0-9a-f]{6}\)$/);
    const long = join(root, "a-workspace-with-quite-a-long-name");
    mkdirSync(long, { recursive: true });
    const longest = spawnedSessionName(long, "sixteen-chars-ab");
    expect(longest).toMatch(/^claude\(a-worksp-sixteen-chars-ab-[0-9a-f]{6}\)$/);
    expect(longest.length).toBe(40);
    expect(spawnedSessionName(long).length).toBe(40);
  });

  test("a label is lowercase letters, digits and dashes, short, and never shaped like a task id", () => {
    for (const ok of ["docs", "login-bug", "review2", "a", "sixteen-chars-ab"]) expect(sessionLabel(ok)).toBe(ok);
    // Given in capitals, it is kept in lowercase.
    expect(sessionLabel("Login-Bug")).toBe("login-bug");
    for (const bad of ["", "login bug", "fix_it", "-x", "x-", "2fast", "a.b", "a/b", "seventeen-chars-a", "deadbeef", "DEADBEEF", "cafe0001"]) {
      expect(sessionLabel(bad)).toBeNull();
    }
    // Hex of another length is no task id.
    expect(sessionLabel("cafe")).toBe("cafe");
    expect(sessionLabel("deadbeef0")).toBe("deadbeef0");
  });

  test("spawnEnv drops the Claude child markers and Codex's command markers, nothing else", () => {
    const env = spawnEnv({
      PATH: "/bin", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_HARBOR_KITE: "1", CLAUDE_CODE_SESSION_ID: "x",
      CODEX_SANDBOX: "seatbelt", CODEX_SANDBOX_NETWORK_DISABLED: "1", CODEX_THREAD_ID: "0199-abc", CODEX_SESSION_ID: "0199-abc", CODEX_CI: "1", CODEX_HOME: "/h/.codex",
    });
    for (const k of CLAUDE_CHILD_MARKERS) expect(env[k]).toBeUndefined();
    for (const k of CODEX_COMMAND_MARKERS) expect(env[k]).toBeUndefined();
    expect(env.PATH).toBe("/bin");
    expect(env.CLAUDE_CODE_HARBOR_KITE).toBe("1");
    // Where Codex keeps its config is the user's setting, not a marker.
    expect(env.CODEX_HOME).toBe("/h/.codex");
  });

  test("the brief names the workspace and asks for a reply by SendMessage that carries everything, and little after it", () => {
    const brief = spawnedSessionBrief("/work/repo");
    expect(brief).toContain("/work/repo");
    expect(brief).toContain("Answer a message by replying to its sender with SendMessage, and write to that address later with anything the thread should know.");
    // Resumed or new, the session is told its first word back is the reply,
    // that the reply is all the Codex session gets, and to end its turn with
    // a line at most after it.
    for (const said of [brief, resumedSessionBrief()]) {
      expect(said).toContain("The first thing you send a Codex thread after its message is taken as the reply, and the reply is all the Codex session receives, so put everything the answer needs in it; after sending it, end your turn with one short line at most, such as \"Replied.\"");
    }
    expect(resumedSessionBrief()).toContain("you answer with SendMessage as before");
  });

  test("the brief's own turn ends at once: no one to reply to yet, and nothing to read or run", () => {
    // Told to reply now, a session went looking for a sender; told to read
    // the workspace as needed, it read it before any message came (#48).
    for (const said of [spawnedSessionBrief("/work/repo"), resumedSessionBrief()]) {
      expect(said.endsWith("No message has come yet, so there is no one to send anything to and nothing to read or run: end this turn now with the single word \"Ready.\" in your own output.")).toBe(true);
      expect(said).not.toMatch(/Reply now|as needed/);
    }
    expect(spawnedSessionBrief("/w")).toContain("When a message needs the workspace, read it.");
    expect(resumedSessionBrief()).toContain("when a message needs it, look again");
  });
});

/** A fake `claude` on PATH: `--bg` announces an id and registers a live
 *  entry (backed by a sleeper it starts); `stop <id>` records the call.
 *  `removeOnStop` removes the session's entry after logging the stop.
 *  `jobSessionId` is written to the job's state
 *  file, as Claude Code writes the session a job runs. */
function installFakeClaude(
  dir: string,
  opts: {
    register: boolean;
    ticks?: boolean;
    removeOnStop?: string;
    jobSessionId?: string;
    refuseAutocompact?: string;
    refuse?: string;
    trustGate?: boolean;
    spawnDelayMs?: number;
    postHoldDelayMs?: number;
    holdExitDelayMs?: number;
    stopFile?: string;
  },
): FakeClaudeHandle {
  const stopLog = join(dir, "stop.log");
  // One line per `--bg`, refused or not.
  const bgLog = join(dir, "bg.log");
  // `trustGate`: refuse, as Claude Code 2.1.281 does, unless its config
  // (the test's) trusts the folder.
  const gate = opts.trustGate
    ? `
    if ! FAKE_CWD="$cwd" bun -e 'const c = JSON.parse(require("fs").readFileSync(process.env.CODEX_COLLAB_CLAUDE_CONFIG, "utf8")); process.exit(c.projects?.[process.env.FAKE_CWD]?.hasTrustDialogAccepted === true ? 0 : 1)'; then
      echo "Workspace not trusted. Run \\\`claude\\\` in $cwd once and accept the trust prompt, then retry." >&2; exit 1
    fi`
    : "";
  const pidFile = join(dir, "sleeper.pid");
  const holdPidFile = join(dir, "hold.pids");
  const stopFile = opts.stopFile ?? join(dir, ".stop");
  // One argument per line, as `--bg` received them.
  const argsLog = join(dir, "args.log");
  const bin = join(dir, onWindows ? "claude.exe" : "claude");
  const handle: FakeClaudeHandle = {
    dir, bin, stopLog, pidFile, holdPidFile, stopFile, argsLog, bgLog,
    handledPids: new Set(),
    cleanup: (cleanupOpts) => cleanupFakeClaude(handle, cleanupOpts),
  };
  testFixtures.add(handle);
  allFixtures.add(handle);
  if (onWindows) {
    linkSync(join(root, "claude.exe"), bin);
    writeFileSync(join(dir, "fake-claude.json"), JSON.stringify({ ...opts, stopFile }));
    return handle;
  }
  // `ticks`: the start time as Claude Code records it on Linux — field 22
  // of /proc/<pid>/stat, counted from the last ")" as the reader does.
  const startLine = opts.ticks
    ? `start=$(sed 's/.*) //' "/proc/$pid/stat" | cut -d' ' -f20)`
    : `start=$(TZ=UTC LC_ALL=C ps -o lstart= -p "$pid" | sed 's/^ *//;s/ *$//')`;
  const interruptibleSleep = (ms: number) =>
    `\n    sleep ${(ms / 1000).toFixed(3)} & _sp=$!; trap 'kill "$_sp" 2>/dev/null; exit 143' TERM INT; wait "$_sp"; trap - TERM INT`;
  const spawnDelayLine = opts.spawnDelayMs ? interruptibleSleep(opts.spawnDelayMs) : "";
  const postHoldDelayLine = opts.postHoldDelayMs ? interruptibleSleep(opts.postHoldDelayMs) : "";
  const holdScript = join(dir, "hold.sh");
  const holdExitSec = opts.holdExitDelayMs ? (opts.holdExitDelayMs / 1000).toFixed(3) : "";
  writeFileSync(holdScript, `#!/bin/sh
if [ -r "/proc/$$/stat" ]; then
  _s=$(sed 's/.*) //' "/proc/$$/stat" | cut -d' ' -f20)
else
  _s=$(TZ=UTC LC_ALL=C ps -o lstart= -p "$$" | sed 's/^ *//;s/ *$//')
fi
printf '%s\\t%s\\n' "$$" "$_s" >> "${holdPidFile}"
${holdExitSec ? `trap 'sleep ${holdExitSec}; exit 0' TERM
while [ ! -e "${stopFile}" ]; do sleep 0.05; done
sleep ${holdExitSec}` : `exec sleep 300`}
`);
  chmodSync(holdScript, 0o755);
  const holdCmd = `"${holdScript}"`;
  const registerBlock = opts.register
    ? `
    ${holdCmd} </dev/null >/dev/null 2>&1 &
    pid=$!${postHoldDelayLine}
    echo "$pid" >> "${pidFile}"
    ${startLine}
    printf '{"pid":%s,"sessionId":"s","cwd":"%s","startedAt":%s,"procStart":"%s","version":"2.1.261","peerProtocol":1,"kind":"bg","entrypoint":"cli","messagingSocketPath":"/tmp/cc-socks/%s.sock","name":"%s","nameSource":"peer","status":"idle","updatedAt":%s,"statusUpdatedAt":%s}' \\
      "$pid" "$cwd" "$(date +%s)000" "$start" "$pid" "$name" "$(date +%s)000" "$(date +%s)000" > "$CODEX_COLLAB_SESSIONS_DIR/$pid.json"`
    : "";
  writeFileSync(bin, `#!/bin/sh
case "$1" in
  --bg)
    name="$3"
    cwd="$(pwd)"
    echo bg >> "${bgLog}"
    for a in "$@"; do printf '%s\\n' "$a"; done > "${argsLog}"${gate}${opts.refuseAutocompact ? `
    for a in "$@"; do if [ "$a" = "--autocompact" ]; then echo '${opts.refuseAutocompact}' >&2; exit 1; fi; done` : ""}${opts.refuse ? `
    printf '%s\\n' '${opts.refuse}' >&2; exit 1` : ""}
    echo "Starting background service…"
    echo "backgrounded · deadbeef · $name"${opts.jobSessionId ? `
    mkdir -p "$CODEX_COLLAB_JOBS_DIR/deadbeef"
    printf '{"sessionId":"%s"}' "${opts.jobSessionId}" > "$CODEX_COLLAB_JOBS_DIR/deadbeef/state.json"` : ""}${spawnDelayLine}${registerBlock}
    ;;
  stop)
    echo "stop $2" >> "${stopLog}"
    ${opts.removeOnStop ? `rm -f '${opts.removeOnStop}'` : ""}
    ;;
esac
`);
  chmodSync(bin, 0o755);
  return handle;
}

/** The test's Codex config: each folder's trust level. */
function writeCodexTrust(entries: Record<string, string>): void {
  writeFileSync(join(process.env.CODEX_HOME!, "config.toml"), Object.entries(entries).map(([path, level]) => `[projects.${JSON.stringify(path)}]\ntrust_level = "${level}"\n`).join("\n"));
}

/** The test's Claude Code config, written and read back. */
function writeClaudeConfig(config: Record<string, unknown>): void {
  writeFileSync(process.env.CODEX_COLLAB_CLAUDE_CONFIG!, JSON.stringify(config, null, 2));
}
function readClaudeConfig(): { projects: Record<string, unknown>; [key: string]: unknown } {
  return JSON.parse(readFileSync(process.env.CODEX_COLLAB_CLAUDE_CONFIG!, "utf-8"));
}

async function killSleeper(target: FakeClaudeHandle): Promise<void> {
  await cleanupFakeClaude(target);
}

describe("spawnClaudeSession", () => {
  test("starts the session, waits for its registration, records it, arms the reaper", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-ok");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: true });
    const stateDir = join(root, "state-spawn-ok");
    const reaped: Array<{ session: SpawnedSession; cwd: string }> = [];
    try {
      const session = await spawnClaudeSession({
        cwd: wsA, stateDir, lingerSec: 42, claudeBin: fake.bin,
        startReaper: (s, cwd) => reaped.push({ session: s, cwd }),
      });
      expect(session.name).toBe(spawnedSessionName(wsA));
      expect(session.kind).toBe("bg");
      expect(session.spawned).toEqual(expect.objectContaining({ id: "deadbeef", lingerSec: 42 }));
      expect(readSpawnedSessions(stateDir).map((s) => s.id)).toEqual(["deadbeef"]);
      expect(reaped).toHaveLength(1);
      expect(reaped[0].cwd).toBe(wsA);
      expect(reaped[0].session.id).toBe("deadbeef");
      // The workspace's listing now shows it as ours.
      expect((await listClaudeSessions({ cwd: wsA, stateDir }))[0].spawned?.id).toBe("deadbeef");
      // Started to do work: a mode that lets it act with nobody attached,
      // and — for this session alone — edits in the tree it shares with
      // Codex rather than parked in a worktree of its own, and compaction
      // that runs by itself, since nobody is there to run it by hand.
      const args = readFileSync(fake.argsLog, "utf-8").trimEnd().split("\n");
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("auto");
      expect(JSON.parse(args[args.indexOf("--settings") + 1])).toEqual({ worktree: { bgIsolation: "none" }, autoCompactEnabled: true });
      // Compacts at a window it can afford rather than at the largest the
      // model allows: a long-lived session pays for its context every turn.
      expect(args[args.indexOf("--autocompact") + 1]).toBe("500k");
      // The name stays where `claude -n` reads it, and the brief comes last.
      expect(args.slice(0, 3)).toEqual(["--bg", "-n", spawnedSessionName(wsA)]);
      expect(args[args.length - 1]).toContain("started by codex-collab");
    } finally {
      await killSleeper(fake);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test.skipIf(process.platform !== "linux")("a session that registers the way Claude Code does on Linux is found, and its recorded identity is the entry's own", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-ticks");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: true, ticks: true });
    const stateDir = join(root, "state-spawn-ticks");
    try {
      // Before the two representations were reconciled this timed out: the
      // entry's clock ticks never equalled `ps -o lstart=`.
      const session = await spawnClaudeSession({
        cwd: wsA, stateDir, lingerSec: 60, claudeBin: fake.bin, startReaper: () => {}, registerTimeoutMs: 5000,
      });
      expect(session.verified).toBe(true);
      const record = session.spawned!;
      expect(record.procStart).toMatch(/^\d+$/);
      // The reaper compares the record against the registry entry: recorded
      // in any other representation, every look would read "gone" and the
      // session would be forgotten without ever being stopped.
      const entry = JSON.parse(readFileSync(join(registry, `${session.pid}.json`), "utf-8"));
      expect(record.procStart).toBe(entry.procStart);
      expect(reaperVerdict(entry, session.pid, 3600, Date.now(), { procStart: record.procStart, sessionId: record.sessionId })).toBe("wait");
    } finally {
      await killSleeper(fake);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a session that never registers is reported with how to look at it", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-silent");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: false });
    await expect(spawnClaudeSession({ cwd: wsA, stateDir: join(root, "state-spawn-silent"), claudeBin: fake.bin, registerTimeoutMs: 600, startReaper: () => {} }))
      .rejects.toThrow(/did not register.*claude logs deadbeef/s);
    // Nothing would ever reap it: it is stopped again right away.
    expect(readFileSync(fake.stopLog, "utf-8")).toBe("stop deadbeef\n");
    // Settled, if badly: there is nothing for a later command to take over.
    expect(existsSync(spawnedSessionsFile(join(root, "state-spawn-silent")))).toBe(false);
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("the entry waited for is the new job's own session, whatever else wears its name", async () => {
    clearRegistry();
    // Another entry under the same name, listed ahead of the new one — a
    // session this workspace started earlier that Claude Code brought back.
    register(`${sleeper.pid}.json`, { name: spawnedSessionName(wsA), kind: "interactive", sessionId: "00000000-0000-4000-8000-00000000dead" });
    const dir = join(root, "fake-claude-job-session");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: true, jobSessionId: "s" });
    try {
      const session = await spawnClaudeSession({
        cwd: wsA, stateDir: join(root, "state-spawn-job"), lingerSec: 60, claudeBin: fake.bin, startReaper: () => {}, registerTimeoutMs: 5000,
      });
      expect(session.sessionId).toBe("s");
      expect(session.pid).not.toBe(sleeper.pid);
      expect(session.spawned?.sessionId).toBe("s");
    } finally {
      await killSleeper(fake);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a Claude Code without --autocompact starts the session without it; another failure is not taken for that", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-old");
    mkdirSync(dir, { recursive: true });
    const old = installFakeClaude(dir, { register: true, refuseAutocompact: "error: unknown option '--autocompact'" });
    try {
      const session = await spawnClaudeSession({ cwd: wsA, stateDir: join(root, "state-spawn-old"), lingerSec: 60, claudeBin: old.bin, startReaper: () => {}, registerTimeoutMs: 5000 });
      expect(session.spawned?.id).toBe("deadbeef");
      expect(readFileSync(old.argsLog, "utf-8").split("\n")).not.toContain("--autocompact");
    } finally {
      await killSleeper(old);
    }
    // The settings on the same command line say autoCompactEnabled: an error
    // that echoes them is some other failure, and is reported as itself.
    clearRegistry();
    const dir2 = join(root, "fake-claude-bad-settings");
    mkdirSync(dir2, { recursive: true });
    const bad = installFakeClaude(dir2, { register: true, refuseAutocompact: "Invalid settings: autoCompactEnabled is not allowed here" });
    try {
      await expect(spawnClaudeSession({ cwd: wsA, stateDir: join(root, "state-spawn-bad"), lingerSec: 60, claudeBin: bad.bin, startReaper: () => {}, registerTimeoutMs: 5000 }))
        .rejects.toThrow(/Invalid settings: autoCompactEnabled/);
      expect(readFileSync(bad.argsLog, "utf-8").split("\n")).toContain("--autocompact");
    } finally {
      await killSleeper(bad);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a folder Claude Code has not trusted is refused with the folder and the reason, and nothing is recorded", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-untrusted");
    mkdirSync(dir, { recursive: true });
    // What Claude Code 2.1.281 prints for `claude --bg` in such a folder.
    const said = `Workspace not trusted. Run \`claude\` in ${wsA} once and accept the trust prompt, then retry.`;
    const fake = installFakeClaude(dir, { register: false, refuse: said });
    const stateDir = join(root, "state-spawn-untrusted");
    const refused = spawnClaudeSession({ cwd: wsA, stateDir, lingerSec: 60, claudeBin: fake.bin, startReaper: () => {}, registerTimeoutMs: 5000 });
    await expect(refused).rejects.toBeInstanceOf(WorkspaceNotTrustedError);
    // Named as it is on disk — as Claude Code names it — which on macOS is
    // under /private: /var, where the temp folders are, links there.
    await expect(refused).rejects.toThrow(`Claude Code will not start a session in ${resolveWorkspaceDir(wsA)}, because the folder is not trusted.`);
    await expect(refused).rejects.toThrow("only they can agree to that.");
    await expect(refused).rejects.toThrow(`Claude Code says: ${said}`);
    expect(readSpawnedSessions(stateDir)).toEqual([]);
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("with spawn-trust codex, a folder Codex trusts is marked trusted in Claude Code, and the session starts", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-trust-carried");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: true, trustGate: true });
    const folder = resolveWorkspaceDir(wsA);
    writeCodexTrust({ [folder]: "trusted" });
    writeClaudeConfig({ numStartups: 7, projects: { [wsB]: { hasTrustDialogAccepted: true } } });
    try {
      const session = await spawnClaudeSession({ cwd: join(wsA, "sub"), stateDir: join(root, "state-spawn-carried"), lingerSec: 60, claudeBin: fake.bin, startReaper: () => {}, registerTimeoutMs: 5000, spawnTrust: "codex" });
      expect(session.spawned?.id).toBe("deadbeef");
      // The workspace's root, as Claude Code is started in it; the rest of
      // the file as it was.
      expect(readClaudeConfig()).toEqual({ numStartups: 7, projects: { [wsB]: { hasTrustDialogAccepted: true }, [claudeProjectKey(folder)]: { hasTrustDialogAccepted: true } } });
      // Refused once; started on the second try.
      expect(readFileSync(fake.bgLog, "utf-8")).toBe("bg\nbg\n");
    } finally {
      await killSleeper(fake);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("with spawn-trust codex, a folder Codex has not trusted is refused, says so, and nothing is written", async () => {
    clearRegistry();
    const folder = resolveWorkspaceDir(wsA);
    for (const [name, codex, says] of [
      ["none", {}, `Codex has not trusted ${folder} either`],
      ["untrusted", { [folder]: "untrusted" }, `Codex has ${folder} as untrusted`],
    ] as const) {
      const dir = join(root, `fake-claude-trust-${name}`);
      mkdirSync(dir, { recursive: true });
      const fake = installFakeClaude(dir, { register: true, trustGate: true });
      writeCodexTrust(codex);
      writeClaudeConfig({ projects: {} });
      const refused = spawnClaudeSession({ cwd: wsA, stateDir: join(root, `state-spawn-trust-${name}`), lingerSec: 60, claudeBin: fake.bin, startReaper: () => {}, registerTimeoutMs: 5000, spawnTrust: "codex" });
      await expect(refused).rejects.toBeInstanceOf(WorkspaceNotTrustedError);
      await expect(refused).rejects.toThrow(says);
      expect(readClaudeConfig()).toEqual({ projects: {} });
      expect(readFileSync(fake.bgLog, "utf-8")).toBe("bg\n");
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a folder Claude Code refuses after its trust was carried over is reported as such, and not tried a third time", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-trust-still");
    mkdirSync(dir, { recursive: true });
    const folder = resolveWorkspaceDir(wsA);
    const fake = installFakeClaude(dir, { register: true, refuse: `Workspace not trusted. Run \`claude\` in ${folder} once and accept the trust prompt, then retry.` });
    writeCodexTrust({ [folder]: "trusted" });
    writeClaudeConfig({ projects: {} });
    const refused = spawnClaudeSession({ cwd: wsA, stateDir: join(root, "state-spawn-trust-still"), lingerSec: 60, claudeBin: fake.bin, startReaper: () => {}, registerTimeoutMs: 5000, spawnTrust: "codex" });
    await expect(refused).rejects.toBeInstanceOf(WorkspaceNotTrustedError);
    await expect(refused).rejects.toThrow(`codex-collab had just marked it trusted in ${process.env.CODEX_COLLAB_CLAUDE_CONFIG}, as Codex trusts it (spawn-trust codex), and Claude Code refused it all the same.`);
    expect(readFileSync(fake.bgLog, "utf-8")).toBe("bg\nbg\n");
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a folder Claude Code's config already marks trusted, refused all the same, is said so and not tried again", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-trust-already");
    mkdirSync(dir, { recursive: true });
    const folder = resolveWorkspaceDir(wsA);
    const fake = installFakeClaude(dir, { register: true, refuse: `Workspace not trusted. Run \`claude\` in ${folder} once and accept the trust prompt, then retry.` });
    writeCodexTrust({ [folder]: "trusted" });
    writeClaudeConfig({ projects: { [claudeProjectKey(folder)]: { hasTrustDialogAccepted: true } } });
    const refused = spawnClaudeSession({ cwd: wsA, stateDir: join(root, "state-spawn-trust-already"), lingerSec: 60, claudeBin: fake.bin, startReaper: () => {}, registerTimeoutMs: 5000, spawnTrust: "codex" });
    await expect(refused).rejects.toThrow(`Codex trusts ${folder}, and ${process.env.CODEX_COLLAB_CLAUDE_CONFIG} already marks it trusted, yet Claude Code refused it (spawn-trust codex).`);
    await expect(refused).rejects.not.toThrow("marked it trusted in");
    expect(readFileSync(fake.bgLog, "utf-8")).toBe("bg\n");
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("with spawn-trust off, nothing is written, and the refusal says Codex trusts the folder", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-trust-off");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: true, trustGate: true });
    const folder = resolveWorkspaceDir(wsA);
    writeCodexTrust({ [folder]: "trusted" });
    writeClaudeConfig({ projects: {} });
    for (const spawnTrust of [undefined, "off"] as const) {
      const refused = spawnClaudeSession({ cwd: wsA, stateDir: join(root, "state-spawn-trust-off"), lingerSec: 60, claudeBin: fake.bin, startReaper: () => {}, registerTimeoutMs: 5000, spawnTrust });
      await expect(refused).rejects.toThrow("Codex trusts this folder; the user can have codex-collab mark the folders Codex trusts as trusted in Claude Code by running `codex-collab config spawn-trust codex` in their own terminal.");
    }
    expect(readClaudeConfig()).toEqual({ projects: {} });
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a missing claude binary is a plain message, not a stack", async () => {
    await expect(spawnClaudeSession({ cwd: wsA, stateDir: join(root, "state-spawn-none"), claudeBin: join(root, "no-such-claude"), startReaper: () => {} }))
      .rejects.toThrow(/`claude` is not on PATH/);
  });
});

test.skipIf(process.platform !== "win32")("Windows Claude startup distinguishes an excluded launcher from a missing launcher", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-launcher-"));
  const cwd = join(dir, "profile");
  const bin = join(cwd, "AppData", "Roaming", "npm");
  const launcher = join(bin, "claude.cmd");
  const previousPath = process.env.PATH;
  try {
    mkdirSync(bin, { recursive: true });
    process.env.PATH = bin;
    const opts = { cwd, stateDir: join(dir, "state-spawn-excluded") };
    await expect(spawnClaudeSession(opts)).rejects.toThrow("Could not start a Claude Code session: `claude` is not on PATH.");
    writeFileSync(launcher, "");
    await expect(spawnClaudeSession(opts)).rejects.toThrow(
      `Could not start a Claude Code session: Skipped launcher "${launcher}" because it is inside the target workspace and could be written by sandboxed processes. Install it outside the workspace, or use a project directory instead of your Windows profile as the workspace.`,
    );
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("reaper", () => {
  const idleEntry = (pid: number, extra: Record<string, unknown>) => ({
    pid, procStart: sleeperStart, status: "idle", ...extra,
  });

  test("reaperVerdict: gone, wait, stop", () => {
    const now = 1_000_000_000;
    const pid = sleeper.pid!;
    expect(reaperVerdict(null, pid, 60, now)).toBe("gone");
    expect(reaperVerdict({ pid: pid + 1 }, pid, 60, now)).toBe("gone");
    expect(reaperVerdict({ pid: 999999, procStart: "x" }, 999999, 60, now)).toBe("gone");
    expect(reaperVerdict(idleEntry(pid, { status: "busy", statusUpdatedAt: now - 10_000_000 }), pid, 60, now)).toBe("wait");
    // `shell`: Claude Code's word for idle with a command of its own still
    // running — the background command a turn left behind. Reading it as
    // idleness stopped sessions in the middle of their work.
    expect(reaperVerdict(idleEntry(pid, { status: "shell", statusUpdatedAt: now - 10_000_000 }), pid, 60, now)).toBe("wait");
    // A status from a Claude Code we do not know is not evidence of idleness.
    expect(reaperVerdict(idleEntry(pid, { status: "idle_background", statusUpdatedAt: now - 10_000_000 }), pid, 60, now)).toBe("wait");
    // At a prompt nobody will answer, it is doing nothing: that is reapable.
    expect(reaperVerdict(idleEntry(pid, { status: "waiting", statusUpdatedAt: now - 60_000 }), pid, 60, now)).toBe("stop");
    expect(reaperVerdict(idleEntry(pid, { statusUpdatedAt: now - 30_000 }), pid, 60, now)).toBe("wait");
    expect(reaperVerdict(idleEntry(pid, { statusUpdatedAt: now - 60_000 }), pid, 60, now)).toBe("stop");
    // No status timestamp: idle since it registered.
    expect(reaperVerdict(idleEntry(pid, { startedAt: now - 61_000 }), pid, 60, now)).toBe("stop");
    expect(reaperVerdict(idleEntry(pid, {}), pid, 60, now)).toBe("wait");
    // Another session registered under a recycled pid is not ours.
    expect(reaperVerdict(idleEntry(pid, { statusUpdatedAt: now - 60_000 }), pid, 60, now, { procStart: "Mon Jan  1 00:00:00 2001" })).toBe("gone");
    expect(reaperVerdict(idleEntry(pid, { statusUpdatedAt: now - 60_000, sessionId: "other" }), pid, 60, now, { sessionId: "mine" })).toBe("gone");
    expect(reaperVerdict(idleEntry(pid, { statusUpdatedAt: now - 60_000, sessionId: "mine" }), pid, 60, now, { procStart: sleeperStart, sessionId: "mine" })).toBe("stop");
  });

  test("runReaper stops an idle session through `claude stop` and forgets it", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-reap");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: false });
    const stateDir = join(root, "state-reap");
    // Its own process: the fake `claude stop` only logs, so the reaper's
    // confirming look finds it still registered and signals it.
    const own = trackChild(spawnRegistryHolder());
    const exited = new Promise((r) => own.on("exit", r));
    await new Promise((r) => setTimeout(r, 50));
    const ownStart = procStartOf(own.pid!);
    const session: SpawnedSession = {
      id: "deadbeef", pid: own.pid!, name: "claude(ws-a-x)", startedAt: new Date().toISOString(), lingerSec: 1,
      procStart: ownStart, sessionId: "00000000-0000-4000-8000-000000000001",
    };
    recordSpawnedSession(stateDir, session);
    register(`${own.pid}.json`, { pid: own.pid, procStart: ownStart, kind: "bg", statusUpdatedAt: Date.now() - 5000 });
    const said: string[] = [];
    expect(await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3, log: (line) => said.push(line) })).toBe("stopped");
    expect(said).toEqual(["idle for 1s: stopping it", "stopped; its conversation is kept"]);
    expect(readFileSync(fake.stopLog, "utf-8")).toBe("stop deadbeef\n");
    // Stopped, not forgotten: Claude Code keeps the conversation, and the
    // record is what lets the next `send` resume it.
    const [kept] = readSpawnedSessions(stateDir);
    expect(kept).toEqual(expect.objectContaining({ id: "deadbeef", sessionId: session.sessionId }));
    expect(Date.parse(kept.stoppedAt!)).toBeGreaterThan(Date.now() - 60_000);
    expect(resumableSession(stateDir, 3600)?.id).toBe("deadbeef");
    await exited;
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a session listed on its socket alone is stopped by id, never signalled", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-foreign");
    mkdirSync(dir, { recursive: true });
    const stateDir = join(root, "state-reap-foreign");
    // Stands in for whatever process owns this pid number in OUR domain: the
    // session itself lives in another one, where the number means something
    // else. It must survive the reaper.
    const bystander = trackChild(spawnRegistryHolder());
    await new Promise((r) => setTimeout(r, 50));
    // A real `claude stop` ends the session, and its entry goes with it.
    const fake = installFakeClaude(dir, { register: false, removeOnStop: join(registry, `${bystander.pid}.json`) });
    const socket = await listeningAddress("foreign-reap");
    const session: SpawnedSession = {
      id: "deadbeef", pid: bystander.pid!, name: "claude(ws-a-x)", startedAt: new Date().toISOString(), lingerSec: 1,
      procStart: "236353382", sessionId: "00000000-0000-4000-8000-000000000001",
    };
    recordSpawnedSession(stateDir, session);
    register(`${bystander.pid}.json`, {
      pid: bystander.pid, procStart: "236353382", pidDomain: "linux:m:pid:[4026531836]",
      messagingSocketPath: socket.address, statusUpdatedAt: Date.now() - 5000,
    });
    setProcProbesForTests({ ownDomain: () => "linux:m:pid:[4026533467]" });
    try {
      expect(await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3 })).toBe("stopped");
      // Asked to stop by id — the one handle that means the same everywhere —
      // and no signal for a pid it cannot verify.
      expect(readFileSync(fake.stopLog, "utf-8")).toBe("stop deadbeef\n");
      expect(() => process.kill(bystander.pid!, 0)).not.toThrow();
    } finally {
      setProcProbesForTests(null);
      await terminateChildAndWait(bystander);
      await socket.close();
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a stop that did not take is not recorded as one, and is tried again", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-stop-fails");
    mkdirSync(dir, { recursive: true });
    // `claude stop` that does nothing, for a session in another pid domain:
    // no signal can be sent, and the session stays.
    const fake = installFakeClaude(dir, { register: false });
    const stateDir = join(root, "state-reap-stop-fails");
    const bystander = trackChild(spawnRegistryHolder());
    await new Promise((r) => setTimeout(r, 50));
    const socket = await listeningAddress("stop-fails");
    const session: SpawnedSession = {
      id: "deadbeef", pid: bystander.pid!, name: "claude(ws-a-x)", startedAt: new Date().toISOString(), lingerSec: 1,
      procStart: "236353382", sessionId: "00000000-0000-4000-8000-000000000001",
    };
    recordSpawnedSession(stateDir, session);
    register(`${bystander.pid}.json`, {
      pid: bystander.pid, procStart: "236353382", pidDomain: "linux:m:pid:[4026531836]",
      messagingSocketPath: socket.address, statusUpdatedAt: Date.now() - 5000,
    });
    setProcProbesForTests({ ownDomain: () => "linux:m:pid:[4026533467]" });
    try {
      await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 2 });
      // Marked stopped while it runs, it would read as the user's own session.
      expect(readSpawnedSessions(stateDir)[0].stoppedAt).toBeUndefined();
      expect(readFileSync(fake.stopLog, "utf-8")).toBe("stop deadbeef\nstop deadbeef\n");
    } finally {
      setProcProbesForTests(null);
      await terminateChildAndWait(bystander);
      await socket.close();
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a session Claude Code brought back under a new pid is followed, recorded under it, and stopped once idle", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-respawned");
    mkdirSync(dir, { recursive: true });
    const stateDir = join(root, "state-reap-respawned");
    const sid = "00000000-0000-4000-8000-000000000003";
    // The process it was recorded under has exited…
    const before = deadChild();
    await new Promise((r) => before.on("exit", r));
    // …and the same session runs on as another one.
    const now = trackChild(spawnRegistryHolder());
    await new Promise((r) => setTimeout(r, 50));
    const nowStart = procStartOf(now.pid!);
    const fake = installFakeClaude(dir, { register: false, removeOnStop: join(registry, `${now.pid}.json`) });
    const session: SpawnedSession = {
      id: "deadbee3", pid: before.pid!, name: "claude(ws-a-x)", startedAt: new Date().toISOString(), lingerSec: 1,
      procStart: "1", sessionId: sid,
    };
    recordSpawnedSession(stateDir, session);
    const entry = { pid: now.pid, procStart: nowStart, sessionId: sid, name: "claude(ws-a-x)", kind: "bg", jobId: "deadbee3" };
    try {
      register(`${now.pid}.json`, { ...entry, status: "busy", statusUpdatedAt: Date.now() });
      await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3 });
      // Not taken for gone: still running, under the pid it has now.
      const [followed] = readSpawnedSessions(stateDir);
      expect(followed).toEqual(expect.objectContaining({ id: "deadbee3", pid: now.pid, procStart: nowStart }));
      expect(followed.stoppedAt).toBeUndefined();
      expect(existsSync(fake.stopLog)).toBe(false);
      // Idle past its linger, it is stopped like any other.
      register(`${now.pid}.json`, { ...entry, status: "idle", statusUpdatedAt: Date.now() - 5000 });
      expect(await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3 })).toBe("stopped");
      expect(readFileSync(fake.stopLog, "utf-8")).toBe("stop deadbee3\n");
      expect(readSpawnedSessions(stateDir)[0].stoppedAt).toBeDefined();
    } finally {
      await terminateChildAndWait(now);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("the user's own session continuing the conversation is never followed, listed as ours, or signalled", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-user-resumed");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: false });
    const stateDir = join(root, "state-reap-user-resumed");
    const sid = "00000000-0000-4000-8000-000000000006";
    // The session codex-collab started was stopped outside codex-collab, and
    // the user picked its conversation up in a terminal: same session id.
    const before = deadChild();
    await new Promise((r) => before.on("exit", r));
    const users = trackChild(spawnRegistryHolder());
    const signalled = new Promise((r) => users.on("exit", () => r(true)));
    await new Promise((r) => setTimeout(r, 50));
    const session: SpawnedSession = {
      id: "deadbee6", pid: before.pid!, name: "claude(ws-a-x)", startedAt: new Date().toISOString(), lingerSec: 1,
      procStart: "1", sessionId: sid,
    };
    recordSpawnedSession(stateDir, session);
    register(`${users.pid}.json`, { pid: users.pid, procStart: procStartOf(users.pid!), sessionId: sid, name: "the-users-own", kind: "interactive", status: "idle", statusUpdatedAt: Date.now() - 600_000 });
    try {
      expect((await listClaudeSessions({ cwd: wsA, stateDir })).find((s) => s.name === "the-users-own")?.spawned).toBeNull();
      // Ours is gone; theirs is left alone.
      expect(await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 6 })).toBe("gone");
      expect(existsSync(fake.stopLog)).toBe(false);
      expect(await Promise.race([signalled, new Promise((r) => setTimeout(() => r(false), 200))])).toBe(false);
    } finally {
      await terminateChildAndWait(users);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("at its real poll, the reaper records a stop it made", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-real-poll");
    mkdirSync(dir, { recursive: true });
    const stateDir = join(root, "state-reap-real-poll");
    const own = trackChild(spawnRegistryHolder());
    await new Promise((r) => setTimeout(r, 50));
    const ownStart = procStartOf(own.pid!);
    const fake = installFakeClaude(dir, { register: false, removeOnStop: join(registry, `${own.pid}.json`) });
    const session: SpawnedSession = {
      id: "deadbee8", pid: own.pid!, name: "claude(ws-a-x)", startedAt: new Date().toISOString(), lingerSec: 1,
      procStart: ownStart, sessionId: "00000000-0000-4000-8000-000000000008",
    };
    recordSpawnedSession(stateDir, session);
    register(`${own.pid}.json`, { pid: own.pid, procStart: ownStart, sessionId: session.sessionId, kind: "bg", status: "idle", statusUpdatedAt: Date.now() - 600_000 });
    try {
      // Polling ten seconds apart, as the reaper does: stopped, and recorded
      // as stopped at once — the next `send` resumes it.
      expect(await runReaper(session, stateDir, { pollMs: 10_000, claudeBin: fake.bin, maxRounds: 1 })).toBe("stopped");
      expect(readSpawnedSessions(stateDir)[0].stoppedAt).toBeDefined();
    } finally {
      await terminateChildAndWait(own);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a session that had to be signalled is not stopped if Claude Code brings it back", async () => {
    clearRegistry();
    const sid = "00000000-0000-4000-8000-000000000009";
    const first = trackChild(spawnRegistryHolder());
    await new Promise((r) => setTimeout(r, 50));
    const firstStart = procStartOf(first.pid!);
    const session: SpawnedSession = {
      id: "deadbee9", pid: first.pid!, name: "claude(ws-a-x)", startedAt: new Date().toISOString(), lingerSec: 1,
      procStart: firstStart, sessionId: sid,
    };
    register(`${first.pid}.json`, { pid: first.pid, procStart: firstStart, sessionId: sid, kind: "bg", jobId: "deadbee9", status: "waiting" });
    let second: ChildProcess | null = null;
    try {
      // No `claude` to ask: a signal, which Claude Code takes for a crash —
      // and it brings the job back as a new process.
      const stopping = stopSpawnedSession(session, { claudeBin: "/nonexistent", confirmAfterMs: 20, spacingMs: 20 });
      await new Promise((r) => setTimeout(r, 150));
      second = trackChild(spawnRegistryHolder());
      await new Promise((r) => setTimeout(r, 50));
      register(`${second.pid}.json`, { pid: second.pid, procStart: procStartOf(second.pid!), sessionId: sid, kind: "bg", jobId: "deadbee9", status: "waiting" });
      expect(await stopping).toEqual({ gone: false, signalled: true });
    } finally {
      await terminateChildAndWait(first);
      await terminateChildAndWait(second);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a reaper whose record another has stopped or replaced leaves", async () => {
    clearRegistry();
    const stateDir = join(root, "state-reap-replaced");
    // Whatever answers to that session now: idle past the linger and past the
    // cap, so a reaper still at work would stop it — by signal, `claude` being
    // unavailable.
    const now = trackChild(spawnRegistryHolder());
    const signalled = new Promise((r) => now.on("exit", () => r(true)));
    await new Promise((r) => setTimeout(r, 50));
    const nowStart = procStartOf(now.pid!);
    const session: SpawnedSession = {
      id: "deadbee7", pid: now.pid!, name: "claude(ws-a-x)", startedAt: new Date(Date.now() - 5 * 3600_000).toISOString(), lingerSec: 1,
      procStart: nowStart, sessionId: "00000000-0000-4000-8000-000000000007",
    };
    recordSpawnedSession(stateDir, session);
    register(`${now.pid}.json`, { pid: now.pid, procStart: nowStart, sessionId: session.sessionId, kind: "bg", status: "idle", statusUpdatedAt: Date.now() - 600_000 });
    try {
      // `peers stop`, or a task that found it at a prompt, stopped it.
      markSpawnedSessionStopped(stateDir, "deadbee7");
      expect(await runReaper(session, stateDir, { pollMs: 10, claudeBin: "/nonexistent", maxRounds: 3 })).toBe("gone");
      expect(await Promise.race([signalled, new Promise((r) => setTimeout(() => r(false), 200))])).toBe(false);
    } finally {
      await terminateChildAndWait(now);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("work Claude Code counts in flight holds a session the registry calls idle, at its linger and at its cap", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-inflight");
    mkdirSync(dir, { recursive: true });
    const stateDir = join(root, "state-reap-inflight");
    const own = trackChild(spawnRegistryHolder());
    await new Promise((r) => setTimeout(r, 50));
    const ownStart = procStartOf(own.pid!);
    const fake = installFakeClaude(dir, { register: false, removeOnStop: join(registry, `${own.pid}.json`) });
    const session: SpawnedSession = {
      id: "deadbee4", pid: own.pid!, name: "claude(ws-a-x)", startedAt: new Date(Date.now() - (SPAWN_MAX_LIFETIME_SEC + 60) * 1000).toISOString(),
      lingerSec: 1, procStart: ownStart, sessionId: "00000000-0000-4000-8000-000000000004",
    };
    recordSpawnedSession(stateDir, session);
    register(`${own.pid}.json`, { pid: own.pid, procStart: ownStart, sessionId: session.sessionId, status: "idle", statusUpdatedAt: Date.now() - 600_000 });
    const inFlight = (state: Record<string, unknown>, job: Record<string, unknown> = {}) => {
      mkdirSync(join(jobs, "deadbee4"), { recursive: true });
      writeFileSync(join(jobs, "deadbee4", "state.json"), JSON.stringify({ ...job, inFlight: state }));
    };
    try {
      // A monitor it set, which the registry does not show. Held, and said
      // once for as long as it holds.
      inFlight({ tasks: 1, queued: 0, kinds: ["monitor_mcp"], drainableMonitors: 0 }, { state: "working", tempo: "idle" });
      const said: string[] = [];
      await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3, log: (line) => said.push(line) });
      expect(existsSync(fake.stopLog)).toBe(false);
      expect(readSpawnedSessions(stateDir)[0].stoppedAt).toBeUndefined();
      expect(said).toEqual(["idle, but Claude Code counts work in flight for it: holding it"]);
      // The job is done, and still counts a message queued that it has since
      // handled: Claude Code keeps no counts for a settled job. A session
      // held on that ran for days. Reaped.
      inFlight({ tasks: 0, queued: 1, kinds: [], drainableMonitors: 0 }, { state: "done", tempo: "idle" });
      expect(await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3 })).toBe("stopped");
    } finally {
      await terminateChildAndWait(own);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a reaper's log has a line per change, and goes when the reaper sees its session through", () => {
    const stateDir = join(root, "state-reaper-log");
    const { log, remove, file } = reaperLog(stateDir, "abcdef31");
    expect(file).toBe(join(stateDir, "reapers", `abcdef31-${process.pid}.log`));
    log("watching");
    log("stopped");
    expect(readFileSync(file, "utf-8")).toMatch(/^\S+ watching\n\S+ stopped\n$/);
    remove();
    expect(existsSync(file)).toBe(false);
  });

  test("the lifetime cap stops a session its linger never reaches, and never one that is busy", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-cap");
    mkdirSync(dir, { recursive: true });
    const stateDir = join(root, "state-reap-cap");
    const own = trackChild(spawnRegistryHolder());
    await new Promise((r) => setTimeout(r, 50));
    const ownStart = procStartOf(own.pid!);
    const fake = installFakeClaude(dir, { register: false, removeOnStop: join(registry, `${own.pid}.json`) });
    // An hour's linger that was never reached, four hours after it started.
    const session: SpawnedSession = {
      id: "deadbee5", pid: own.pid!, name: "claude(ws-a-x)", startedAt: new Date(Date.now() - (SPAWN_MAX_LIFETIME_SEC + 60) * 1000).toISOString(),
      lingerSec: 3600, procStart: ownStart, sessionId: "00000000-0000-4000-8000-000000000005",
    };
    recordSpawnedSession(stateDir, session);
    const entry = { pid: own.pid, procStart: ownStart, sessionId: session.sessionId, statusUpdatedAt: Date.now() - 5000 };
    try {
      register(`${own.pid}.json`, { ...entry, status: "busy" });
      await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3 });
      expect(existsSync(fake.stopLog)).toBe(false);
      register(`${own.pid}.json`, { ...entry, status: "idle" });
      expect(await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3 })).toBe("stopped");
      expect(readFileSync(fake.stopLog, "utf-8")).toBe("stop deadbee5\n");
    } finally {
      await terminateChildAndWait(own);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a session the user can reach through Remote Control is not retired for its age; a prompt nobody answers stops it after its linger", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-remote");
    mkdirSync(dir, { recursive: true });
    const stateDir = join(root, "state-reap-remote");
    const own = trackChild(spawnRegistryHolder());
    await new Promise((r) => setTimeout(r, 50));
    const ownStart = procStartOf(own.pid!);
    const fake = installFakeClaude(dir, { register: false, removeOnStop: join(registry, `${own.pid}.json`) });
    const session: SpawnedSession = {
      id: "deadbee7", pid: own.pid!, name: "claude(ws-a-x)", startedAt: new Date(Date.now() - (SPAWN_MAX_LIFETIME_SEC + 60) * 1000).toISOString(),
      lingerSec: 3600, procStart: ownStart, sessionId: "00000000-0000-4000-8000-000000000007",
    };
    recordSpawnedSession(stateDir, session);
    // Claude Code's job state while a Remote Control bridge is up.
    const bridge = (outboundOnly: boolean) => {
      mkdirSync(join(jobs, session.id), { recursive: true });
      writeFileSync(join(jobs, session.id, "state.json"), JSON.stringify({ state: "running", tempo: "idle", bridgeSessionId: "cse_01TEST", bridgeOutboundOnly: outboundOnly }));
    };
    const entry = { pid: own.pid, procStart: ownStart, sessionId: session.sessionId, kind: "bg" };
    const lines: string[] = [];
    try {
      bridge(false);
      // Four hours old: a question to the user, and a pause between their
      // messages, are no quiet moments to stop it in.
      for (const status of [{ status: "waiting", waitingFor: "input needed" }, { status: "idle" }, { status: "busy" }]) {
        register(`${own.pid}.json`, { ...entry, ...status, statusUpdatedAt: Date.now() - 5000 });
        await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3, log: (l) => lines.push(l) });
        expect(existsSync(fake.stopLog)).toBe(false);
      }
      // One line for it, at work or not: a session steered for days writes
      // it once per reaper, never once per exchange.
      expect([...new Set(lines)]).toEqual(["four hours old, but the user can reach it through Remote Control: it stops after 3600s idle instead"]);
      // A prompt left unanswered for the linger stops it, and says so.
      register(`${own.pid}.json`, { ...entry, status: "waiting", waitingFor: "input needed", statusUpdatedAt: Date.now() - 3601_000 });
      expect(await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3, log: (l) => lines.push(l) })).toBe("stopped");
      expect(lines).toContain("at a prompt nobody answered for 3600s: stopping it");
      expect(readFileSync(fake.stopLog, "utf-8")).toBe("stop deadbee7\n");
      // A bridge that only mirrors the session takes no answer: retired as before.
      rmSync(fake.stopLog);
      const again = join(root, "state-reap-remote-outbound");
      recordSpawnedSession(again, session);
      bridge(true);
      register(`${own.pid}.json`, { ...entry, status: "waiting", statusUpdatedAt: Date.now() - 5000 });
      expect(await runReaper(session, again, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3 })).toBe("stopped");
      expect(readFileSync(fake.stopLog, "utf-8")).toBe("stop deadbee7\n");
      // Its work done and idle for its linger, it is stopped like any other,
      // Remote Control or not: nothing keeps a finished session running.
      rmSync(fake.stopLog);
      const finished = join(root, "state-reap-remote-finished");
      recordSpawnedSession(finished, session);
      bridge(false);
      register(`${own.pid}.json`, { ...entry, status: "idle", statusUpdatedAt: Date.now() - 3601_000 });
      const finishedLines: string[] = [];
      expect(await runReaper(session, finished, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3, log: (l) => finishedLines.push(l) })).toBe("stopped");
      expect(finishedLines).toContain("idle for 3600s: stopping it");
      expect(readFileSync(fake.stopLog, "utf-8")).toBe("stop deadbee7\n");
    } finally {
      await terminateChildAndWait(own);
      rmSync(join(jobs, session.id), { recursive: true, force: true });
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("a session a task is still waiting on is never reaped for idling, nor at its lifetime cap", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-owed");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: false });
    const stateDir = join(root, "state-owed");
    const own = trackChild(spawnRegistryHolder());
    await new Promise((r) => setTimeout(r, 50));
    const ownStart = procStartOf(own.pid!);
    const session: SpawnedSession = {
      id: "deadbee2", pid: own.pid!, name: "claude(ws-a-x)", startedAt: new Date(Date.now() - (SPAWN_MAX_LIFETIME_SEC + 60) * 1000).toISOString(),
      lingerSec: 1, procStart: ownStart, sessionId: "00000000-0000-4000-8000-000000000002",
    };
    recordSpawnedSession(stateDir, session);
    // Idle long past its linger, and started long past its lifetime cap: on
    // both counts the reaper would stop it.
    register(`${own.pid}.json`, { pid: own.pid, procStart: ownStart, sessionId: session.sessionId, kind: "bg", statusUpdatedAt: Date.now() - 600_000 });
    const target = { pid: own.pid!, socketPath: "/s", sessionId: session.sessionId!, procStart: ownStart, spawned: session, name: session.name };
    const task = createTask(stateDir, { cwd: wsA, threadId: null, message: "long job", target, maxWaitSec: 3600 });
    updateTask(stateDir, task.id, { status: "running", deliveredAt: new Date().toISOString(), receiver: { pid: process.pid, procStart: null, pidDomain: null } });
    try {
      // The session ended its turn — Claude Code calls that idle — with the
      // work still running and the reply still owed.
      // Three rounds of waiting, then the loop runs out: nothing was stopped,
      // nothing was signalled, and the record still reads as running.
      expect(await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3 })).toBe("gone");
      expect(existsSync(fake.stopLog)).toBe(false);
      try { process.kill(own.pid!, 0); } catch { throw new Error("the session was signalled"); }
      expect(readSpawnedSessions(stateDir)[0].stoppedAt).toBeUndefined();
      // Once the task is over, the same session is reaped as before.
      updateTask(stateDir, task.id, { status: "replied", finishedAt: new Date().toISOString() });
      expect(await runReaper(session, stateDir, { pollMs: 10, claudeBin: fake.bin, maxRounds: 3 })).toBe("stopped");
      expect(readFileSync(fake.stopLog, "utf-8")).toBe("stop deadbee2\n");
    } finally {
      await terminateChildAndWait(own);
      await killSleeper(fake);
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("runReaper waits while the session is busy, and exits once it is gone — on several looks, not one", async () => {
    clearRegistry();
    const stateDir = join(root, "state-reap-busy");
    const session: SpawnedSession = {
      id: "deadbeef", pid: sleeper.pid!, name: "claude(ws-a-x)", startedAt: "t", lingerSec: 1,
      procStart: sleeperStart, sessionId: "00000000-0000-4000-8000-000000000001",
    };
    recordSpawnedSession(stateDir, session);
    register(`${sleeper.pid}.json`, { status: "busy", statusUpdatedAt: Date.now() - 5000 });
    expect(await runReaper(session, stateDir, { pollMs: 10, claudeBin: "/nonexistent", maxRounds: 2 })).toBe("gone");
    // Still recorded: the rounds ran out with it busy, nothing was stopped.
    expect(readSpawnedSessions(stateDir)[0].stoppedAt).toBeUndefined();
    clearRegistry();
    // Claude Code rewrites an entry in place, and brings a lost background
    // session back after ten seconds: missing for a few looks is a moment,
    // and gone is final for the reaper.
    await runReaper(session, stateDir, { pollMs: 10, claudeBin: "/nonexistent", maxRounds: 3 });
    expect(readSpawnedSessions(stateDir)[0].stoppedAt).toBeUndefined();
    expect(await runReaper(session, stateDir, { pollMs: 10, claudeBin: "/nonexistent", maxRounds: 4 })).toBe("gone");
    expect(readSpawnedSessions(stateDir)[0].stoppedAt).toBeDefined();
  });

  test("an entry caught half written reads as the entry", async () => {
    clearRegistry();
    const file = join(registry, `${sleeper.pid}.json`);
    register(`${sleeper.pid}.json`, { status: "busy" });
    const whole = readFileSync(file, "utf-8");
    // Truncated, as Claude Code's rewrite leaves it for a moment, and written
    // back while the reader is still looking.
    const writer = Bun.spawn([process.execPath, "-e", `
      const { writeFileSync } = require("node:fs");
      writeFileSync(process.argv[1], "");
      process.stdin.once("data", () => {
        Bun.sleepSync(5);
        writeFileSync(process.argv[1], process.argv[2]);
      });
      writeFileSync(1, "ready");
    `, file, whole], { stdin: "pipe", stdout: "pipe", stderr: "inherit", windowsHide: true });
    const ready = writer.stdout.getReader();
    try {
      if ((await ready.read()).done) throw new Error("The registry writer exited before truncating the entry");
      writer.stdin.write("write");
      await writer.stdin.flush();
      expect(sessionStatusNow(sleeper.pid!)).toBe("busy");
    } finally {
      writer.stdin.end();
      ready.releaseLock();
      await writer.exited;
    }
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("the default linger is an hour", () => {
    expect(DEFAULT_SPAWN_LINGER_SEC).toBe(3600);
  });
});

describe("fixture teardown and timeout-tolerant cleanup", () => {
  test("delayed-spawn fixture completes cleanly and teardown removes the directory after helper exit", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-delayed-spawn");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: true, spawnDelayMs: 250 });
    const session = await spawnClaudeSession({
      cwd: wsA, stateDir: join(root, "state-delayed-spawn"), lingerSec: 60,
      claudeBin: fake.bin, startReaper: () => {},
    });
    expect(isHelperAlive(session.pid)).toBe(true);
    await fake.cleanup();
    expect(isHelperAlive(session.pid)).toBe(false);
    await removeDirWithRetry(dir);
    expect(existsSync(dir)).toBe(false);
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("teardown waits for a delayed-exit helper before removing the fixture directory", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-delayed-exit");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: true, holdExitDelayMs: 200 });
    const session = await spawnClaudeSession({
      cwd: wsA, stateDir: join(root, "state-delayed-exit"), lingerSec: 60,
      claudeBin: fake.bin, startReaper: () => {},
    });
    expect(isHelperAlive(session.pid)).toBe(true);
    // Signal graceful shutdown via stopFile so `hold` exercises its exit delay,
    // then wait for actual exit before removing the directory holding claude.exe.
    writeFileSync(fake.stopFile, "stop\n");
    const exited = await waitForPidsExit([session.pid], { timeoutMs: 5_000 });
    expect(exited).toBe(true);
    expect(isHelperAlive(session.pid)).toBe(false);
    await removeDirWithRetry(dir);
    expect(existsSync(dir)).toBe(false);
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("aborted spawn after detached helper creation still terminates the helper via self-registration and removes the directory", async () => {
    clearRegistry();
    const dir = join(root, "fake-claude-aborted-spawn");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: true, postHoldDelayMs: 10_000 });
    const bg = trackChild(spawn(fake.bin, ["--bg", "-n", "aborted-test"], {
      cwd: wsA, stdio: "ignore", windowsHide: true,
    }));
    // Wait until the detached `hold` child has self-registered in `hold.pids`
    // while `--bg` is still stalled before writing `sleeper.pid`.
    const deadline = Date.now() + 10_000;
    let holdPids: number[] = [];
    while (Date.now() < deadline) {
      holdPids = readPidFiles([fake.holdPidFile]);
      if (holdPids.length > 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(holdPids.length).toBeGreaterThan(0);
    // Simulate a test timeout terminating `--bg` before it writes `sleeper.pid`.
    await terminateChildAndWait(bg);
    expect(existsSync(fake.pidFile)).toBe(false);
    expect(holdPids.some((pid) => isHelperAlive(pid))).toBe(true);

    await fake.cleanup();
    expect(holdPids.every((pid) => !isHelperAlive(pid))).toBe(true);
    await removeDirWithRetry(dir);
    expect(existsSync(dir)).toBe(false);
  }, FIXTURE_TEST_TIMEOUT_MS);

  test("removeDirWithRetry tolerates bounded transient EPERM errors and rejects persistent or non-retryable ones", async () => {
    let attempts = 0;
    let beforeRetries = 0;
    await removeDirWithRetry("fake-dir", {
      maxRetries: 4,
      retryDelayMs: 5,
      beforeRetry: () => { beforeRetries++; },
      rm: () => {
        attempts++;
        if (attempts <= 2) throw Object.assign(new Error("EPERM: busy"), { code: "EPERM" });
      },
    });
    expect(attempts).toBe(3);
    expect(beforeRetries).toBe(2);

    let persistentAttempts = 0;
    await expect(removeDirWithRetry("fake-dir", {
      maxRetries: 2,
      retryDelayMs: 5,
      rm: () => {
        persistentAttempts++;
        throw Object.assign(new Error("EPERM: still locked"), { code: "EPERM" });
      },
    })).rejects.toThrow("EPERM: still locked");
    expect(persistentAttempts).toBe(3);

    let nonRetryableAttempts = 0;
    await expect(removeDirWithRetry("fake-dir", {
      maxRetries: 4,
      retryDelayMs: 5,
      rm: () => {
        nonRetryableAttempts++;
        throw Object.assign(new Error("EINVAL: bad path"), { code: "EINVAL" });
      },
    })).rejects.toThrow("EINVAL: bad path");
    expect(nonRetryableAttempts).toBe(1);
  });

  test("isLinuxZombieStat detects zombie/dead states even when comm contains parentheses", () => {
    expect(isLinuxZombieStat("1234 (sleep) Z 1 1234 1234 0 -1")).toBe(true);
    expect(isLinuxZombieStat("1234 (my (weird) proc) Z 1 1234 1234")).toBe(true);
    expect(isLinuxZombieStat("1234 (sleep) X 1 1234 1234")).toBe(true);
    expect(isLinuxZombieStat("1234 (sleep) x 1 1234 1234")).toBe(true);
    expect(isLinuxZombieStat("1234 (sleep) S 1 1234 1234")).toBe(false);
    expect(isLinuxZombieStat("1234 (my (Z) proc) R 1 1234 1234")).toBe(false);
    expect(isLinuxZombieStat("malformed")).toBe(false);
  });

  test("multi-round cleanup never re-signals an exited/reused PID and still reaps late-arriving helpers", async () => {
    const dir = join(root, "fake-claude-pid-reuse");
    mkdirSync(dir, { recursive: true });
    const pidFile = join(dir, "sleeper.pid");
    const holdPidFile = join(dir, "hold.pids");
    writeFileSync(pidFile, "424242\n");
    writeFileSync(holdPidFile, "424242\tstart-original\n");

    const live = new Map<number, string>([[424242, "start-original"]]);
    const signalled: Array<{ pid: number; sig: string }> = [];
    const forceKilled: number[] = [];
    const handled = new Set<string>();
    const probes = {
      handled,
      graceMs: 25,
      timeoutMs: 100,
      pollMs: 5,
      isAlive: (pid: number) => live.has(pid),
      identify: (pid: number, start: string) => {
        const current = live.get(pid);
        if (!current) return "dead" as const;
        return current === start ? "live" as const : "dead" as const;
      },
      signal: (pid: number, sig: NodeJS.Signals) => {
        signalled.push({ pid, sig });
        live.delete(pid);
      },
      forceKill: (pid: number) => {
        forceKilled.push(pid);
        live.delete(pid);
      },
    };

    // Round 1: original helper is terminated and marked handled.
    const r1 = await terminatePidRecordsAndWait(readPidRecords([pidFile, holdPidFile]), probes);
    expect(r1.ok).toBe(true);
    expect(signalled).toEqual([{ pid: 424242, sig: "SIGTERM" }]);

    // Round 2: OS reuses PID 424242 for an unrelated process; neither round 2
    // nor a mismatched start identity may signal or force-kill it.
    live.set(424242, "start-unrelated-process");
    const r2 = await terminatePidRecordsAndWait(readPidRecords([pidFile, holdPidFile]), probes);
    expect(r2.ok).toBe(true);
    expect(signalled).toEqual([{ pid: 424242, sig: "SIGTERM" }]);
    expect(forceKilled).toEqual([]);
    expect(live.get(424242)).toBe("start-unrelated-process");

    // Even a fresh cleanup without prior `handled` state must refuse to signal
    // when `procStart` no longer matches.
    const rMismatch = await terminatePidRecordsAndWait(readPidRecords([pidFile, holdPidFile]), {
      ...probes,
      handled: new Set<string>(),
    });
    expect(rMismatch.ok).toBe(true);
    expect(signalled).toEqual([{ pid: 424242, sig: "SIGTERM" }]);
    expect(forceKilled).toEqual([]);

    // Round 3: a late-arriving real helper registers in `hold.pids` and IS reaped.
    live.set(535353, "start-late-helper");
    writeFileSync(holdPidFile, "424242\tstart-original\n535353\tstart-late-helper\n");
    const r3 = await terminatePidRecordsAndWait(readPidRecords([pidFile, holdPidFile]), probes);
    expect(r3.ok).toBe(true);
    expect(signalled).toEqual([
      { pid: 424242, sig: "SIGTERM" },
      { pid: 535353, sig: "SIGTERM" },
    ]);
    expect(live.has(535353)).toBe(false);
    expect(live.get(424242)).toBe("start-unrelated-process");
    await removeDirWithRetry(dir);
  });

  test("cleanup refuses to signal unverifiable PIDs and rejects when termination times out", async () => {
    const dir = join(root, "fake-claude-timeout-fail");
    mkdirSync(dir, { recursive: true });
    const fake = installFakeClaude(dir, { register: false });
    // Remove from suite-level hooks since this test injects synthetic PIDs.
    testFixtures.delete(fake);
    allFixtures.delete(fake);

    // Unverifiable identity: never signalled, reported as failure.
    writeFileSync(fake.holdPidFile, "616161\tstart-unverifiable\n");
    const unverifiableSignals: number[] = [];
    await expect(fake.cleanup({
      graceMs: 15,
      timeoutMs: 40,
      pollMs: 5,
      isAlive: () => true,
      identify: () => "unverifiable",
      signal: (pid) => { unverifiableSignals.push(pid); },
      forceKill: (pid) => { unverifiableSignals.push(pid); },
    })).rejects.toThrow(/unverifiable PIDs: 616161/);
    expect(unverifiableSignals).toEqual([]);

    // Process exits between isAlive() and ps/procStart lookup (macOS SIGTERM race):
    // procIdentity returns "unverifiable", but re-checking liveness sees it is dead.
    let dyingAlive = true;
    const dyingResult = await terminatePidRecordsAndWait(
      [{ pid: 626262, procStart: "start-dying", key: "626262:start-dying" }],
      {
        graceMs: 15,
        timeoutMs: 40,
        pollMs: 5,
        isAlive: () => dyingAlive,
        identify: () => {
          dyingAlive = false;
          return "unverifiable";
        },
        signal: () => { throw new Error("should not signal a process that already exited"); },
        forceKill: () => { throw new Error("should not force-kill a process that already exited"); },
      },
    );
    expect(dyingResult.ok).toBe(true);
    expect(dyingResult.unverifiable).toEqual([]);
    expect(dyingResult.exited.map((r) => r.pid)).toEqual([626262]);

    // Stubborn live helper that ignores SIGTERM and forceKill: cleanup rejects
    // instead of silently treating timeout as success.
    writeFileSync(fake.holdPidFile, "717171\tstart-stubborn\n");
    let sigCount = 0;
    let forceCount = 0;
    await expect(fake.cleanup({
      graceMs: 15,
      timeoutMs: 45,
      pollMs: 5,
      isAlive: (pid) => pid === 717171,
      identify: (pid, start) => (pid === 717171 && start === "start-stubborn" ? "live" : "dead"),
      signal: () => { sigCount++; },
      forceKill: () => { forceCount++; },
    })).rejects.toThrow(/surviving PIDs: 717171/);
    expect(sigCount).toBe(1);
    expect(forceCount).toBe(1);
    await removeDirWithRetry(dir);
  });
});
