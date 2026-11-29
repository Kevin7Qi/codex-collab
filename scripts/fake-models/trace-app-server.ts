import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { toolCommand } from "./setup";

assert.equal(process.env.COLLAB_FIXTURE_KEY, "fixture-invalid-key");
const codex = process.env.CODEX_COLLAB_FIXTURE_REAL_CODEX;
assert(codex);
const [program, ...args] = toolCommand(codex, ...process.argv.slice(2));
const child = spawn(program, args, { stdio: ["pipe", "pipe", "inherit"] });
const trace = join(homedir(), "review-rpc.jsonl");
const record = (method: string, threadId: string | undefined) =>
  appendFileSync(trace, JSON.stringify({ method, threadId }) + "\n");
const forks = new Set<string | number>();

const requests = createInterface({ input: process.stdin, crlfDelay: Infinity });
requests.on("line", line => {
  if (line.trim()) {
    const { id, method, params } = JSON.parse(line);
    if (method === "thread/fork") forks.add(id);
    if (method === "thread/fork" || method === "review/start") record(method, params?.threadId);
  }
  child.stdin.write(line + "\n");
});
requests.on("close", () => child.stdin.end());
child.stdin.on("error", error => {
  if ((error as NodeJS.ErrnoException).code !== "EPIPE") throw error;
});

const responses = createInterface({ input: child.stdout, crlfDelay: Infinity });
responses.on("line", line => {
  if (line.trim()) {
    const { id, method, result } = JSON.parse(line);
    if (!method && forks.delete(id)) record("thread/fork result", result?.thread?.id);
  }
  process.stdout.write(line + "\n");
});
child.on("close", code => {
  requests.close();
  process.stdin.pause();
  process.exitCode = code ?? 1;
});
