import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensureConnection, isBrokerAlive, loadBrokerState, parseEndpoint } from "../../src/broker";
import { connectToBroker } from "../../src/broker-client";
import { readHostClaim, writeMessage } from "../../src/claude-channel";
import { procStartTicksOf, sessionsDir } from "../../src/claude-registry";
import { parseBackgroundId } from "../../src/claude-sessions";
import { connectDirect, type AppServerClient } from "../../src/client";
import { hookRanIn } from "../../src/codex-hooks";
import { EXIT_CODES } from "../../src/commands/shared";
import { resolveStateDir } from "../../src/config";
import { readPeerState } from "../../src/peer";
import { isProcessAlive } from "../../src/process";
import { connectAppServer, controlSocketPath } from "../../src/shared-server";
import type { ThreadStartResponse, TurnCompletedParams } from "../../src/types";
import { toolCommand } from "./setup";

const cwd = process.cwd();
const home = homedir();
const pinned = process.env.CODEX_COLLAB_FIXTURE_PINNED === "1";
assert(process.env.COLLAB_FIXTURE_KEY === "fixture-invalid-key" && process.env.CODEX_HOME === join(home, ".codex") && cwd === join(home, "ws"),
  "Run via bun run test:fake-models, not directly");
const stateDir = resolveStateDir(cwd);
const cli = [process.execPath, join(import.meta.dir, "../../src/cli.ts")];
const model = "gpt-5.4";
const commandLog = join(home, "commands.log");
const modelLog = join(home, "model.jsonl");
const jobs = new Set<string>();
let claudeUsed = false;

