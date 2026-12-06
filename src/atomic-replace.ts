import { renameSync, unlinkSync } from "node:fs";

const MAX_WINDOWS_RENAME_ATTEMPTS = 50;

export function replaceFileSync(tmp: string, file: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= MAX_WINDOWS_RENAME_ATTEMPTS
        || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) {
        try { unlinkSync(tmp); } catch { /* preserve the replacement error */ }
        throw error;
      }
      Bun.sleepSync(50);
    }
  }
}
