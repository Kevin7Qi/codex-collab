import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildRegistryEntry, procStartOf, writePeerEntry } from "./claude-registry";

const dir = dirname(process.execPath);
const opts = JSON.parse(readFileSync(join(dir, "fake-claude.json"), "utf8"));
const args = process.argv.slice(2);
const cwd = process.cwd();

switch (args[0]) {
  case "--bg": {
    const name = args[2];
    const bgLog = join(dir, "bg.log");
    const argsLog = join(dir, "args.log");
    const named = opts.sessions?.find((s: { name: string }) => s.name === name);
    if (opts.sessions && existsSync(join(dir, "refuse"))) {
      console.error("error: model not available");
      process.exit(1);
    }
    appendFileSync(bgLog, "bg\n");
    if (opts.sessions) appendFileSync(argsLog, args.join(" ") + "\n");
    else writeFileSync(argsLog, args.join("\n") + "\n");
    if (opts.trustGate || opts.untrusted) {
      const file = process.env.CODEX_COLLAB_CLAUDE_CONFIG!;
      const config = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      if (opts.untrusted || config.projects?.[cwd.replaceAll("\\", "/")]?.hasTrustDialogAccepted !== true) {
        console.error(`Workspace not trusted. Run \`claude\` in ${cwd} once and accept the trust prompt, then retry.`);
        process.exit(1);
      }
    }
    const refusal = (args.includes("--autocompact") && opts.refuseAutocompact) || opts.refuse;
    if (refusal) {
      console.error(refusal);
      process.exit(1);
    }
    if (opts.sessions && !named) {
      console.error(`no fake session named ${name}`);
      process.exit(1);
    }
    const n = readFileSync(bgLog, "utf8").trimEnd().split("\n").length;
    const id = opts.sessions ? `cafe010${n}` : opts.socketPath ? `cafe000${n}` : "deadbeef";
    if (id === "deadbeef") console.log("Starting background service…");
    console.log(`backgrounded · ${id} · ${name}`);
    if (opts.jobSessionId) {
      const job = join(process.env.CODEX_COLLAB_JOBS_DIR!, id);
      mkdirSync(job, { recursive: true });
      writeFileSync(join(job, "state.json"), JSON.stringify({ sessionId: opts.jobSessionId }));
    }
    if (opts.spawnDelayMs) await Bun.sleep(opts.spawnDelayMs);
    if (opts.register || opts.socketPath || named) {
      const child = spawn(process.execPath, ["hold"], { detached: true, stdio: "ignore", windowsHide: true });
      const pid = child.pid!;
      child.unref();
      if (opts.postHoldDelayMs) await Bun.sleep(opts.postHoldDelayMs);
      const start = procStartOf(pid);
      if (id === "deadbeef") appendFileSync(join(dir, "sleeper.pid"), `${pid}\n`);
      else appendFileSync(join(dir, "sleepers"), `${pid}\n`);
      if (start) {
        try { appendFileSync(join(dir, "hold.pids"), `${pid}\t${start}\n`); } catch { /* dir already removed */ }
      }
      const sessionId = named ? named.sessionId + n : opts.sessionId ? opts.sessionId + (n > 1 ? `-${n}` : "") : "s";
      const entry = buildRegistryEntry({
        pid, cwd, name, version: "2.1.261", sessionId, procStart: start,
        socketPath: named?.socketPath ?? opts.socketPath ?? `\\\\.\\pipe\\LOCAL\\claude-test-${randomUUID()}`,
      });
      writePeerEntry(join(process.env.CODEX_COLLAB_SESSIONS_DIR!, `${pid}.json`),
        { ...entry, kind: "bg", ...(id === "deadbeef" ? {} : { jobId: id }) }, named?.token ?? opts.token);
    }
    break;
  }
  case "stop":
    appendFileSync(join(dir, "stop.log"), `stop ${args[1]}\n`);
    if (opts.removeOnStop) rmSync(opts.removeOnStop, { force: true });
    if (opts.stopDelaySec) await Bun.sleep(opts.stopDelaySec * 1000);
    break;
  case "hold": {
    // Self-register with start identity so teardown can safely reap this helper
    // even if `--bg` was killed before writing `sleeper.pid` / `sleepers`, and
    // never signals a later process that reuses the same PID.
    const start = procStartOf(process.pid);
    try { appendFileSync(join(dir, "hold.pids"), start ? `${process.pid}\t${start}\n` : `${process.pid}\n`); } catch { /* dir already removed */ }
    const stopFile = typeof opts.stopFile === "string" ? opts.stopFile : undefined;
    const holdExitDelayMs = Number(opts.holdExitDelayMs ?? 0);
    const holdMs = Number(opts.holdMs ?? 300_000);
    const deadline = Date.now() + holdMs;
    while (Date.now() < deadline) {
      if (stopFile && existsSync(stopFile)) {
        if (holdExitDelayMs > 0) await Bun.sleep(holdExitDelayMs);
        break;
      }
      await Bun.sleep(stopFile ? 25 : Math.min(1000, Math.max(1, deadline - Date.now())));
    }
    break;
  }
}
