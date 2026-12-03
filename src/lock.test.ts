import { expect, spyOn, test } from "bun:test";
import * as fs from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { acquireLockAsync, acquireLockSync } from "./lock";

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
