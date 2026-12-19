// src/test-helpers.ts — helpers shared by tests

import type { ChildProcess } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { procIdentity, type ProcIdentity } from "./claude-registry";
import { isProcessAlive, terminateProcessTree } from "./process";

const onWindows = process.platform === "win32";
const RETRYABLE_RM_CODES = new Set(["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"]);

/** The shell operators in a documented command line, once its placeholders
 *  (`<name>`, `<id>`) and a trailing `# comment` or `(then: …)` note are set
 *  aside: what makes Codex treat a `bash -lc` command as a script rather
 *  than one plain command. */
export function shellOperators(line: string): string[] {
  const command = line
    .replace(/\s+#\s.*$/, "")
    .replace(/\s+\(then:.*\)\s*$/, "")
    .replace(/<[a-z][a-z-]*>/g, "PLACEHOLDER");
  return [...command.matchAll(/<<|>>|[<>|;&`]|\$\(/g)].map((m) => m[0]);
}

/** True when a Linux `/proc/<pid>/stat` line reports a zombie (`Z`) or dead
 *  (`X`/`x`) process: the process has already exited and released its files,
 *  even though `process.kill(pid, 0)` still succeeds until PID 1 reaps it. */
export function isLinuxZombieStat(stat: string): boolean {
  const end = stat.lastIndexOf(")");
  if (end < 0) return false;
  const state = stat.slice(end + 1).trimStart()[0];
  return state === "Z" || state === "X" || state === "x";
}

/** True while `pid` is still running; treats Linux zombie/dead processes as
 *  exited so detached-helper waits do not stall in containers whose PID 1
 *  does not reap orphans. */
export function isHelperAlive(pid: number): boolean {
  if (!isProcessAlive(pid)) return false;
  if (process.platform === "linux") {
    try {
      if (isLinuxZombieStat(readFileSync(`/proc/${pid}/stat`, "utf-8"))) return false;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ESRCH") return false;
    }
  }
  return true;
}

export interface PidRecord {
  pid: number;
  procStart?: string;
  key: string;
}

export interface TerminateResult {
  exited: PidRecord[];
  surviving: PidRecord[];
  unverifiable: PidRecord[];
  ok: boolean;
}

/** Read unique, valid helper PID records (never our own) from one or more PID
 *  files. Lines may be `<pid>` or `<pid>\t<procStart>`; when both forms exist
 *  for the same PID, the identity-stamped record supersedes the bare one. */
export function readPidRecords(files: readonly string[]): PidRecord[] {
  const stamped = new Map<string, PidRecord>();
  const stampedPids = new Set<number>();
  const bare = new Map<number, PidRecord>();
  for (const file of files) {
    let text: string;
    try { text = readFileSync(file, "utf-8"); } catch { continue; }
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const tab = line.indexOf("\t");
      const pidText = tab >= 0 ? line.slice(0, tab).trim() : line;
      const procStart = tab >= 0 ? line.slice(tab + 1).trim() : "";
      const pid = Number(pidText);
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
      if (procStart) {
        const key = `${pid}:${procStart}`;
        if (!stamped.has(key)) stamped.set(key, { pid, procStart, key });
        stampedPids.add(pid);
      } else if (!bare.has(pid)) {
        bare.set(pid, { pid, key: String(pid) });
      }
    }
  }
  const result = [...stamped.values()];
  for (const [pid, rec] of bare) {
    if (!stampedPids.has(pid)) result.push(rec);
  }
  return result;
}

/** Read unique, valid helper PIDs (never our own) from one or more PID files. */
export function readPidFiles(files: readonly string[]): number[] {
  return [...new Set(readPidRecords(files).map((r) => r.pid))];
}

/** Check whether a recorded helper process is still the same live process.
 *  Checks zombie-aware liveness first (so Linux zombies count as dead), then
 *  verifies `procStart` when present so a reused PID is never signalled. */
export function checkHelperRecord(
  record: PidRecord,
  opts: {
    isAlive?: (pid: number) => boolean;
    identify?: (pid: number, procStart: string) => ProcIdentity;
  } = {},
): ProcIdentity {
  const alive = opts.isAlive ?? isHelperAlive;
  if (!alive(record.pid)) return "dead";
  if (!record.procStart) return "live";
  const identify = opts.identify ?? ((pid: number, procStart: string) => procIdentity({ pid, procStart }));
  const state = identify(record.pid, record.procStart);
  // On macOS/Unix, a helper killed by SIGTERM can exit between `kill(pid, 0)`
  // and `ps -o lstart=`, causing `procIdentity` to return `"unverifiable"` for
  // a process that is already gone. Re-check liveness before treating it as
  // unverifiable.
  if (state === "unverifiable" && !alive(record.pid)) return "dead";
  return state;
}

/** Poll until every PID has exited or `timeoutMs` elapses. */
export async function waitForPidsExit(
  pids: readonly number[],
  opts: { timeoutMs?: number; pollMs?: number; isAlive?: (pid: number) => boolean } = {},
): Promise<boolean> {
  const targets = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid))];
  if (targets.length === 0) return true;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const pollMs = opts.pollMs ?? 25;
  const alive = opts.isAlive ?? isHelperAlive;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (targets.every((pid) => !alive(pid))) return true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return targets.every((pid) => !alive(pid));
}

function markHandled(handled: Set<string> | undefined, record: PidRecord): void {
  if (!handled) return;
  handled.add(record.key);
  handled.add(String(record.pid));
}

/** Terminate recorded helper processes and wait for them to actually exit,
 *  verifying `procStart` identity before every signal and recording confirmed
 *  exits in `opts.handled` so later cleanup rounds never re-signal reused PIDs. */
export async function terminatePidRecordsAndWait(
  records: readonly PidRecord[],
  opts: {
    handled?: Set<string>;
    graceMs?: number;
    timeoutMs?: number;
    pollMs?: number;
    signal?: (pid: number, sig: NodeJS.Signals) => void;
    forceKill?: (pid: number) => void;
    isAlive?: (pid: number) => boolean;
    identify?: (pid: number, procStart: string) => ProcIdentity;
  } = {},
): Promise<TerminateResult> {
  const handled = opts.handled;
  const pending: PidRecord[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (!Number.isInteger(record.pid) || record.pid <= 0 || record.pid === process.pid) continue;
    if (seen.has(record.key)) continue;
    seen.add(record.key);
    if (handled) {
      if (record.procStart ? handled.has(record.key) : handled.has(String(record.pid))) continue;
    }
    pending.push(record);
  }
  if (pending.length === 0) return { exited: [], surviving: [], unverifiable: [], ok: true };

  const timeoutMs = opts.timeoutMs ?? 5_000;
  const graceMs = Math.min(opts.graceMs ?? 500, timeoutMs);
  const pollMs = opts.pollMs ?? 25;
  const check = (rec: PidRecord) => checkHelperRecord(rec, { isAlive: opts.isAlive, identify: opts.identify });
  const send = opts.signal ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const force = opts.forceKill ?? ((pid: number) => {
    if (onWindows) {
      terminateProcessTree(pid);
    } else {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
  });

  const exited: PidRecord[] = [];
  const unverifiable: PidRecord[] = [];
  let active: PidRecord[] = [];

  const classifyAndFilter = (list: PidRecord[]): PidRecord[] => {
    const stillLive: PidRecord[] = [];
    for (const rec of list) {
      const state = check(rec);
      if (state === "dead") {
        exited.push(rec);
        markHandled(handled, rec);
      } else if (state === "unverifiable") {
        unverifiable.push(rec);
      } else {
        stillLive.push(rec);
      }
    }
    return stillLive;
  };

  const waitPhase = async (list: PidRecord[], waitMs: number): Promise<PidRecord[]> => {
    let remaining = classifyAndFilter(list);
    if (remaining.length === 0 || waitMs <= 0) return remaining;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && remaining.length > 0) {
      await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(1, deadline - Date.now()))));
      remaining = classifyAndFilter(remaining);
    }
    return remaining;
  };

  const startedAt = Date.now();
  active = classifyAndFilter(pending);
  for (const rec of active) {
    try { send(rec.pid, "SIGTERM"); } catch { /* gone */ }
  }
  active = await waitPhase(active, graceMs);

  if (active.length > 0) {
    // Re-verify identity right before escalating to SIGKILL / taskkill.
    active = classifyAndFilter(active);
    for (const rec of active) {
      try { force(rec.pid); } catch { /* gone */ }
    }
    const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
    active = await waitPhase(active, remainingMs);
  }

  return {
    exited,
    surviving: active,
    unverifiable,
    ok: active.length === 0 && unverifiable.length === 0,
  };
}

/** Terminate helper PIDs and wait for them to actually exit, escalating to
 *  SIGKILL / `taskkill /T /F` if any survive the grace window. */
export async function terminatePidsAndWait(
  pids: readonly number[],
  opts: {
    handled?: Set<string>;
    graceMs?: number;
    timeoutMs?: number;
    pollMs?: number;
    signal?: (pid: number, sig: NodeJS.Signals) => void;
    forceKill?: (pid: number) => void;
    isAlive?: (pid: number) => boolean;
  } = {},
): Promise<boolean> {
  const records: PidRecord[] = [...new Set(pids)].map((pid) => ({ pid, key: String(pid) }));
  const result = await terminatePidRecordsAndWait(records, opts);
  return result.ok;
}

/** Terminate a spawned `ChildProcess` and wait until it actually exits. */
export async function terminateChildAndWait(
  child: ChildProcess | null | undefined,
  opts: { graceMs?: number; timeoutMs?: number } = {},
): Promise<boolean> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const graceMs = Math.min(opts.graceMs ?? 500, timeoutMs);
  let onExit: (() => void) | undefined;
  const exited = new Promise<boolean>((resolve) => {
    onExit = () => resolve(true);
    child.once("exit", onExit);
  });
  try { child.stdin?.end(); } catch { /* closed */ }
  try { child.kill("SIGTERM"); } catch { /* gone */ }

  const sleep = (ms: number) => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms));
  try {
    if (await Promise.race([exited, sleep(graceMs)])) return true;
    if (child.exitCode !== null || child.signalCode !== null) return true;
    if (child.pid) {
      if (onWindows) terminateProcessTree(child.pid);
      else { try { child.kill("SIGKILL"); } catch { /* gone */ } }
    }
    const remaining = Math.max(0, timeoutMs - graceMs);
    if (await Promise.race([exited, sleep(remaining)])) return true;
    return child.exitCode !== null || child.signalCode !== null || (child.pid ? !isHelperAlive(child.pid) : true);
  } finally {
    if (onExit) child.off("exit", onExit);
  }
}

/** Recursively remove a fixture directory, retrying transient Windows file-lock
 *  errors (`EPERM`/`EBUSY`/`ENOTEMPTY`/`EACCES`) with a bounded budget. */
export async function removeDirWithRetry(
  dir: string,
  opts: {
    maxRetries?: number;
    retryDelayMs?: number;
    rm?: (path: string) => void;
    beforeRetry?: () => Promise<void> | void;
  } = {},
): Promise<void> {
  const maxRetries = opts.maxRetries ?? 15;
  const retryDelayMs = opts.retryDelayMs ?? 100;
  const rm = opts.rm ?? ((path: string) => rmSync(path, { recursive: true, force: true }));
  for (let attempt = 0; ; attempt++) {
    try {
      rm(dir);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (!code || !RETRYABLE_RM_CODES.has(code) || attempt >= maxRetries) throw err;
      await opts.beforeRetry?.();
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }
}
