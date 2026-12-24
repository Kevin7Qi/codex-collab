// src/claude-registry.ts — Claude Code's session registry, as codex-collab reads and writes it
//
// Claude Code keeps one JSON entry per running session under
// `~/.claude/sessions/`. codex-collab reads those entries to find sessions,
// and writes entries of its own so that Claude can address Codex. This module
// holds what both directions share: where the registry is, whether the
// process an entry names is alive and the one that registered, and the shape
// of an entry codex-collab writes. It knows nothing of the peer runtime.

import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { bunOptions } from "./bun-options";
import { config, mailboxRoot, workspaceHash } from "./config";
import { isCollabPipe } from "./local-ipc";
import { replaceFileSync } from "./atomic-replace";
import { answerTimeout, inspectWindowsProcess, ranOutOfTime, type WindowsProcessInfo } from "./process";
import { findWindowsLauncher, windowsCommandShell } from "./windows-launcher";
import type { LockHolder } from "./lock";

export function sessionsDir(): string {
  // Override for tests and probes — writing a FAKE registry must never
  // touch the user's real one.
  return process.env.CODEX_COLLAB_SESSIONS_DIR ?? join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "sessions");
}

export function claudeExecutable(path = process.env.PATH, cwd?: string, onSkipped?: (file: string) => void): string | undefined {
  if (process.platform !== "win32") return "claude";
  const exe = findWindowsLauncher("claude.exe", path, cwd, onSkipped);
  if (exe) return exe;
  const shim = findWindowsLauncher("claude.cmd", path, cwd, onSkipped);
  if (shim) {
    const npmBin = join(dirname(shim), "node_modules", "@anthropic-ai", "claude-code", "bin");
    return findWindowsLauncher("claude.exe", npmBin, cwd, onSkipped);
  }
}

/** Windows FILETIME (100 ns ticks), or the exact UTC/C `ps -o lstart=`
 *  output on Unix. Never coerce FILETIME to a JavaScript number. */
export function procStartOf(pid: number): string {
  if (process.platform === "win32") {
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) throw new Error("Invalid PID");
    const info = inspectWindowsProcess(pid);
    if (info.state === "dead" || !info.startTime) {
      throw new Error(`Could not read creation time for PID ${pid}`);
    }
    return info.startTime;
  }
  return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
    windowsHide: true,
  }).toString().replace(/^\s+|\s+$/g, "");
}

/** One registry entry per PID. The child exits when its owner's stdin pipe
 *  closes, even if the owner was terminated without cleanup. It is a shell
 *  waiting for a line, on Windows too: a Bun started by Bun can hold its
 *  parent up for seconds there, and the parent serves others meanwhile. */
