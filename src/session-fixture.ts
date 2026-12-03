import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildRegistryEntry, procStartOf } from "./claude-registry";

const dir = dirname(process.execPath);
const opts = JSON.parse(readFileSync(join(dir, "fake-claude.json"), "utf8"));
const args = process.argv.slice(2);
const cwd = process.cwd();

switch (args[0]) {
  case "--bg": {
    const name = args[2];
    appendFileSync(join(dir, "bg.log"), "bg\n");
    writeFileSync(join(dir, "args.log"), args.join("\n") + "\n");
    if (opts.trustGate) {
      const config = JSON.parse(readFileSync(process.env.CODEX_COLLAB_CLAUDE_CONFIG!, "utf8"));
      if (config.projects?.[cwd.replaceAll("\\", "/")]?.hasTrustDialogAccepted !== true) {
        console.error(`Workspace not trusted. Run \`claude\` in ${cwd} once and accept the trust prompt, then retry.`);
        process.exit(1);
      }
    }
    const refusal = (args.includes("--autocompact") && opts.refuseAutocompact) || opts.refuse;
    if (refusal) {
      console.error(refusal);
      process.exit(1);
    }
    console.log("Starting background service…");
    console.log(`backgrounded · deadbeef · ${name}`);
    if (opts.jobSessionId) {
      const job = join(process.env.CODEX_COLLAB_JOBS_DIR!, "deadbeef");
      mkdirSync(job, { recursive: true });
      writeFileSync(join(job, "state.json"), JSON.stringify({ sessionId: opts.jobSessionId }));
    }
    if (opts.register) {
      const child = spawn(process.execPath, ["hold"], { detached: true, stdio: "ignore", windowsHide: true });
      const pid = child.pid!;
      child.unref();
      writeFileSync(join(dir, "sleeper.pid"), `${pid}\n`);
      const entry = buildRegistryEntry({
        pid, cwd, name, version: "2.1.261", sessionId: "s", procStart: procStartOf(pid),
        socketPath: `\\\\.\\pipe\\LOCAL\\claude-test-${randomUUID()}`,
      });
      writeFileSync(join(process.env.CODEX_COLLAB_SESSIONS_DIR!, `${pid}.json`), JSON.stringify({ ...entry, kind: "bg" }));
    }
    break;
  }
  case "stop":
    appendFileSync(join(dir, "stop.log"), `stop ${args[1]}\n`);
    if (opts.removeOnStop) rmSync(opts.removeOnStop, { force: true });
    break;
  case "hold":
    await Bun.sleep(300_000);
    break;
}
