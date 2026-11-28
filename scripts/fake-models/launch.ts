import { appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { modelDelays, startFakeServer } from "./server";
import { configureTools, createFixture } from "./setup";

function options() {
  const parsed = parseArgs({ allowPositionals: true, options: {
    install: { type: "boolean" }, keep: { type: "boolean" }, repeat: { type: "string", default: "1" },
  } });
  const repeat = Number(parsed.values.repeat);
  if (parsed.positionals.length > 1 || !Number.isSafeInteger(repeat) || repeat < 1) throw new Error("Expected at most one scenario and a positive repeat count");
  return { ...parsed.values, names: parsed.positionals, repeat };
}
const { install, keep, names, repeat } = (() => {
  try { return options(); } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error("Usage: bun run test:fake-models [scenario] [--install] [--keep] [--repeat N]");
    process.exit(2);
  }
})();

const delays = modelDelays(process.env.CODEX_COLLAB_FIXTURE_DELAYS);
const pauseSpec = process.env.CODEX_COLLAB_TEST_PAUSES;
let worker: ReturnType<typeof Bun.spawn> | undefined;
let interrupted = false;
const stop = (signal: NodeJS.Signals) => {
  interrupted = true;
  worker?.kill(signal);
};

async function runIteration() {
  let home: string | undefined;
  let succeeded = false;
  const server = startFakeServer(data => {
    if (home) appendFileSync(join(home, "model.jsonl"), JSON.stringify(data) + "\n");
  }, delays);
  try {
    const fixture = createFixture(server.port!);
    home = fixture.home;
    console.log(`Fixture: ${home}`);
    await configureTools(fixture.env, !!install);
    if (interrupted) return false;
    worker = Bun.spawn([process.execPath, join(import.meta.dir, "scenarios.ts"), ...names], {
      cwd: fixture.workspace,
      env: {
        ...fixture.env,
        CODEX_COLLAB_FIXTURE_PINNED: install ? "1" : "0",
        ...(pauseSpec ? { CODEX_COLLAB_TEST_PAUSES: pauseSpec, CODEX_COLLAB_TEST_PAUSE_LOG: join(home, "pauses.jsonl") } : {}),
      },
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    });
    succeeded = await worker.exited === 0;
    return succeeded;
  } finally {
    worker = undefined;
    await server.stop(true);
    if (home) {
      if (succeeded && !keep) await removeProfile(home);
      else console.log(`Fixture logs retained in ${home}`);
    }
  }
}

async function removeProfile(path: string) {
  // The app-server can still be closing SQLite files after the broker socket closes.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 2 });
      return;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (attempt === 3 || (code !== "EBUSY" && code !== "EPERM")) {
        throw new Error(`Could not remove fixture profile ${path}`, { cause: error });
      }
      await Bun.sleep(600);
    }
  }
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
let failed = 0;
let attempted = 0;
try {
  for (let i = 1; i <= repeat && !interrupted; i++) {
    attempted++;
    if (repeat > 1) console.log(`Fixture iteration ${i}/${repeat}`);
    try {
      if (!await runIteration()) failed++;
    } catch (error) {
      console.error(error);
      failed++;
    }
  }
} finally {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
}
if (repeat > 1) console.log(`Fixture repeat: ${failed}/${attempted} failed`);
process.exitCode = failed || interrupted ? 1 : 0;
