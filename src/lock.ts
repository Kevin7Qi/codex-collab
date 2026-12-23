// src/lock.ts — Advisory file locks shared by threads.ts (sync) and broker.ts (async)
//
// Semantics shared by both variants:
// - Acquisition creates `lockPath` with O_CREAT|O_EXCL and spins with
//   30-70ms jitter on contention.
// - A lock older than the stale threshold (likely orphaned by a crashed
//   process) is broken via rename to a unique tombstone. rename is atomic,
//   so when several contenders decide the same lock is stale exactly one
//   wins the break — the unlink-then-recreate approach this replaces let
//   two contenders both "acquire" (the second unlink removed the first
//   winner's fresh lock).
// - The stale check runs inside the retry loop, so a crashed holder costs
//   one retry interval, not the full spin, before recovery.
// - A lock taken with a `holder` names the process that has it, and is broken
//   once that process is gone, without waiting for the stale threshold: a
//   command killed outright (on Windows, every kill is) runs no cleanup.
// - release() only unlinks the lock file while it is still the one this
//   process created (verified via inode), so a release after a stale-break
//   cannot delete the breaker's live lock.

import { openSync, closeSync, readFileSync, unlinkSync, statSync, fstatSync, renameSync, writeSync } from "fs";
import { randomBytes } from "crypto";

export interface LockOptions {
  /** Max acquisition attempts (default 600 ≈ 30s at 50ms average sleep). */
  maxAttempts?: number;
  /** Age beyond which a held lock is considered orphaned (default 60s). */
  staleThresholdMs?: number;
  /** Names the process that takes the lock, and says of a name whether its
   *  process is certainly gone. */
  holder?: LockHolder;
  /** How old the lock of a holder that is gone must be before it is broken
   *  (default 0): time for what the holder left running to finish. */
  goneHolderAgeMs?: number;
}

export interface LockHolder {
  self(): string;
  gone(name: string): boolean;
}

const DEFAULT_MAX_ATTEMPTS = 600;
const DEFAULT_STALE_THRESHOLD_MS = 60_000;
const MAX_WINDOWS_EPERM_ATTEMPTS = 50;
/** How often a waiting process looks whether the holder is still there: it can take a `ps`. */
const HOLDER_CHECK_MS = 1000;
/** The guard is held for two looks at a file and a rename: past this its holder died in between. */
const GUARD_STALE_MS = 60_000;

/** Acquisition gave up while another process legitimately held the lock. */
export class LockTimeoutError extends Error {
  constructor(lockPath: string, heldForMs: number | null) {
    super(
      heldForMs !== null
        ? `lock held for ${Math.round(heldForMs / 1000)}s (not yet stale)`
        : "lock is contended",
    );
    this.name = "LockTimeoutError";
  }
}

/** Open the lock file exclusively, distinguishing contention from a transient open error. */
function tryOpen(lockPath: string, canRetryEperm: boolean): number | "contended" | "retry" {
  try {
    return openSync(lockPath, "wx");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return "contended";
    // Windows can deny an open while the previous holder's lock is pending deletion.
    // Keep the original error if it persists rather than reporting a held lock.
    if (process.platform === "win32" && code === "EPERM" && canRetryEperm) return "retry";
    throw e;
  }
}

/** Age of the lock file in ms, or null if it cannot be statted. */
function lockAgeMs(lockPath: string): number | null {
  try {
    return Date.now() - statSync(lockPath).mtimeMs;
  } catch {
    return null;
  }
}

/** Break the lock iff it is older than the stale threshold. Rename-to-
 *  tombstone guarantees a single winner; losers see ENOENT and just retry. */
function tryBreakStaleLock(lockPath: string, staleThresholdMs: number): void {
  const age = lockAgeMs(lockPath);
  if (age === null || age < staleThresholdMs) return;
  breakLock(lockPath);
}

function breakLock(lockPath: string): void {
  const tombstone = `${lockPath}.stale-${process.pid}-${randomBytes(3).toString("hex")}`;
  try {
    renameSync(lockPath, tombstone);
  } catch {
    return; // another contender broke it (or the holder released) — retry normally
  }
  try {
    unlinkSync(tombstone);
  } catch {
    // Leaving a tombstone behind is harmless — it has a unique name.
  }
}

/** The lock file as it is now: who it names, how old it is, and a key no
 *  other lock at this path shares. Null when there is none. */
function lookAt(lockPath: string): { name: string; age: number; key: string } | null {
  try {
    const name = readFileSync(lockPath, "utf-8");
    const { ino, mtimeMs } = statSync(lockPath);
    // A file's time is finer than the clock's: one just written can seem to
    // be from a moment ahead.
    return { name, age: Math.max(0, Date.now() - mtimeMs), key: `${ino} ${mtimeMs} ${name}` };
  } catch {
    return null;
  }
}

