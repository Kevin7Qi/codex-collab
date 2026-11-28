import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const probe = `
  import { testPause } from "./test-pauses";
  console.log(typeof testPause);
  testPause?.("reaper.after-record-read", { job: "fixture" });
  testPause?.("reaper.before-mark-stopped", { job: "fixture" });
`;

test("race pauses are absent without opt-in, even with a trace path", () => {
  const env = { ...process.env };
  delete env.CODEX_COLLAB_TEST_PAUSES;
  env.CODEX_COLLAB_TEST_PAUSE_LOG = "unused";
  const child = Bun.spawnSync([process.execPath, "-e", probe], { cwd: import.meta.dir, env });
  expect(child.exitCode).toBe(0);
  expect(child.stdout.toString().trim()).toBe("undefined");
});

test("race pauses trace only configured points, including zero-delay probes", () => {
  const dir = mkdtempSync(join(tmpdir(), "cc-test-pauses-"));
  const log = join(dir, "pauses.jsonl");
  try {
    const child = Bun.spawnSync([process.execPath, "-e", probe], {
      cwd: import.meta.dir,
      env: { ...process.env, CODEX_COLLAB_TEST_PAUSES: '{"reaper.before-mark-stopped":0}', CODEX_COLLAB_TEST_PAUSE_LOG: log },
    });
    expect(child.exitCode).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
      expect.objectContaining({ point: "reaper.before-mark-stopped", ms: 0, job: "fixture" }),
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("race pauses do not throw when the trace path cannot be written", () => {
  const child = Bun.spawnSync([process.execPath, "-e", probe], {
    cwd: import.meta.dir,
    env: { ...process.env, CODEX_COLLAB_TEST_PAUSES: '{"reaper.before-mark-stopped":0}', CODEX_COLLAB_TEST_PAUSE_LOG: import.meta.dir },
  });
  expect(child.exitCode).toBe(0);
});
