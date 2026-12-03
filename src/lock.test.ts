import { expect, spyOn, test } from "bun:test";
import * as fs from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { acquireLockSync } from "./lock";

const denied = Object.assign(new Error("operation not permitted"), { code: "EPERM" });

test.each([1, 2])("handles %i Windows EPERM errors when opening a lock", (failures) => {
  const platform = process.platform;
  const dir = fs.mkdtempSync(join(tmpdir(), "codex-collab-lock-"));
  const lockPath = join(dir, "test.lock");
  const open = fs.openSync;
  let opens = 0;
  const spy = spyOn(fs, "openSync").mockImplementation((...args) => {
    if (args[0] === lockPath && ++opens <= failures) throw denied;
    return open(...args);
  });
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    const acquire = () => acquireLockSync(lockPath, { maxAttempts: 2 });
    if (failures === 1) {
      const release = acquire();
      release();
      expect(fs.existsSync(lockPath)).toBe(false);
    } else {
      expect(acquire).toThrow(denied);
    }
    expect(opens).toBe(2);
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    spy.mockRestore();
    fs.rmSync(dir, { recursive: true });
  }
});