/** Break a lock that names its holder: it is stale, or the holder is gone.
 *  Finding that out takes time (it can start a `ps`), in which another
 *  contender may break the lock and take it. So one contender at a time does
 *  the breaking, under a guard of its own, and only to the very lock it
 *  looked at: a lock in use is never moved, not even for a moment. */
function tryBreakNamedLock(lockPath: string, staleThresholdMs: number, holder: LockHolder, goneHolderAgeMs: number): void {
  const seen = lookAt(lockPath);
  if (!seen) return;
  // Unnamed: just created, or by a version that names no holder. Its age decides.
  const abandoned = seen.age >= staleThresholdMs || (seen.age >= goneHolderAgeMs && seen.name !== "" && holder.gone(seen.name));
  if (!abandoned) return;
  const guardPath = `${lockPath}.takeover`;
  let guard: number;
  try {
    guard = openSync(guardPath, "wx");
  } catch {
    tryBreakStaleLock(guardPath, GUARD_STALE_MS);
    return;
  }
  try {
    if (lookAt(lockPath)?.key === seen.key) breakLock(lockPath);
  } finally {
    makeRelease(guard, guardPath)();
  }
}

/** What a contender does between attempts to a lock someone else has. */
function breaker(lockPath: string, staleThresholdMs: number, { holder, goneHolderAgeMs = 0 }: LockOptions = {}): () => void {
  if (!holder) return () => tryBreakStaleLock(lockPath, staleThresholdMs);
  let nextLook = 0;
  return () => {
    if (Date.now() < nextLook) return;
    nextLook = Date.now() + HOLDER_CHECK_MS;
    tryBreakNamedLock(lockPath, staleThresholdMs, holder, goneHolderAgeMs);
  };
}

function nameHolder(fd: number, holder: LockHolder | undefined): void {
  if (!holder) return;
  try { writeSync(fd, holder.self()); } catch { /* unnamed: broken by age alone */ }
}

function makeRelease(fd: number, lockPath: string): () => void {
  return () => {
    // Verify the lock file on disk is still the one we created before
    // unlinking — after a stale-break it belongs to the breaking process.
    let stillOurs = true;
    try {
      const held = fstatSync(fd);
      const onDisk = statSync(lockPath);
      stillOurs = held.ino === onDisk.ino && held.dev === onDisk.dev;
    } catch {
      stillOurs = false; // gone or unreadable — nothing for us to unlink
    }
    try {
      closeSync(fd);
    } catch (e) {
      console.error(`[codex] Warning: lock fd close failed: ${(e as Error).message}`);
    }
    if (!stillOurs) return;
    try {
      unlinkSync(lockPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(`[codex] Warning: lock cleanup failed: ${(e as Error).message}`);
      }
    }
  };
}

/**
 * Acquire the lock, blocking the thread between attempts (Bun.sleepSync).
 * Returns a release function. Throws LockTimeoutError when a live holder
 * outlasts the spin; propagates unexpected filesystem errors.
 */
export function acquireLockSync(lockPath: string, opts?: LockOptions): () => void {
  const maxAttempts = opts?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const staleThresholdMs = opts?.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
  let epermAttempts = 0;
  const tryBreak = breaker(lockPath, staleThresholdMs, opts);
  for (let i = 0; i < maxAttempts; i++) {
    const result = tryOpen(lockPath, i + 1 < maxAttempts && epermAttempts + 1 < MAX_WINDOWS_EPERM_ATTEMPTS);
    if (typeof result === "number") {
      nameHolder(result, opts?.holder);
      return makeRelease(result, lockPath);
    }
    if (result === "contended") tryBreak();
    else epermAttempts++;
    Bun.sleepSync(30 + Math.random() * 40);
  }
  throw new LockTimeoutError(lockPath, lockAgeMs(lockPath));
}

/**
 * Acquire the lock without blocking the event loop between attempts —
 * signal handlers and timers keep running during contention (the sync
 * variant's Bun.sleepSync spin blocks them for up to the full 30s).
 */
export async function acquireLockAsync(lockPath: string, opts?: LockOptions): Promise<() => void> {
  const maxAttempts = opts?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const staleThresholdMs = opts?.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
  let epermAttempts = 0;
  const tryBreak = breaker(lockPath, staleThresholdMs, opts);
  for (let i = 0; i < maxAttempts; i++) {
    const result = tryOpen(lockPath, i + 1 < maxAttempts && epermAttempts + 1 < MAX_WINDOWS_EPERM_ATTEMPTS);
    if (typeof result === "number") {
      nameHolder(result, opts?.holder);
      return makeRelease(result, lockPath);
    }
    if (result === "contended") tryBreak();
    else epermAttempts++;
    await Bun.sleep(30 + Math.random() * 40);
  }
  throw new LockTimeoutError(lockPath, lockAgeMs(lockPath));
}