async function command(argv: string[], env: Record<string, string> = {}, timeout = 40_000) {
  const proc = Bun.spawn(argv, {
    cwd, env: { ...process.env, ...env }, stdin: "ignore",
    stdout: "pipe", stderr: "pipe", timeout, killSignal: "SIGKILL",
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  appendFileSync(commandLog, `$ ${argv.join(" ")}\nexit ${code}\n${stdout}${stderr}\n`);
  return { code, stdout, stderr, output: stdout + stderr };
}

async function ok(argv: string[], env?: Record<string, string>) {
  const result = await command(argv, env);
  assert.equal(result.code, 0, result.output);
  return result.output;
}

const run = (...args: string[]) => [...cli, "run", "--model", model, "--sandbox", "read-only", "--timeout", "20", ...args];
function claude(...args: string[]) {
  claudeUsed = true;
  return toolCommand("claude", ...args);
}

async function until<T>(look: () => T | undefined, label: string, timeout = 8000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = look();
    if (value !== undefined) return value;
    await Bun.sleep(75);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function waitForTurn(client: AppServerClient, threadId: string, timeoutMs = 10_000) {
  const { promise, resolve } = Promise.withResolvers<TurnCompletedParams["turn"]>();
  const off = client.on("turn/completed", params => {
    const event = params as TurnCompletedParams;
    if (event.threadId === threadId) resolve(event.turn);
  });
  return {
    async wait() {
      const { promise: timeout, reject } = Promise.withResolvers<never>();
      const timer = setTimeout(() => reject(new Error(`No turn completion for ${threadId}`)), timeoutMs);
      try { return await Promise.race([promise, timeout]); }
      finally { clearTimeout(timer); off(); }
    },
  };
}

const thread = (client: AppServerClient) => client.request<ThreadStartResponse>("thread/start", { cwd, model, sandbox: "read-only", approvalPolicy: "never" });
const turn = (client: AppServerClient, threadId: string, text: string) => client.request("turn/start", { threadId, input: [{ type: "text", text }] });
const logs = () => existsSync(modelLog) ? readFileSync(modelLog, "utf8") : "";

async function runScenario() {
  assert.match(await ok(run("--content-only", "FIXTURE_RUN")), /FIXTURE_RUN_OK/);
}

async function detach() {
  const started = await ok(run("--detach", "FIXTURE_DETACH"));
  const detached = started.match(/Detached: thread (\S+) running/);
  assert(detached, started);
  const output = await ok([...cli, "follow", detached[1]]);
  assert.match(output, /FIXTURE_DETACH_OK/);
  assert.match(output, /completed/);
}

async function broker() {
  const a = await ensureConnection(cwd, true);
  try {
    const endpoint = loadBrokerState(stateDir)?.endpoint;
    assert(a.isBrokered && endpoint, "Expected a running workspace broker, not a direct fallback");
    const b = await connectToBroker({ endpoint });
    try {
      const one = (await thread(a)).thread.id;
      const two = (await thread(b)).thread.id;
      assert.notEqual(one, two);
      const doneA = waitForTurn(a, one);
      const doneB = waitForTurn(b, two);
      await turn(a, one, "FIXTURE_BROKER_A");
      await assert.rejects(turn(b, one, "Unexpected same-thread turn"), (error: unknown) => (
        (error as { rpcCode?: number }).rpcCode === -32001
      ));
      await turn(b, two, "FIXTURE_BROKER_B");
      // The server completes A only after it receives B's model request.
      const completed = await Promise.all([doneA.wait(), doneB.wait()]);
      assert.deepEqual(completed.map(t => t.status), ["completed", "completed"]);
    } finally { await b.close(); }
  } finally { await a.close(); }
}

async function send() {
  const result = await ok(toolCommand("codex", "exec", "--json", "FIXTURE_SENDER"));
  const started = result.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line)).find(event => event.type === "thread.started");
  assert(started?.thread_id, "Codex did not start a sender thread");
  const env = { CODEX_THREAD_ID: started.thread_id };
  claudeUsed = true;
  const output = await ok([...cli, "send", "--new", "FIXTURE_SEND verify auto-spawn and mailbox", "--timeout", "20"], env);
  assert.match(output, /Starting a new session.*background/i);
  assert.match(output, /status: replied/);
  assert.match(output, /FIXTURE_MAILBOX_REPLY/);
  assert.match(await ok([...cli, "messages"], env), /FIXTURE_MAILBOX_REPLY/);
}

async function shared() {
  const socketPath = controlSocketPath();
  assert(!existsSync(socketPath), "Expected an isolated profile without a running Codex daemon");
  const daemonDir = join(home, ".codex", "app-server-daemon");
  if (process.platform === "win32") {
    await ok(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `
      $ErrorActionPreference = 'Stop'
      $owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
      $acl = [System.Security.AccessControl.DirectorySecurity]::new()
      $acl.SetOwner($owner)
      $acl.SetAccessRuleProtection($true, $false)
      $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
        $owner, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
      [System.IO.Directory]::CreateDirectory($env:CODEX_COLLAB_FIXTURE_DAEMON_DIR, $acl) | Out-Null
    `], { CODEX_COLLAB_FIXTURE_DAEMON_DIR: daemonDir });
  } else {
    mkdirSync(daemonDir, { mode: 0o700 });
  }
  writeFileSync(join(daemonDir, "settings.json"), JSON.stringify({ updater: { autoUpdateEnabled: false } }));
  let client: AppServerClient | undefined;
  let started = false;
  await ok([...cli, "config", "server", "shared"]);
  try {
    await ok([...cli, "config", "codex-hook", "on"]);
    const start = await command(toolCommand("codex", "app-server", "daemon", "start"), {}, 120_000);
    assert.equal(start.code, 0, start.output);
    started = true;
    const attached = client = await connectAppServer();
    assert.deepEqual(attached.server, { kind: "shared", socketPath });

    const listHooks = async () => {
      const { data } = await attached.request<{
        data: Array<{ hooks: Array<{ key: string; currentHash: string; trustStatus: string }> }>;
      }>("hooks/list", { cwds: [cwd] });
      return data.flatMap(entry => entry.hooks);
    };
    const hooks = await listHooks();
    assert.equal(hooks.length, 3, "Expected only the three installed codex-collab hooks");
    await attached.request("config/batchWrite", {
      edits: hooks.map(hook => ({
        keyPath: `hooks.state.${JSON.stringify(hook.key)}.trusted_hash`,
        value: hook.currentHash,
        mergeStrategy: "upsert",
      })),
      reloadUserConfig: true,
    });

    assert((await listHooks()).every(hook => hook.trustStatus === "trusted"), "Codex did not trust the fixture hooks");
    const hookResults: unknown[] = [];
    attached.on("hook/completed", event => hookResults.push(event));
    const { thread: { id } } = await thread(attached);
    writeMessage(stateDir, id, { fromName: "fixture-claude", replyPath: "/fixture", text: "FIXTURE_HOOK_MAIL" });
    const first = waitForTurn(attached, id, 25_000);
    await turn(attached, id, "FIXTURE_SHARED");
    assert.equal((await first.wait()).status, "completed");
    assert.match(logs(), /FIXTURE_SHARED_OK/);
    assert(hookRanIn(id), `Hook execution not recorded: ${JSON.stringify(hookResults)}`);
    assert.match(logs(), /"receivedSharedHookMail":true/, "The regular shared turn did not receive the mailbox message from the hook");

    const offset = logs().length;
    writeMessage(stateDir, id, { fromName: "fixture-claude", replyPath: "/fixture", text: "FIXTURE_SHARED_WAKE" });
    const woken = waitForTurn(attached, id, 25_000);
    // Bun -e takes argv[1] from its first positional argument; use the CLI's hook identity.
    const wake = await command([cli[0], "-e", `
      const { wakeThread } = await import(process.argv[3]);
      console.log(JSON.stringify(await wakeThread(process.argv[2])));
    `, cli[1], id, join(import.meta.dir, "../../src/codex-wake.ts")]);
    assert.equal(wake.code, 0, wake.output);
    assert.deepEqual(JSON.parse(wake.stdout), { woke: true, messages: 1 });
    assert.equal((await woken.wait()).status, "completed");
    assert.match(logs().slice(offset), /FIXTURE_SHARED_WAKE_OK/);
  } finally {
    try {
      try { await client?.close(); }
      finally {
        if (started || existsSync(socketPath)) await ok(toolCommand("codex", "app-server", "daemon", "stop"));
      }
    } finally {
      await ok([...cli, "config", "codex-hook", "off"]);
      await ok([...cli, "config", "server", "auto"]);
    }
  }
}

