import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ownPidDomain, processLockHolder } from "./claude-registry";
import { acquireLockAsync, acquireLockSync, LockTimeoutError } from "./lock";

const denied = Object.assign(new Error("operation not permitted"), { code: "EPERM" });

test.each([
  [1, 2, 2],
  [2, 2, 2],
  [60, 60, 50],
])("handles %i Windows EPERM errors with maxAttempts=%i", async (failures, maxAttempts, expectedOpens) => {
  const platform = process.platform;
  const dir = fs.mkdtempSync(join(tmpdir(), "codex-collab-lock-"));
  const lockPath = join(dir, "test.lock");
  const open = fs.openSync;
  let opens = 0;
  const spy = spyOn(fs, "openSync").mockImplementation((...args) => {
    if (args[0] === lockPath && ++opens <= failures) throw denied;
    return open(...args);
  });
  const sleepSync = spyOn(Bun, "sleepSync").mockImplementation(() => {});
  const sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    for (const acquire of [acquireLockSync, acquireLockAsync]) {
      opens = 0;
      if (failures === 1) {
        const release = await acquire(lockPath, { maxAttempts });
        release();
        expect(fs.existsSync(lockPath)).toBe(false);
      } else {
        await expect(Promise.resolve().then(() => acquire(lockPath, { maxAttempts }))).rejects.toBe(denied);
      }
      expect(opens).toBe(expectedOpens);
    }
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    spy.mockRestore();
    sleepSync.mockRestore();
    sleep.mockRestore();
    fs.rmSync(dir, { recursive: true });
  }
});

describe("a lock that names its holder", () => {
  let dir: string;
  let lockPath: string;
  const quick = { maxAttempts: 4, staleThresholdMs: 60_000, holder: processLockHolder };
  beforeEach(() => { dir = fs.mkdtempSync(join(tmpdir(), "codex-collab-lock-")); lockPath = join(dir, "test.lock"); });
  afterEach(() => { fs.rmSync(dir, { recursive: true }); });

  test("is taken over when the holder was killed and the lock is old enough, and not while it runs", async () => {
    const script = join(dir, "hold.ts");
    fs.writeFileSync(script, `
      const { acquireLockSync } = await import(${JSON.stringify(join(import.meta.dir, "lock.ts"))});
      const { processLockHolder: holder } = await import(${JSON.stringify(join(import.meta.dir, "claude-registry.ts"))});
      acquireLockSync(${JSON.stringify(lockPath)}, { holder });
      console.log("held");
      await Bun.sleep(60_000);
    `);
    const child = Bun.spawn([process.execPath, "run", script], { stdout: "pipe", windowsHide: true });
    try {
      await child.stdout.getReader().read();
      expect(() => acquireLockSync(lockPath, quick)).toThrow(LockTimeoutError);
      await expect(acquireLockAsync(lockPath, quick)).rejects.toThrow(LockTimeoutError);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    await expect(acquireLockAsync(lockPath, { ...quick, goneHolderAgeMs: 60_000 })).rejects.toThrow(LockTimeoutError);
    const release = await acquireLockAsync(lockPath, quick);
    expect(JSON.parse(fs.readFileSync(lockPath, "utf-8")).pid).toBe(process.pid);
    release();
    expect(fs.readdirSync(dir)).toEqual(["hold.ts"]);
  }, 30_000);

  test("is left to its age when it names nobody, or a process that cannot be checked from here", () => {
    for (const name of ["", "not json", JSON.stringify({ pid: 99999999, pidDomain: "linux:elsewhere:pid:[1]" })]) {
      fs.writeFileSync(lockPath, name);
      if (name.includes("elsewhere") && ownPidDomain() === null) continue; // no pid domains on this OS
      expect(() => acquireLockSync(lockPath, quick)).toThrow(LockTimeoutError);
    }
  });

  test("is taken over however new it is, unless it has to be of an age", () => {
    const holder = { self: () => "me", gone: () => true };
    fs.writeFileSync(lockPath, "gone");
    const ahead = new Date(Date.now() + 5_000);
    fs.utimesSync(lockPath, ahead, ahead);
    expect(() => acquireLockSync(lockPath, { ...quick, holder, goneHolderAgeMs: 1000 })).toThrow(LockTimeoutError);
    acquireLockSync(lockPath, { ...quick, holder })();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test("taken by another process while this one looked is never touched", () => {
    let releaseOther: (() => void) | undefined;
    let taken = 0;
    fs.writeFileSync(lockPath, "gone");
    const holder = { self: () => "me", gone: (name: string) => {
      if (name !== "gone") return false;
      fs.unlinkSync(lockPath);
      releaseOther = acquireLockSync(lockPath, { holder: { self: () => "other", gone: () => false } });
      taken = fs.statSync(lockPath).ctimeMs;
      return true;
    } };
    expect(() => acquireLockSync(lockPath, { ...quick, holder })).toThrow(LockTimeoutError);
    expect(fs.readFileSync(lockPath, "utf-8")).toBe("other");
    expect(fs.statSync(lockPath).ctimeMs).toBe(taken); // not moved away and back either
    releaseOther!();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test("is broken by one contender at a time, and one that died at it holds nobody up", () => {
    const holder = { self: () => "me", gone: () => true };
    fs.writeFileSync(lockPath, "gone");
    fs.writeFileSync(`${lockPath}.takeover`, "");
    expect(() => acquireLockSync(lockPath, { ...quick, holder })).toThrow(LockTimeoutError);
    expect(fs.readFileSync(lockPath, "utf-8")).toBe("gone");
    const old = new Date(Date.now() - 61_000);
    fs.utimesSync(`${lockPath}.takeover`, old, old);
    acquireLockSync(lockPath, { ...quick, maxAttempts: 60, holder })();
    expect(fs.readdirSync(dir)).toEqual([]);
  }, 20_000);
});
