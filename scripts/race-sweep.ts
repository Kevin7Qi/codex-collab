import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { repeat: { type: "string", default: "1" } } });
const repeat = Number(values.repeat);
const testCases = {
  restart: {
    filter: "the model and effort Codex chooses reach the session it starts",
    schedules: {
      baseline: {},
      "mark-100": { "reaper.before-mark-stopped": 100 },
      "mark-300": { "reaper.before-mark-stopped": 300 },
      "replace-300": { "reaper.after-record-read": 300, "send.after-stop-confirm": 100, "spawn.after-registry-before-record": 300 },
    },
  },
  "address-idle": {
    filter: "an address stays open past config address-idle",
    schedules: {
      baseline: {},
      "publish-100": { "receiver.before-running-record": 100 },
      "publish-300": { "receiver.before-running-record": 300 },
      "scan-300": { "channel.after-waiting-snapshot": 300, "channel.before-idle-close": 100 },
    },
  },
};
const [selected, onlySchedule] = positionals;
if (positionals.length > 2 || (selected && !Object.hasOwn(testCases, selected)) || !Number.isSafeInteger(repeat) || repeat < 1) {
  throw new Error("Usage: bun scripts/race-sweep.ts [restart|address-idle [schedule]] [--repeat N]");
}
if (process.platform === "win32") throw new Error("These send tests require Unix sockets");

const root = mkdtempSync(join(homedir(), ".cc-race-sweep-"));
console.log(`Race sweep: ${process.platform} ${process.arch}, Bun ${Bun.version}; logs: ${root}`);
let failures = 0;
const cwd = join(import.meta.dir, "..");
const env: NodeJS.ProcessEnv = { ...process.env, CODEX_COLLAB_NO_UPDATE_CHECK: "1" };
delete env.CODEX_COLLAB_TEST_PAUSES;
delete env.CODEX_COLLAB_TEST_PAUSE_LOG;
for (const [label, { filter, schedules }] of Object.entries(testCases)) {
  if (selected && selected !== label) continue;
  if (onlySchedule && !Object.hasOwn(schedules, onlySchedule)) throw new Error(`Unknown ${label} schedule: ${onlySchedule}`);
  for (const [schedule, delays] of Object.entries(schedules)) {
    if (onlySchedule && onlySchedule !== schedule) continue;
    let failed = 0;
    const hits = Object.fromEntries(Object.keys(delays).map(point => [point, 0]));
    for (let i = 1; i <= repeat; i++) {
      const prefix = join(root, `${label}-${schedule}-${i}`);
      const trace = `${prefix}.jsonl`;
      const result = Bun.spawnSync([process.execPath, "test", "src/commands/send.test.ts", "-t", filter], {
        cwd, env: Object.keys(delays).length
          ? { ...env, CODEX_COLLAB_TEST_PAUSES: JSON.stringify(delays), CODEX_COLLAB_TEST_PAUSE_LOG: trace }
          : env,
        stdout: "pipe", stderr: "pipe", timeout: 60_000,
      });
      const output = result.stdout.toString() + result.stderr.toString();
      writeFileSync(`${prefix}.log`, output);
      const passed = result.exitCode === 0 && /^\s*1 pass$/m.test(output);
      if (!passed) {
        failed++;
        for (const line of output.split("\n").filter(line => /\(fail\)|^error:|^ENOENT:/.test(line))) console.error(line);
      }
      if (existsSync(trace)) {
        for (const line of readFileSync(trace, "utf8").trimEnd().split("\n").filter(Boolean)) {
          const { point } = JSON.parse(line);
          if (Object.hasOwn(hits, point)) hits[point]++;
        }
      }
      console.log(`${passed ? "PASS" : "FAIL"} ${label}/${schedule} iteration ${i}/${repeat} (exit ${result.exitCode})`);
    }
    console.log(`${label}/${schedule}: ${failed}/${repeat} failed; delays=${JSON.stringify(delays)}; pause hits=${JSON.stringify(hits)}`);
    failures += failed;
  }
}
process.exitCode = failures ? 1 : 0;
