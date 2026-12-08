// src/test-helpers.ts — helpers shared by tests

import type { ChildProcess } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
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

/** Read unique, valid helper PIDs (never our own) from one or more PID files. */
export function readPidFiles(files: readonly string[]): number[] {
  const pids = new Set<number>();
  for (const file of files) {
    let text: string;
    try { text = readFileSync(file, "utf-8"); } catch { continue; }
    for (const token of text.split(/\s+/)) {
      if (!token) continue;
      const pid = Number(token);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
    }
  }
  return [...pids];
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

/** Terminate helper PIDs and wait for them to actually exit, escalating to
 *  SIGKILL / `taskkill /T /F` if any survive the grace window. */
export async function terminatePidsAndWait(
  pids: readonly number[],
  opts: {
    graceMs?: number;
    timeoutMs?: number;
    pollMs?: number;
    signal?: (pid: number, sig: NodeJS.Signals) => void;
    forceKill?: (pid: number) => void;
    isAlive?: (pid: number) => boolean;
  } = {},
): Promise<boolean> {
  const targets = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid))];
  if (targets.length === 0) return true;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const graceMs = Math.min(opts.graceMs ?? 500, timeoutMs);
  const pollMs = opts.pollMs ?? 25;
  const alive = opts.isAlive ?? isHelperAlive;
  const send = opts.signal ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const force = opts.forceKill ?? ((pid: number) => {
    if (onWindows) {
      terminateProcessTree(pid);
    } else {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
  });

  const startedAt = Date.now();
  for (const pid of targets) {
    if (!alive(pid)) continue;
    try { send(pid, "SIGTERM"); } catch { /* gone */ }
  }
  if (await waitForPidsExit(targets, { timeoutMs: graceMs, pollMs, isAlive: alive })) return true;

  for (const pid of targets) {
    if (alive(pid)) {
      try { force(pid); } catch { /* gone */ }
    }
  }
  const remaining = Math.max(0, timeoutMs - (Date.now() - startedAt));
  return waitForPidsExit(targets, { timeoutMs: remaining, pollMs, isAlive: alive });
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
