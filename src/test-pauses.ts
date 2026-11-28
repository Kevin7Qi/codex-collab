import { appendFileSync } from "node:fs";

const points = [
  "reaper.after-record-read",
  "reaper.before-mark-stopped",
  "send.after-stop-confirm",
  "spawn.after-registry-before-record",
  "receiver.before-running-record",
  "channel.after-waiting-snapshot",
  "channel.before-idle-close",
] as const;

function configure(spec: string) {
  const values: unknown = JSON.parse(spec);
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("CODEX_COLLAB_TEST_PAUSES must be a JSON object");
  const delays = new Map<string, number>();
  for (const [point, ms] of Object.entries(values)) {
    if (!points.some(name => name === point) || !Number.isInteger(ms) || ms < 0 || ms > 5000) {
      throw new Error(`Invalid test pause ${point}: expected a known point and integer delay of 0–5000 ms`);
    }
    delays.set(point, ms);
  }
  const clock = new Int32Array(new SharedArrayBuffer(4));
  const log = process.env.CODEX_COLLAB_TEST_PAUSE_LOG;
  return (point: typeof points[number], detail: object) => {
    const ms = delays.get(point);
    if (ms === undefined) return;
    if (log) {
      try {
        appendFileSync(log, JSON.stringify({ at: Date.now(), pid: process.pid, point, ms, ...detail }) + "\n");
      } catch {}
    }
    if (ms > 0) Atomics.wait(clock, 0, 0, ms);
  };
}

const spec = process.env.CODEX_COLLAB_TEST_PAUSES;
export const testPause = spec ? configure(spec) : undefined;