export function spawnRegistryHolder() {
  const command = process.platform === "win32"
    ? [windowsCommandShell(), "/d", "/e:on", "/c", "set /p line="]
    : ["sh", "-c", "read _ || true"];
  return spawn(command[0], command.slice(1), { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
}

/** A pid's start time as Claude Code records it for its OWN sessions on
 *  Linux: field 22 of /proc/<pid>/stat (`starttime`, clock ticks since boot),
 *  kept as the decimal string it is. null anywhere that cannot be read — not
 *  Linux, the pid gone, or a pid from another namespace.
 *
 *  `comm` (field 2) is the executable's name in parentheses and may itself
 *  hold spaces and parentheses, so the fields are counted from the LAST ")". */
export function procStartTicksOf(pid: number, statPath = `/proc/${pid}/stat`): string | null {
  if (process.platform !== "linux") return null;
  try {
    const stat = readFileSync(statPath, "utf-8");
    const close = stat.lastIndexOf(")");
    if (close === -1) return null;
    // After ") " comes field 3 (state); starttime is field 22, index 19 here.
    const ticks = stat.slice(close + 2).split(" ")[19];
    return ticks !== undefined && /^\d+$/.test(ticks) ? ticks : null;
  } catch {
    return null;
  }
}

/** A pid's start time as a registry entry carries it: /proc clock ticks on
 *  Linux, `ps -o lstart=` where there is no /proc (macOS). This is what
 *  Claude Code writes for its own sessions, and on Linux `claude agents
 *  --json` lists no entry written the other way (2.1.224 through 2.1.332).
 *  /proc first also covers a process too new for `ps` to list. */
export function registryProcStart(pid: number): string {
  return procStartTicksOf(pid) ?? procStartOf(pid);
}

/** The pid domain this process lives in, in the form Claude Code writes to
 *  its registry entries on Linux (`pidDomain`): the machine id and the PID
 *  namespace. A pid means something only inside its own domain — a command
 *  Codex runs in its sandbox (its own PID namespace from 0.154) sees none of
 *  the host's pids. Built exactly as Claude Code builds it, a part it cannot
 *  read left empty (a container often has no /etc/machine-id): two domains
 *  are compared as strings, and one written differently would read as
 *  another machine's. null where there is no such thing (not Linux). */
export function ownPidDomain(): string | null {
  if (process.platform === "win32") return `win32:${hostname().toLowerCase()}`;
  if (process.platform !== "linux") return null;
  let machine = "";
  try { machine = readFileSync("/etc/machine-id", "utf-8").trim(); } catch { /* none */ }
  let ns = "";
  try { ns = readlinkSync("/proc/self/ns/pid"); } catch { /* none */ }
  return `linux:${machine}:${ns}`;
}

/** What one look at a registry entry's process says: it is the process that
 *  registered, it is not, or this process has no means to tell. */
export type ProcIdentity = "live" | "dead" | "unverifiable";

/** Test seams: the probes `procIdentity` makes. */
export interface ProcProbes {
  ownDomain?: () => string | null;
  ticksOf?: (pid: number) => string | null;
  lstartOf?: (pid: number) => string;
  signal?: (pid: number) => void;
  win32?: (pid: number) => WindowsProcessInfo;
}

/** Whether the process a registry entry names is alive AND the one that
 *  registered. The one place this is decided, for every reader of Claude
 *  Code's entries.
 *
 *  `procStart` comes in two representations: Claude Code on Linux writes
 *  /proc clock ticks, and where there is no /proc (macOS) — as in the
 *  entries codex-collab writes itself — it is `ps -o lstart=`. A match on
 *  either is a match; comparing one against the other made every Linux
 *  session look dead.
 *
 *  `unverifiable` is for an entry from another pid domain, or one whose
 *  start time nothing here can read (Codex's pre-0.154 sandbox forbids `ps`
 *  and answers `kill -0` with EPERM). Callers may take other evidence for
 *  such an entry — never a reason to signal its pid. */
export function procIdentity(entry: Record<string, unknown>, probes: ProcProbes = {}): ProcIdentity {
  const pid = entry.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return "dead";
  // Domain first: in another domain the pid names a different process, or
  // none, and neither answer says anything about the session.
  if (typeof entry.pidDomain === "string") {
    const own = (probes.ownDomain ?? ownPidDomain)();
    if (own !== null && own !== entry.pidDomain) return "unverifiable";
  }
  let winStart: string | null | undefined;
  let winLivenessConfirmed = true;
  if (probes.signal) {
    try {
      probes.signal(pid);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return "dead";
      // EPERM: it exists and is someone else's — the start time decides.
    }
  } else if (probes.win32 || process.platform === "win32") {
    const info = (probes.win32 ?? inspectWindowsProcess)(pid);
    if (info.state === "dead") return "dead";
    winLivenessConfirmed = info.state === "live";
    winStart = info.startTime ?? null;
  } else {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return "dead";
      // EPERM: it exists and is someone else's — the start time decides.
    }
  }
  const start = entryProcStart(entry);
  if (start === null) return winLivenessConfirmed ? "live" : "unverifiable";
  const ticks = (probes.ticksOf ?? procStartTicksOf)(pid);
  if (ticks !== null && /^\d+$/.test(start)) {
    if (start !== ticks) return "dead";
    return winLivenessConfirmed ? "live" : "unverifiable";
  }
  let lstart: string | null = null;
  if (probes.lstartOf) {
    try { lstart = probes.lstartOf(pid); } catch { lstart = null; }
  } else if (winStart !== undefined) {
    lstart = winStart;
  } else {
    try { lstart = procStartOf(pid); } catch { lstart = null; }
  }
  if (lstart === null) return "unverifiable";
  if (start !== lstart) return "dead";
  return winLivenessConfirmed ? "live" : "unverifiable";
}

/** This process, as the holder of a lock (see lock.ts). A holder in another
 *  pid domain, or whose start time cannot be read, is not taken for gone. */
export const processLockHolder: LockHolder = {
  self: () => JSON.stringify({ pid: process.pid, procStart: registryProcStart(process.pid), ...(ownPidDomain() ? { pidDomain: ownPidDomain() } : {}) }),
  gone: (name) => {
    try { return procIdentity(JSON.parse(name)) === "dead"; } catch { return false; }
  },
};

export function entryProcStart(entry: Record<string, unknown>): string | null {
  const start = entry.procStartFt ?? entry.procStart;
  return typeof start === "string" ? start : null;
}

function pipeKeySuffix(path: string): string | null {
  const name = /^\\\\\.\\pipe\\((?:LOCAL\\)?[\w-]+)$/i.exec(path)?.[1];
  if (!name) return null;
  return `.${createHash("sha256").update(`\\\\.\\pipe\\${name.toLowerCase()}`).digest("hex")}.key`;
}

export function newPeerToken(): string | undefined {
  return process.platform === "win32" ? randomBytes(16).toString("hex") : undefined;
}

export function writePeerEntry(file: string, entry: Record<string, unknown>, token?: string): void {
  const suffix = typeof entry.messagingSocketPath === "string" ? pipeKeySuffix(entry.messagingSocketPath) : null;
  if (token && suffix) {
    writeFileSync(file.slice(0, -5) + suffix, JSON.stringify({
      peerToken: token, procStartFt: entry.procStartFt, pidDomain: entry.pidDomain,
    }), { mode: 0o600 });
  }
  writeFileSync(file, JSON.stringify(entry), { mode: 0o644 });
}

export function removePeerEntry(file: string, endpoint: string): void {
  try { unlinkSync(file); } catch { /* gone */ }
  const suffix = pipeKeySuffix(endpoint);
  if (suffix) { try { unlinkSync(file.slice(0, -5) + suffix); } catch { /* gone */ } }
}

/** Windows Claude requires an auth frame before a message. The recipient
 *  publishes its token separately from the registry entry, tied to the
 *  live owner of the exact local pipe. Never send it to a network path. */
export function peerAuthFrame(endpoint: string): string {
  if (process.platform !== "win32") return "";
  const suffix = pipeKeySuffix(endpoint);
  if (suffix) {
    const domain = ownPidDomain();
    for (const file of readdirSync(sessionsDir())) {
      if (!file.endsWith(suffix) || !/^\d+\./.test(file)) continue;
      const pid = Number(file.slice(0, -suffix.length));
      try {
        const key = JSON.parse(readFileSync(join(sessionsDir(), file), "utf8"));
        if (key.pidDomain !== domain || typeof key.procStartFt !== "string" ||
            typeof key.peerToken !== "string" || !/^[0-9a-f]{32}$/.test(key.peerToken)) continue;
        if (procIdentity({ pid, pidDomain: key.pidDomain, procStartFt: key.procStartFt }) !== "live") continue;
        return JSON.stringify({ type: "auth", token: key.peerToken }) + "\n";
      } catch { /* stale, torn or unreadable */ }
    }
  }
  throw new Error("No live messaging key for this local Claude Code pipe");
}

export function matchesPeerAuth(line: string, token: string): boolean {
  try {
    const auth = JSON.parse(line);
    return auth?.type === "auth" && typeof auth.token === "string" && /^[0-9a-f]{32}$/.test(auth.token) &&
      timingSafeEqual(Buffer.from(auth.token, "hex"), Buffer.from(token, "hex"));
  } catch { return false; }
}

/** Lowest Claude Code that binds a cross-session messaging socket. From its
 *  changelog: 2.1.224 "Added cross-session SendMessage … (macOS and Linux)".
 *  Later releases fixed bugs around it, but this is where the capability
 *  starts, and gating higher would refuse installs that work. */
export const MESSAGING_FLOOR = "2.1.224";
export const WINDOWS_MESSAGING_FLOOR = "2.1.239";

/** Compare dotted numeric versions. Returns <0, 0, >0 like a comparator, and
 *  treats a missing or non-numeric segment as 0 so "2.1" sorts below "2.1.1"
 *  and a suffixed build ("2.1.224-beta") compares on its numbers. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(".").map((n) => parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The oldest Claude Code that can carry peer messages here. */
export function messagingFloor(): string {
  return process.platform === "win32" ? WINDOWS_MESSAGING_FLOOR : MESSAGING_FLOOR;
}

/** The last answer of `claude --version`, and the file that gave it. */
interface SavedClaudeVersion {
  file: string;
  size: number;
  mtimeMs: number;
  /** When it was asked (ms since epoch). */
  at: number;
  /** Null: it did not answer in time. */
  version: string | null;
}

/** How long a saved answer stands while the file is unchanged. */
const SAVED_VERSION_KEEP_MS = 24 * 3600_000;

/** Whether `file` is Claude Code itself, as its installer or npm puts it
 *  there (`claude/versions/2.1.356`, `claude-code/cli.js`, `claude.exe`).
 *  Anything else is some launcher, which may start another version in each
 *  folder, and one after an update: its answer is not saved. */
function isClaudeCodeItself(file: string, size: number): boolean {
  return size > 1024 * 1024 && file.split(/[\\/]/).slice(-3).some((part) => /^claude(-code)?(\.exe)?$/i.test(part));
}

let savedVersionFile: string | null = null;
/** Test seam: where the answer is saved. Not a variable of the environment,
 *  which a project's own files can set: it would name a file to overwrite. */
export function setClaudeVersionFileForTests(file: string | null): void {
  savedVersionFile = file;
}

/** The installed Claude Code's version, or null when it cannot be determined
 *  (not installed, not on PATH, or output we do not recognize).
 *
 *  Every `run` and every broker start need it, and it changes only with an
 *  update of Claude Code, which replaces the file: the answer is saved, and
 *  asked for again when the file is another or the answer a day old. An
 *  answer that keeps messaging off is not saved, so that an update shows at
 *  the next command whatever it did to the file. */
let claudeVersionCache: { value: string | null; timedOut: boolean } | null = null;

export function claudeCodeVersion(): string | null {
  claudeVersionCache ??= readClaudeVersion();
  return claudeVersionCache.value;
}

function readClaudeVersion(): { value: string | null; timedOut: boolean } {
  const bin = claudeExecutable();
  const found = bin && (process.platform === "win32" ? bin : Bun.which(bin, { PATH: process.env.PATH ?? "" }));
  if (!found) return { value: null, timedOut: false };
  const savedIn = savedVersionFile ?? join(config.dataDir, "claude-version.json");
  let installed: Pick<SavedClaudeVersion, "file" | "size" | "mtimeMs"> | null = null;
  try {
    const file = realpathSync(found);
    const { size, mtimeMs } = statSync(file);
    if (isClaudeCodeItself(file, size)) installed = { file, size, mtimeMs };
    const saved = JSON.parse(readFileSync(savedIn, "utf-8")) as SavedClaudeVersion;
    const age = Date.now() - saved.at;
    if (installed && saved.file === file && saved.size === size && saved.mtimeMs === mtimeMs && age >= 0 && age < SAVED_VERSION_KEEP_MS
      && (saved.version === null || typeof saved.version === "string")) {
      return { value: saved.version, timedOut: saved.version === null };
    }
  } catch { /* none saved */ }
  let value: string | null = null;
  let timedOut = false;
  try {
    // `claude --version` prints e.g. "2.1.241 (Claude Code)".
    const out = execFileSync(found, ["--version"], {
      encoding: "utf-8",
      // The broker asks before it listens, while a command waits for it
      // (`brokerReadyTimeout`): well within that.
      timeout: answerTimeout(10_000),
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    value = /(\d+\.\d+\.\d+)/.exec(out)?.[1] ?? null;
  } catch (e) { timedOut = ranOutOfTime(e); /* else not executable */ }
  if (installed && (timedOut || (value !== null && compareVersions(value, messagingFloor()) >= 0))) {
    // Never makes the data folder: an uninstall may just have removed it.
    const tmp = `${savedIn}.tmp-${process.pid}`;
    try {
      writeFileSync(tmp, JSON.stringify({ ...installed, at: Date.now(), version: value } satisfies SavedClaudeVersion) + "\n");
      replaceFileSync(tmp, savedIn);
    } catch { /* asked again next time */ }
  }
  return { value, timedOut };
}

/** Whether `claudeCodeVersion` found Claude Code, and had no answer in time. */
export function claudeVersionTimedOut(): boolean {
  return claudeVersionCache?.timedOut ?? false;
}

/** Test seam: forget the memoized version. */
export function resetClaudeVersionCache(): void {
  claudeVersionCache = null;
}

/** A plausible Claude Code version string for our registry entries: borrow
 *  it from any live sibling session's entry, else the installed binary's,
 *  else the last version this was verified against. The registry does not
 *  validate it, but `claude agents` shows it. */
/** Strict liveness + identity check for registry metadata consumers
 *  (`peerCapability`, `sniffRegistryVersion`). Unlike `isAlive`, this skips
 *  inaccessible processes (POSIX EPERM, Windows inaccessible), entries from
 *  another PID domain, and entries whose recorded start time no longer
 *  matches the running process. */
export function isVerifiedRegistryEntry(entry: Record<string, unknown>, probes: ProcProbes = {}): boolean {
  const pid = entry.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  if (typeof entry.pidDomain === "string") {
    const own = (probes.ownDomain ?? ownPidDomain)();
    if (own !== null && own !== entry.pidDomain) return false;
  }
  let winStart: string | null | undefined;
  if (probes.signal) {
    try {
      probes.signal(pid);
    } catch {
      return false;
    }
  } else if (probes.win32 || process.platform === "win32") {
    const info = (probes.win32 ?? inspectWindowsProcess)(pid);
    if (info.state !== "live") return false;
    winStart = info.startTime;
  } else {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
  }
  const start = entryProcStart(entry);
  if (start === null) return true;
  const ticks = (probes.ticksOf ?? procStartTicksOf)(pid);
  if (ticks !== null && /^\d+$/.test(start)) return start === ticks;
  let lstart: string | null = null;
  if (probes.lstartOf) {
    try { lstart = probes.lstartOf(pid); } catch { lstart = null; }
  } else if (winStart !== undefined) {
    lstart = winStart;
  } else {
    try { lstart = procStartOf(pid); } catch { lstart = null; }
  }
  return lstart !== null && start === lstart;
}

export function sniffRegistryVersion(probes: ProcProbes = {}): string {
  try {
    for (const file of readdirSync(sessionsDir())) {
      if (!file.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(sessionsDir(), file), "utf-8"));
        if (typeof parsed?.version === "string" && isVerifiedRegistryEntry(parsed, probes)) {
          return parsed.version;
        }
      } catch { /* unreadable entry — keep looking */ }
    }
  } catch { /* no registry dir */ }
  // No live sibling to borrow from: the installed binary's version, then
  // the last one this was verified against.
  return claudeCodeVersion() ?? "2.1.226";
}

/** True when a registry entry's messaging socket belongs to a codex-collab
 *  broker (any workspace) rather than a real Claude session. Exported for
 *  tests. Path-based rather than a marker field: the socket path is one we
 *  already write, and Claude Code validates none of it. */
export function isCodexCollabSocket(socketPath: unknown): boolean {
  if (typeof socketPath !== "string" || socketPath.length === 0) return false;
  if (isCollabPipe(socketPath)) return true;
  const root = config.dataDir;
  if (socketPath === root || socketPath.startsWith(root + sep)) return true;
  // A task's receiver (see `send`) registers a socket under the temp root
  // (short enough for any home directory); it is a Codex session's, not
  // Claude's. The temp root follows TMPDIR, which differs between processes —
  // a sandboxed shell, a login that sets its own — so it is recognised by its
  // own name wherever it sits, not only where this process would put it.
  const tmpRoot = mailboxRoot();
  return socketPath.startsWith(tmpRoot + sep) || basename(dirname(socketPath)) === basename(tmpRoot);
}

/** The workspace half of every peer address this broker registers. The
 *  session registry is shared across workspaces and the name IS the
 *  messaging address, so a name carrying only a topic or a thread slug can
 *  be claimed by two checkouts at once and SendMessage reaches whichever
 *  registered last. Same suffix the front door carries, so every address
 *  from one workspace is recognizably from it. */
export function workspaceSuffix(cwd: string): string {
  return workspaceHash(cwd).slice(0, 6);
}

export function buildRegistryEntry(opts: {
  pid: number;
  cwd: string;
  name: string;
  socketPath: string;
  version: string;
  procStart: string;
  sessionId: string;
}): Record<string, unknown> {
  const now = Date.now();
  return {
    pid: opts.pid,
    sessionId: opts.sessionId,
    cwd: opts.cwd,
    startedAt: now,
    ...(process.platform === "win32"
      ? { procStartFt: opts.procStart, pidDomain: ownPidDomain() }
      : { procStart: opts.procStart }),
    version: opts.version,
    peerProtocol: 1,
    kind: "interactive",
    entrypoint: "cli",
    messagingSocketPath: opts.socketPath,
    name: opts.name,
    // Claude Code's own values are `derived` (from the cwd) and `user` (set
    // deliberately). A peer address is chosen, never derived, and renderings
    // that hide derived names keep a `user` one visible.
    nameSource: "user",
    status: "idle",
    updatedAt: now,
    statusUpdatedAt: now,
  };
}