type PeerRecord = { cwd?: string; name?: string; pid?: number; procStart?: string };
function normalizeFixtureRegistry() {
  for (const name of readdirSync(sessionsDir()).filter(name => /^\d+\.json$/.test(name))) {
    const file = join(sessionsDir(), name);
    try {
      const entry = JSON.parse(readFileSync(file, "utf8")) as PeerRecord;
      if (entry.cwd !== cwd || !entry.name?.startsWith("codex(") || !entry.pid || /^\d+$/.test(entry.procStart ?? "")) continue;
      const ticks = procStartTicksOf(entry.pid);
      if (ticks) writeFileSync(file, JSON.stringify({ ...entry, procStart: ticks }));
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

async function peer(useDefaultModel = false) {
  await ok([...cli, "peer", "up"]);
  const state = readPeerState(stateDir);
  assert(state, "Broker did not register a front-door peer");
  let listed = await ok(claude("agents", "--json"));
  let normalizer: ReturnType<typeof setInterval> | undefined;
  try {
    if (!listed.includes(state.name) && process.platform === "linux") {
      console.log("  Applying Linux start-tick compatibility workaround in the fixture registry");
      normalizeFixtureRegistry();
      normalizer = setInterval(normalizeFixtureRegistry, 75);
      listed = await ok(claude("agents", "--json"));
    }
    assert(listed.includes(state.name), "Claude agents did not list the workspace peer");
    assert((await ok(claude("-p", "FIXTURE_LIST"))).includes(state.name), "ListAgents did not return the workspace peer");
    const offset = logs().length;
    const marker = useDefaultModel ? "FIXTURE_PEER_DEFAULT" : "FIXTURE_PEER";
    const output = await ok(claude("--bg", "-n", useDefaultModel ? "fixture-peer-default" : "fixture-peer",
      "--permission-mode", "default", "--settings", '{"worktree":{"bgIsolation":"none"}}', `${marker} ${state.name}`));
    const id = parseBackgroundId(output);
    assert(id, output);
    jobs.add(id);
    const trace = await until(() => {
      const trace = logs().slice(offset);
      if (trace.includes("FIXTURE_CLAUDE_RECEIVED_CODEX_REPLY") && /"returned":.*FIXTURE_CONSULT_ANSWER/.test(trace)) return trace;
    }, "Claude → Codex → collab.consult → Claude", 25_000);
    if (useDefaultModel) {
      const request = trace.trim().split("\n").map(line => JSON.parse(line)).find(event => event.consultRequest);
      assert(request, "Expected a captured default-model consult request");
      const { item, toolSource } = request;
      if (pinned || request.hasAdditionalTools) {
        assert(request.hasAdditionalTools && toolSource === "additional_tools" && item.type === "custom_tool_call"
          && item.namespace === "functions" && item.name === "exec" && item.input.includes("tools.collab__consult("),
        "Default-model consult did not use functions.exec from a Responses Lite additional_tools item");
        console.log("  Default-model consult used Responses Lite functions.exec");
      } else {
        assert(item.type === "function_call" && /(?:^|[_.])consult$/.test(item.name),
          "Default-model consult did not use a direct consult function call");
        console.log("  Default-model consult used a direct function call");
      }
    } else {
      assert.match(trace, /"type":"function_call".*"name":"consult"/);
    }
  } finally {
    clearInterval(normalizer);
  }
}

async function failures() {
  const failed = await command(run("FIXTURE_ERROR"));
  assert.equal(failed.code, EXIT_CODES.failed, failed.output);
  assert.match(failed.output, /FIXTURE_MID_TURN_ERROR/);
  const timeout = await command(run("--timeout", "1", "FIXTURE_TIMEOUT"));
  assert.equal(timeout.code, EXIT_CODES.timeout, timeout.output);
  assert.match(timeout.output, /timed out/i);
}

async function held() {
  const owner = await connectDirect();
  try {
    const { thread: { id } } = await thread(owner);
    const done = waitForTurn(owner, id);
    await turn(owner, id, "FIXTURE_HELD");
    assert.equal((await done.wait()).status, "completed");
    const result = await command(run("--resume", id, "Unexpected resume"));
    assert.equal(result.code, EXIT_CODES.threadHeld, result.output);
    assert.match(result.output, /open for writing in another Codex process/);
  } finally { await owner.close(); }
}

async function cleanup() {
  try {
    if (claudeUsed) {
      for (const job of jobs) await command(claude("stop", job));
      await ok(claude("daemon", "stop", "--any"));
      const reapers = join(stateDir, "reapers");
      await until(() => readHostClaim(stateDir) || (existsSync(reapers) && readdirSync(reapers).some(file => file.endsWith(".log")))
        ? undefined : true, "fixture channel host and Claude reaper shutdown");
    }
  } finally {
    const { endpoint, pid } = loadBrokerState(stateDir) ?? {};
    if (endpoint && await isBrokerAlive(endpoint)) {
      const client = await connectToBroker({ endpoint });
      try { await client.request("broker/shutdown"); }
      finally { await client.close(); }
      const target = parseEndpoint(endpoint);
      if (target.kind === "unix") {
        await until(() => existsSync(target.path) ? undefined : true, "broker shutdown");
      }
    }
    if (process.platform === "win32" && pid) {
      await until(() => isProcessAlive(pid) ? undefined : true, `broker process ${pid} shutdown`);
    }
  }
}

async function contract() {
  const file = join(import.meta.dir, "../../contracts/contracts.test.ts");
  const output = await ok([process.execPath, "test", file, "-t", "item/tool/call delivers plaintext"], { CODEX_COLLAB_CONTRACTS: "1" });
  assert.match(output, /1 pass/);
}

const scenarios: Record<string, () => Promise<void>> = {
  run: runScenario, detach, broker, send, peer, "peer-default": () => peer(true), failures, held, contract, shared,
};
const selected = process.argv[2];
if (selected && !Object.hasOwn(scenarios, selected)) throw new Error(`Unknown scenario "${selected}"; choose ${Object.keys(scenarios).join(", ")}`);
let failed = false;
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { interrupted = true; });
try {
  for (const [name, scenario] of Object.entries(scenarios)) {
    if (interrupted || (selected && selected !== name)) continue;
    try {
      await scenario();
      console.log(`PASS ${name}`);
    } catch (error) {
      failed = true;
      console.error(`FAIL ${name}:`, error);
    }
  }
} finally { await cleanup(); }
process.exitCode = failed || interrupted ? 1 : 0;
