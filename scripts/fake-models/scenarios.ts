import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createConnection, createServer } from "node:net";
import { ensureConnection, isBrokerAlive, loadBrokerState, parseEndpoint } from "../../src/broker";
import { connectToBroker } from "../../src/broker-client";
import { channelSocketPath, openChannel, readHostClaim, startHost, writeMessage } from "../../src/claude-channel";
import { buildEnvelope, parseEnvelope } from "../../src/claude-envelope";
import { procStartTicksOf, sessionsDir } from "../../src/claude-registry";
import { listClaudeSessions, parseBackgroundId, readSpawnedSessions } from "../../src/claude-sessions";
import type { TaskRecord } from "../../src/claude-tasks";
import { claudeTrusts } from "../../src/claude-trust";
import { codexHooksInSync, hookCommand, hookRanIn } from "../../src/codex-hooks";
import { connectDirect, type AppServerClient } from "../../src/client";
import { EXIT_CODES, getWorkspacePaths } from "../../src/commands/shared";
import { readThreadLog } from "../../src/commands/threads";
import { config, resolveStateDir } from "../../src/config";
import { readPeerState } from "../../src/peer";
import { isProcessAlive } from "../../src/process";
import { connectAppServer, connectShared, controlSocketPath } from "../../src/shared-server";
import { codexRulesInSync } from "../../src/skill";
import type { ThreadStartResponse, TurnCompletedParams } from "../../src/types";
import { loadUpdateState, REPO_SLUG } from "../../src/update";
import { fixtureClaudeProjectKey, toolCommand } from "./setup";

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

/** Ends a command that hangs. It says nothing of how fast one should be: on
 *  Windows 10 a `send` that starts a session has taken longer than 40 s. */
const COMMAND_TIMEOUT = process.platform === "win32" ? 120_000 : 40_000;

async function command(argv: string[], env: Record<string, string> = {}, input?: string, timeout = COMMAND_TIMEOUT) {
  const proc = Bun.spawn(argv, {
    cwd, env: { ...process.env, ...env }, stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe", stderr: "pipe", timeout, killSignal: "SIGKILL", windowsHide: true,
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  appendFileSync(commandLog, `$ ${argv.join(" ")}\nexit ${code}\n${stdout}${stderr}\n`);
  return { code, stdout, stderr, output: stdout + stderr };
}

async function ok(argv: string[], env?: Record<string, string>, input?: string) {
  const result = await command(argv, env, input);
  assert.equal(result.code, 0, result.output);
  return result.output;
}

const run = (...args: string[]) => [...cli, "run", "--model", model, "--sandbox", "read-only", "--timeout", "20", ...args];
function claude(...args: string[]) {
  claudeUsed = true;
  return toolCommand("claude", ...args);
}

async function until<T>(look: () => T | undefined | Promise<T | undefined>, label: string, timeout = 8000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await look();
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
const modelEvent = (marker: string, api?: string) => logs().trimEnd().split("\n").filter(Boolean)
  .map(line => JSON.parse(line)).find(event => event.marker === marker && (!api || api === event.api));
const reachesModel = (marker: string) => until(() => modelEvent(marker), `${marker} model request`, 15000);
async function releaseModel(marker: string) {
  const response = await fetch(`${process.env.ANTHROPIC_BASE_URL}/fixture/release/${marker}`, { method: "POST" });
  assert.equal(response.status, 204);
}
const listedThreads = async (...flags: string[]) => {
  const { code, stdout, stderr } = await command([...cli, "threads", "--json", ...flags]);
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout) as Array<{ shortId: string; threadId: string; preview: string; status: string; model: string }>;
};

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

async function lifecycle() {
  const first = "FIXTURE_LIFECYCLE_FIRST";
  const next = "FIXTURE_LIFECYCLE_NEXT";
  assert.match(await ok(run("--reasoning", "low", "--content-only", "-"), {}, first), /FIXTURE_LIFECYCLE_FIRST_OK/);
  const created = (await listedThreads("--session", "--all")).find(entry => entry.preview === first);
  assert(created, "The stdin thread is missing from this session's thread list");
  const { shortId, threadId } = created;
  const initial = await reachesModel(first);
  assert.equal(initial.model, model);
  assert.equal(initial.effort, "low");
  assert.match(await ok(run("--resume", shortId, "--content-only", "--", next)), /FIXTURE_LIFECYCLE_NEXT_OK/);
  assert((await reachesModel(next)).history.includes(first), "The resumed model request did not contain the first prompt");
  const shown = await ok([...cli, "output", shortId, "--content-only"]);
  assert.match(shown, /FIXTURE_LIFECYCLE_FIRST_OK/);
  assert.match(shown, /FIXTURE_LIFECYCLE_NEXT_OK/);
  const last = await ok([...cli, "output", shortId, "--last"]);
  assert.match(last, /FIXTURE_LIFECYCLE_NEXT_OK/);
  assert.doesNotMatch(last, /FIXTURE_LIFECYCLE_FIRST_OK/);
  assert.match(await ok([...cli, "progress", shortId]), /FIXTURE_LIFECYCLE_NEXT_OK/);
  assert.match(await ok([...cli, "peek", shortId, "--full", "--json"]), /FIXTURE_LIFECYCLE_FIRST/);
  assert.doesNotMatch(await ok([...cli, "peek", shortId, "--limit", "1"]), /FIXTURE_LIFECYCLE_FIRST_OK/);
  assert.equal((await listedThreads("--limit", "1")).length, 1);
  assert.match(await ok([...cli, "jobs", "--all"]), /'jobs' is deprecated/);
  const client = await ensureConnection(cwd, true);
  try {
    const external = (await thread(client)).thread.id;
    const complete = waitForTurn(client, external);
    await turn(client, external, "FIXTURE_DISCOVER");
    assert.equal((await complete.wait()).status, "completed");
    assert(!(await listedThreads("--all")).some(entry => entry.threadId === external), "External thread already in local index");
    const discovered = await listedThreads("--discover", "--all");
    assert(discovered.some(entry => entry.threadId === threadId));
    assert(discovered.some(entry => entry.threadId === external), "Server-only thread was not discovered");
  } finally { await client.close(); }
}

async function interrupt() {
  const marker = "FIXTURE_GATE_INTERRUPT";
  const running = command(run("--content-only", marker));
  try {
    await reachesModel(marker);
    const entry = (await listedThreads("--all")).find(item => item.preview === marker);
    assert(entry);
    await ok([...cli, "kill", entry.shortId]);
    const result = await running;
    assert.equal(result.code, EXIT_CODES.interrupted, result.output);
    assert.match(await ok(run("--resume", entry.shortId, "--content-only", "FIXTURE_AFTER_INTERRUPT")), /FIXTURE_AFTER_INTERRUPT_OK/);
  } finally {
    await releaseModel(marker);
    await running;
  }
}

async function review() {
  const git = (...args: string[]) => ok(["git", ...args]);
  await git("checkout", "-b", "fixture-base");
  writeFileSync(join(cwd, "review.txt"), "fixture base\n");
  await git("add", "review.txt");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture base");
  const base = (await git("rev-parse", "HEAD")).trim();
  await git("checkout", "-b", "fixture-review");
  writeFileSync(join(cwd, "review.txt"), "fixture change\n");
  await git("add", "review.txt");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture change");
  const sha = (await git("rev-parse", "HEAD")).trim();
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture head");
  writeFileSync(join(cwd, "review.txt"), "fixture uncommitted change\n");
  const reviewArgs = [...cli, "review", "--model", model, "--timeout", "20", "--content-only"];
  const targets = [
    { args: ["--base", "fixture-base"], prompt: `Review the code changes against the base branch 'fixture-base'. The merge base commit for this comparison is ${base}. Run \`git diff ${base}\`` },
    { args: ["--mode", "uncommitted"], prompt: "Review the current code changes (staged, unstaged, and untracked files)" },
    { args: ["--mode", "commit", "--ref", sha], prompt: `Review the code changes introduced by commit ${sha}.` },
    { args: ["FIXTURE_REVIEW_CUSTOM"], prompt: "FIXTURE_REVIEW_CUSTOM" },
  ];
  for (const { args, prompt } of targets) {
    const offset = logs().length;
    assert.match(await ok([...reviewArgs, ...args]), /FIXTURE_(?:CODEX|REVIEW_CUSTOM)_OK/);
    const request = logs().slice(offset).trim().split("\n").filter(Boolean)
      .map(line => JSON.parse(line)).find(event => event.api === "responses");
    assert(request?.prompt?.startsWith(prompt), `${args.join(" ")} sent ${JSON.stringify(request?.prompt)}; expected ${JSON.stringify(prompt)}`);
  }

  for (const flag of [["--sandbox", "read-only"], ["--approval", "never"], ["--goal", "not a review"]]) {
    const result = await command([...reviewArgs, ...flag]);
    assert.equal(result.code, 1, result.output);
    assert.match(result.stderr, /review always|review cannot/);
  }
}

async function followWatch() {
  const markers = ["FIXTURE_GATE_WATCH_ONE", "FIXTURE_GATE_WATCH_TWO"];
  const watch = Bun.spawn([...cli, "follow", "--watch"], { cwd, stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: 30000, windowsHide: true });
  let output = "";
  const read = (async () => {
    for await (const chunk of watch.stdout.pipeThrough(new TextDecoderStream())) output += chunk;
  })();
  try {
    await until(() => /waiting for the (?:first|next) run/.test(output) ? true : undefined, "watch to finish its initial history scan");
    for (const marker of markers) {
      const running = command(run("--detach", marker));
      try { await reachesModel(marker); }
      finally { await releaseModel(marker); }
      const started = await running;
      assert.equal(started.code, 0, started.output);
      await until(() => output.includes(`${marker}_OK`) ? true : undefined, `watch to show ${marker}`);
    }
    assert.match(await ok([...cli, "follow"]), /FIXTURE_GATE_WATCH_TWO_OK/);
    assert(output.indexOf(markers[0]) < output.indexOf(markers[1]), "Watch replayed the runs out of order");
  } finally {
    watch.kill();
    await Promise.all([watch.exited, read]);
  }
}

async function attention() {
  const question = command([...cli, "ask", "--timeout", "15", "Fixture question text"]);
  try {
    const next = await ok([...cli, "next", "--timeout", "5"]);
    assert.match(next, /Fixture question text/);
    const id = next.match(/\bq[0-9a-f]+\b/)?.[0];
    assert(id, next);
    assert.match(await ok([...cli, "questions"]), /Fixture question text/);
    assert.match(await ok([...cli, "questions", id]), /Fixture question text/);
    await ok([...cli, "answer", id, "-"], {}, "Fixture answer text");
    const resolved = await question;
    assert.equal(resolved.code, 0, resolved.output);
    assert.match(resolved.stdout, /Fixture answer text/);
  } finally { await question; }
  assert.match(await ok([...cli, "ask", "--timeout", "1", "Fixture unanswered question"]), /best judgment/i);
  const marker = "FIXTURE_GATE_ATTENTION";
  const running = command(run("--content-only", marker));
  let idle: ReturnType<typeof command> | undefined;
  try {
    await reachesModel(marker);
    idle = command([...cli, "next", "--timeout", "35"]);
    const waiting = await command([...cli, "next", "--timeout", "1"]);
    assert.equal(waiting.code, 3, waiting.output);
  } finally {
    await releaseModel(marker);
    await running;
  }
  const settled = await idle;
  assert.equal(settled.code, 10, settled.output);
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

async function liveProgress() {
  const marker = "FIXTURE_GATE_LIVE_PROGRESS";
  const running = command(run(marker));
  try {
    await reachesModel(marker);
    const active = (await listedThreads("--all")).find(entry => entry.preview === marker);
    assert(active, "The gated run has no thread entry");
    assert.equal(active.status, "running");
    const { logsDir } = getWorkspacePaths(cwd);
    await until(() => readThreadLog(stateDir, logsDir, active.shortId)?.includes(`${marker}_OK`) || undefined, "live output in the thread log");
    const progress = await ok([...cli, "progress", active.shortId]);
    assert.match(progress, /FIXTURE_GATE_LIVE_PROGRESS_OK/);
    assert.doesNotMatch(progress, /Turn completed/);
    const refused = await command(run("--resume", active.shortId, "FIXTURE_BUSY_RESUME"));
    assert.equal(refused.code, EXIT_CODES.brokerBusy, refused.output);
    assert.match(refused.output, /A turn is already running on this thread/);
    assert.equal(modelEvent("FIXTURE_BUSY_RESUME"), undefined, "A refused run reached the model");
  } finally {
    await releaseModel(marker);
    const finished = await running;
    assert.equal(finished.code, 0, finished.output);
    assert.match(finished.output, /FIXTURE_GATE_LIVE_PROGRESS_OK/);
  }
}

async function steer() {
  await stopBroker(stateDir);
  const socketPath = join(home, "steer-real.sock");
  const proc = Bun.spawn(toolCommand("codex", "app-server", "--listen", `unix://${socketPath}`),
    { cwd, stdout: "ignore", stderr: "pipe", windowsHide: true });
  const stderr = new Response(proc.stderr).text();
  let owner: AppServerClient | undefined;
  const first = "FIXTURE_GATE_REAL_STEER";
  const next = "FIXTURE_REAL_STEER_INPUT";
  try {
    await until(() => existsSync(socketPath) || undefined, "Codex's alternate Unix socket");
    owner = await connectShared({ socketPath });
    const { thread: { id } } = await thread(owner);
    const done = waitForTurn(owner, id);
    const started = await turn(owner, id, first) as { turn: { id: string } };
    await reachesModel(first);
    const env = {
      CODEX_COLLAB_SERVER: "shared", CODEX_COLLAB_SERVER_SOCKET: socketPath,
    };
    const argv = [...cli, "run", "--resume", id, "--timeout", "12"];
    const refused = await command([...argv, "--model", model, "FIXTURE_STEER_OVERRIDE"], env);
    assert.equal(refused.code, EXIT_CODES.failed, refused.output);
    assert.match(refused.output, /override cannot apply/);
    assert.equal(modelEvent("FIXTURE_STEER_OVERRIDE"), undefined);
    const result = await ok([...argv, next], env);
    assert.match(result, /Joined the turn already running/);
    assert.match(result, /FIXTURE_REAL_STEER_INPUT_OK/);
    const completed = await done.wait();
    assert.equal(completed.id, started.turn.id);
    assert.equal(completed.status, "completed");
    const read = await owner.request<{ thread: { turns: Array<{ id: string }> } }>("thread/read", { threadId: id, includeTurns: true });
    assert.deepEqual(read.thread.turns.map(t => t.id), [started.turn.id]);
    const received = await reachesModel(next);
    assert(received.history.includes(first), "The owner turn did not receive the steered input");
    assert(!received.history.includes("FIXTURE_STEER_OVERRIDE"), "The refused override prompt reached the thread");
  } finally {
    await releaseModel(first);
    try { await stopBroker(stateDir); await owner?.close(); }
    finally {
      proc.kill();
      await proc.exited;
      appendFileSync(commandLog, await stderr);
    }
  }
}

async function sender() {
  const result = await ok(toolCommand("codex", "exec", "--json", "FIXTURE_SENDER"));
  const started = result.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line)).find(event => event.type === "thread.started");
  assert(started?.thread_id, "Codex did not start a sender thread");
  return { CODEX_THREAD_ID: started.thread_id as string };
}

async function send() {
  const env = await sender();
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
    const start = await command(toolCommand("codex", "app-server", "daemon", "start"), {}, undefined, 120_000);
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

async function claudeSessions() {
  claudeUsed = true;
  const label = "fixture-restart";
  const first = "FIXTURE_RESTART_FIRST";
  const next = "FIXTURE_RESTART_NEXT";
  const model = "claude-haiku-4-5-20251001";
  const env = await sender();
  const send = (...args: string[]) => ok([...cli, "send", "--timeout", "20", ...args], env);
  const active = () => readSpawnedSessions(stateDir).find(session => session.label === label && !session.stoppedAt);
  const idle = (pid: number) => until(async () => (await listClaudeSessions({ cwd, stateDir }))
    .find(session => session.pid === pid && session.status === "idle"), `Claude pid ${pid} to become idle`, 12000);
  const started = await send("--fresh", "--name", label, "--model", "opus", "--effort", "high", first);
  assert.match(started, /FIXTURE_RESTART_FIRST_REPLY/);
  const initial = active();
  assert(initial?.sessionId);
  jobs.add(initial.id);
  await idle(initial.pid);
  const duplicate = await command([...cli, "send", "--new", "--name", label, first], env);
  assert.equal(duplicate.code, 1, duplicate.output);
  assert.match(duplicate.output, /one session to a name/);
  assert.match(await send("--to", label, "--model", model, "--effort", "low", next), /Restarted .*FIXTURE_RESTART_NEXT_REPLY/s);
  const replacement = active();
  assert(replacement?.sessionId);
  jobs.add(replacement.id);
  assert.notEqual(replacement.pid, initial.pid);
  assert(replacement.sessionId === initial.sessionId || replacement.previous?.includes(initial.sessionId));
  assert.equal(replacement.effort, "low");
  const event = await reachesModel(next);
  assert.equal(event.model, model);
  assert(event.history.includes(first), "Claude resume request lost its first prompt");
  await idle(replacement.pid);
  const peers = await command([...cli, "peers", "--all", "--json"]);
  assert.equal(peers.code, 0, peers.output);
  const listed = JSON.parse(peers.stdout) as Array<{ spawned?: { label?: string }; pid: number }>;
  assert(listed.some(peer => peer.spawned?.label === label && peer.pid === replacement.pid));
  assert.match(await ok([...cli, "peers", "stop", label]), /Stopped.*conversation is kept/s);
  assert.equal(active(), undefined);
  const originalTask = started.match(/\btask: ([0-9a-f]+)\b/)?.[1];
  assert(originalTask, started);
  assert.match(await send(originalTask, "FIXTURE_RESTART_BY_TASK"), /FIXTURE_RESTART_BY_TASK_REPLY/);
  const resumed = active();
  assert(resumed);
  jobs.add(resumed.id);
  assert((await reachesModel("FIXTURE_RESTART_BY_TASK")).history.includes(next));
  await ok([...cli, "peers", "stop", label]);
}

async function delivery() {
  claudeUsed = true;
  const env = await sender();
  const other = await sender();
  const marker = "FIXTURE_GATE_SEND_FILE";
  const label = "fixture-delivery";
  const file = join(cwd, "fixture-delivery.txt");
  const argv = (...args: string[]) => [...cli, ...args];
  const socket = channelSocketPath(cwd, env.CODEX_THREAD_ID);
  writeFileSync(file, marker);
  try {
    const taskId = (output: string) => {
      const id = output.match(/\bas task ([0-9a-f]+)\b/)?.[1];
      assert(id, output);
      return id;
    };
    const taskStatus = async (id: string, targetEnv?: Record<string, string>) =>
      JSON.parse(await ok(argv("task", "status", id, "--json"), targetEnv)) as TaskRecord;
    const setup = taskId(await ok(argv("send", "--no-wait", "--new", "--name", label, "FIXTURE_SEND_DELIVERY_SETUP")));
    const initial = await taskStatus(setup);
    if (initial.target.spawned?.id) jobs.add(initial.target.spawned.id);
    await ok(argv("task", "wait", setup, "--timeout", "15"));

    await openChannel(stateDir, cwd, other.CODEX_THREAD_ID, initial.target, {
      start: (workspace, dir) => startHost(workspace, dir, cli[1]),
    });
    assert(!existsSync(socket), "The file send's thread address already exists");
    const dispatched = await ok(argv("send", "--no-wait", "--to", label, "--file", file), {
      ...env, CODEX_COLLAB_CHANNEL_CHECK_MS: "120000",
    });
    const id = taskId(dispatched);
    const record = await taskStatus(id, env);
    assert.equal(record.status, "running");
    assert.equal(record.threadId, env.CODEX_THREAD_ID);
    assert.equal(record.message, marker);
    const job = record.target.spawned?.id;
    if (job) jobs.add(job);
    await reachesModel(marker);
    for (const args of [["result"], ["wait", "--timeout", "1"]]) {
      const pending = await command(argv("task", args[0], id, ...args.slice(1)), env);
      assert.equal(pending.code, 3, pending.output);
    }
    assert.match(await ok(argv("tasks", "--all", "--json"), env), new RegExp(id));
    assert(existsSync(socket), "Send did not publish a reusable thread address");
    const original = statSync(socket);
    const control = await openChannel(stateDir, cwd, other.CODEX_THREAD_ID, record.target, {
      start: () => assert.fail("Expected the task's channel host to be running"),
    });
    assert(existsSync(control.socketPath), "The idle control address was not published");
    await ok(argv("config", "address-idle", "1"));
    await until(() => !existsSync(control.socketPath) ? true : undefined, "the idle control address to expire during the running task");
    const retained = existsSync(socket) && statSync(socket);
    assert(retained && retained.ino === original.ino && retained.birthtimeMs === original.birthtimeMs,
      "The host did not retain the original address during the expiry sweep");
    await releaseModel(marker);
    assert.match(await ok(argv("task", "wait", id, "--timeout", "15"), env), /FIXTURE_GATE_SEND_FILE_REPLY/);
    assert.match(await ok(argv("task", "result", id, "--json"), env), /FIXTURE_GATE_SEND_FILE_REPLY/);
    const messages = await ok(argv("messages"), env);
    const messageId = messages.match(/\bMESSAGE (\S+)/)?.[1];
    assert(messageId, messages);
    assert.match(await ok(argv("messages", messageId), env), /FIXTURE_GATE_SEND_FILE_REPLY/);
    assert.doesNotMatch(await ok(argv("messages"), other), /FIXTURE_GATE_SEND_FILE_REPLY/);
    await until(() => !existsSync(socket) ? true : undefined, "the idle address to expire");
    await ok(argv("config", "address-idle", "--unset"));
    assert.match(await ok(argv("send", "--to", label, "--timeout", "15", "-"), env, "FIXTURE_SEND via stdin"), /FIXTURE_MAILBOX_REPLY/);
    assert(existsSync(socket), "The next send did not reopen the thread address");
    await ok(argv("peers", "stop", label));
  } finally {
    await releaseModel(marker);
    await ok(argv("config", "address-idle", "--unset"));
  }
}

async function claudeRouting() {
  claudeUsed = true;
  const env = await sender();
  const argv = (...args: string[]) => [...cli, "send", "--timeout", "20", ...args];
  const alpha = "routing-alpha";
  const beta = "routing-alphabet";
  const active = (label: string) => readSpawnedSessions(stateDir).find(s => s.label === label && !s.stoppedAt);
  const start = async (label: string, marker: string) => {
    const output = await ok(argv("--new", "--name", label, marker), env);
    const session = active(label);
    const task = output.match(/\btask: ([0-9a-f]+)\b/)?.[1];
    assert(session && task, output);
    jobs.add(session.id);
    return { session, task };
  };
  const first = await start(alpha, "FIXTURE_RESTART_ROUTING_FIRST");
  try {
    assert.match(await ok(argv("FIXTURE_RESTART_ROUTING_ONLY"), env), /the only Claude Code session/);
    const next = await start(beta, "FIXTURE_RESTART_ROUTING_OTHER");
    const implicit = await command(argv("FIXTURE_ROUTING_AMBIGUOUS_IMPLICIT"), env);
    assert.equal(implicit.code, 1, implicit.output);
    assert.match(implicit.output, /several|more than one/i);
    const sharedPrefix = first.session.name.slice(0, first.session.name.indexOf(alpha) + alpha.length - 1);
    assert(next.session.name.startsWith(sharedPrefix), "Fixture session names must share a prefix");
    const prefix = await command(argv("--to", sharedPrefix, "FIXTURE_ROUTING_AMBIGUOUS_PREFIX"), env);
    assert.equal(prefix.code, 1, prefix.output);
    assert.match(prefix.output, /matches several sessions/);
    assert.match(await ok(argv("--to", next.session.name.slice(0, -1), "FIXTURE_RESTART_ROUTING_PREFIX"), env), /FIXTURE_RESTART_ROUTING_PREFIX_REPLY/);
    assert((await reachesModel("FIXTURE_RESTART_ROUTING_PREFIX")).history.includes("FIXTURE_RESTART_ROUTING_OTHER"));
    const marker = "FIXTURE_GATE_SEND_BUSY";
    await ok(argv("--to", first.session.name, "--no-wait", marker), env);
    try {
      await reachesModel(marker);
      await until(async () => (await listClaudeSessions({ cwd, stateDir })).find(s => s.pid === first.session.pid && s.status === "busy"), "Claude busy status");
      const restart = await command(argv("--to", alpha, "--effort", "low", "FIXTURE_ROUTING_FORBIDDEN_RESTART"), env);
      assert.equal(restart.code, 1, restart.output);
      assert.match(restart.output, /cannot be restarted.*it is in a turn/);
      const joined = await ok(argv("--to", first.task, "--no-wait", "FIXTURE_RESTART_ROUTING_JOIN"), env);
      const id = joined.match(/\bas task ([0-9a-f]+)\b/)?.[1];
      assert(id, joined);
      const status = await command([...cli, "task", "status", id, "--json"], env);
      assert.equal(status.code, 0, status.output);
      const task = JSON.parse(status.stdout) as TaskRecord;
      assert.equal(task.target.pid, first.session.pid);
      assert.equal(task.joinedTurn, true);
      await releaseModel(marker);
      assert.match(await ok([...cli, "task", "wait", id, "--timeout", "15"], env), /FIXTURE_GATE_SEND_BUSY_REPLY/);
      assert.equal(active(alpha)?.pid, first.session.pid);
      assert.equal(active(beta)?.pid, next.session.pid);
    } finally { await releaseModel(marker); }
    const ownName = "fixture-user-owned";
    const launched = await ok(claude("--bg", "-n", ownName, "--permission-mode", "default",
      "--settings", '{"worktree":{"bgIsolation":"none"}}', "FIXTURE_ROUTING_USER_SESSION"));
    const ownJob = parseBackgroundId(launched);
    assert(ownJob, launched);
    jobs.add(ownJob);
    try {
      const user = await until(async () => (await listClaudeSessions({ cwd, stateDir })).find(s => s.name === ownName && s.status === "idle"), "user-owned Claude session");
      assert.equal(user.spawned, null);
      const attempt = await ok(argv("--to", ownName, "--model", "haiku", "FIXTURE_RESTART_ROUTING_USER"), env);
      assert.match(attempt, /user's own session.*did not apply/);
      assert.match(attempt, /FIXTURE_RESTART_ROUTING_USER_REPLY/);
      const stop = await command([...cli, "peers", "stop", ownName]);
      assert.equal(stop.code, 1, stop.output);
      assert.match(stop.output, /not ours to stop/);
      assert((await listClaudeSessions({ cwd, stateDir })).some(s => s.name === ownName && s.pid === user.pid));
    } finally { await ok(claude("stop", ownJob)); }
  } finally {
    for (const label of [alpha, beta]) if (active(label)) await ok([...cli, "peers", "stop", label]);
  }
}

async function hookWake() {
  const first = "FIXTURE_HOOK_WAKE_THREAD";
  await ok(run(first));
  const owned = (await listedThreads("--all")).find(entry => entry.preview === first);
  assert(owned, "The private thread was not recorded");
  await ok([...cli, "config", "codex-hook", "on"]);
  try {
    await stopBroker(stateDir);
    assert.equal(hookRanIn(owned.threadId), false);
    const prompt = "FIXTURE_HOOK_WAKE_EXEC";
    assert.match(await ok(toolCommand("codex", "exec", "resume", "--json", "--dangerously-bypass-hook-trust", owned.threadId, prompt)), /FIXTURE_HOOK_WAKE_EXEC_OK/);
    assert(hookRanIn(owned.threadId), "Real Codex did not record execution of the installed hook");
    await ok([...cli, "config", "codex-wake", "on"]);
    claudeUsed = true;
    const env = { CODEX_THREAD_ID: owned.threadId, CODEX_COLLAB_SERVER: "private" };
    const marker = "FIXTURE_RESTART_WAKE_MAIL";
    const sent = await ok([...cli, "send", "--new", "--name", "hook-wake", "--no-wait", marker], env);
    const id = sent.match(/\bas task ([0-9a-f]+)\b/)?.[1];
    assert(id, sent);
    const status = await command([...cli, "task", "status", id, "--json"], env);
    assert.equal(status.code, 0, status.output);
    const task = JSON.parse(status.stdout) as TaskRecord;
    if (task.target.spawned?.id) jobs.add(task.target.spawned.id);
    const reply = await until(() => modelEvent(marker, "responses"), "private wake model request");
    assert(reply.promptMarkers.includes(`${marker}_REPLY`), "The wake prompt did not contain the actual Claude reply");
    assert(reply.history.includes(first) && reply.history.includes(prompt), "The wake did not resume the private thread");
    assert.match(await ok([...cli, "follow", owned.shortId]), new RegExp(`${marker}_OK`));
  } finally {
    await ok([...cli, "config", "codex-wake", "--unset"]);
    await ok([...cli, "config", "codex-hook", "--unset"]);
  }
}

async function peerTopics() {
  await ok([...cli, "peer", "up"]);
  const state = readPeerState(stateDir);
  assert(state);
  async function message(marker: string, name: string) {
    const started = await ok(claude("--bg", "-n", name, "--permission-mode", "default",
      "--settings", '{"worktree":{"bgIsolation":"none"}}', `${marker} ${state!.name}`));
    const job = parseBackgroundId(started);
    assert(job, started);
    jobs.add(job);
    const reply = `${marker}_OK`;
    await until(() => modelEvent(reply, "messages"), `Claude to receive ${reply}`, 20000);
    const request = modelEvent(marker, "responses");
    assert(request);
    assert.equal(request.model, model);
    assert.equal(request.effort, "low");
    return request;
  }
  const first = "FIXTURE_TOPIC_ALPHA_FIRST";
  await message(first, "fixture-topic-a");
  const beta = await message("FIXTURE_TOPIC_BETA_FIRST", "fixture-topic-b");
  assert(!beta.history.includes(first), "Named topics shared an unrelated history");
  const next = await message("FIXTURE_TOPIC_ALPHA_NEXT", "fixture-topic-c");
  assert(next.history.includes(first), "A repeated topic did not continue its history");
  assert(!next.history.includes("FIXTURE_TOPIC_BETA_FIRST"));
  assert((await listedThreads("--all")).filter(entry => /fixture-(alpha|beta)/.test(entry.preview ?? "")).length >= 2);
}

async function claudeTrust() {
  claudeUsed = true;
  const env = await sender();
  const file = join(home, ".claude.json");
  const saved = readFileSync(file, "utf8");
  const profile = JSON.parse(saved);
  delete profile.projects[fixtureClaudeProjectKey(cwd)];
  writeFileSync(file, JSON.stringify(profile));
  const label = "fixture-trust";
  const args = [...cli, "send", "--new", "--name", label, "--dir", cwd, "--timeout", "15", "FIXTURE_SEND trust"];
  try {
    const noSpawn = await command([...args, "--no-spawn"], env);
    assert.equal(noSpawn.code, 1, noSpawn.output);
    assert.match(noSpawn.stderr, /--no-spawn/);
    const refused = await command(args, env);
    assert.equal(refused.code, 1, refused.output);
    assert.match(refused.stderr, /not trusted|trust prompt/i);
    assert(!claudeTrusts(cwd), "A refused send granted Claude trust");
    const noninteractive = await command([...cli, "config", "spawn-trust", "codex"], env);
    assert.equal(noninteractive.code, 1, noninteractive.output);
    assert.match(noninteractive.stderr, /user's to turn on/);
    await ok([...cli, "config", "spawn-trust", "codex"]);
    assert.match(await ok(args, env), /FIXTURE_MAILBOX_REPLY/);
    assert(claudeTrusts(cwd), "Opted-in send did not carry over Codex trust");
    const session = readSpawnedSessions(stateDir).find(item => item.label === label && !item.stoppedAt);
    assert(session);
    jobs.add(session.id);
    await ok([...cli, "peers", "stop", label]);
  } finally {
    await ok([...cli, "config", "spawn-trust", "--unset"]);
    writeFileSync(file, saved);
  }
}

async function deliverySettings() {
  const configure = (...args: string[]) => ok([...cli, "config", ...args]);
  const expectedHook = hookCommand(process.execPath, cli[1]);
  try {
    await configure("codex-rule", "on");
    assert.equal(codexRulesInSync(), true);
    await configure("codex-hook", "on");
    assert.equal(codexHooksInSync(expectedHook), true);
    await configure("codex-wake", "on");
    assert.match(await configure(), /codex-wake.*on/);
  } finally {
    await configure("codex-wake", "--unset");
    await configure("codex-hook", "--unset");
    await configure("codex-rule", "--unset");
  }
  assert.equal(codexRulesInSync(), null);
  assert.equal(codexHooksInSync(expectedHook), null);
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

async function consultIsolation() {
  const front = join(stateDir, "peer.sock");
  const sender = async (name: string) => {
    const socket = join(home, `${name}.sock`);
    const registry = join(sessionsDir(), `${name}.json`);
    const inbox: NonNullable<ReturnType<typeof parseEnvelope>>[] = [];
    const server = createServer(conn => {
      conn.setEncoding("utf8");
      let buffer = "";
      conn.on("data", data => { buffer += data; });
      conn.on("end", () => {
        for (const line of buffer.trim().split("\n")) {
          const message = parseEnvelope(line);
          if (message) inbox.push(message);
        }
      });
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
    mkdirSync(sessionsDir(), { recursive: true });
    writeFileSync(registry, JSON.stringify({ pid: process.pid, messagingSocketPath: socket }));
    const say = (text: string, to = front) => new Promise<void>((resolve, reject) => {
      const conn = createConnection(to, () => conn.end(buildEnvelope({ text, ourSocketPath: socket, ourName: name }), resolve));
      conn.once("error", reject);
    });
    const wait = (text: RegExp, after = 0) => until(() => inbox.slice(after).find(msg => text.test(msg.text)), `${name} to receive ${text}`);
    return { inbox, say, wait, close: () => { server.close(); rmSync(registry, { force: true }); } };
  };
  await ok([...cli, "peer", "up"]);
  const origin = await sender("consult-origin");
  const unrelated = await sender("consult-unrelated");
  try {
    const start = (topic: string, timeout: number) => origin.say(`topic: ${topic}\nmodel: ${model}\ntimeout: ${timeout}\n\nFIXTURE_CONSULT_TASK`);
    await start("isolation-answered", 20);
    const question = await origin.wait(/^\[consult\] FIXTURE_CONSULT_QUESTION/);
    await unrelated.say("FIXTURE_UNRELATED_CONSULT_MESSAGE", question.replyPath);
    await origin.say("FIXTURE_EXPECTED_CONSULT_ANSWER", question.replyPath);
    await until(() => logs().split("\n").filter(Boolean).map(line => JSON.parse(line)).find(event =>
      JSON.stringify(event.returned ?? "").includes("FIXTURE_EXPECTED_CONSULT_ANSWER")), "the expected sender's answer to reach Codex");
    await unrelated.wait(/FIXTURE_EXPECTED_CONSULT_ANSWER|FIXTURE_UNRELATED_CONSULT_MESSAGE_OK/);
    assert(!logs().split("\n").filter(line => line.includes('"returned"')).some(line => {
      const event = JSON.parse(line);
      return JSON.stringify(event.returned ?? "").includes("FIXTURE_UNRELATED_CONSULT_MESSAGE");
    }), "The other sender's message resolved the consult");

    const after = origin.inbox.length;
    await start("isolation-unanswered", 3);
    const waiting = await origin.wait(/^\[consult\] FIXTURE_CONSULT_QUESTION/, after);
    await origin.wait(/3-second limit/, after);
    await origin.say("FIXTURE_LATE_CONSULT_MESSAGE", waiting.replyPath);
    const late = await reachesModel("FIXTURE_LATE_CONSULT_MESSAGE");
    assert.equal(late.returned, undefined, "The late message appeared in a consult tool result");
    assert(late.history.includes("FIXTURE_CONSULT_TASK"), "The late message did not continue the original thread");
    await origin.wait(/FIXTURE_LATE_CONSULT_MESSAGE_OK/, after);
  } finally {
    unrelated.close();
    origin.close();
  }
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

/** Add to a thread's stored history, in its last turn, what Codex records
 *  for generated images: each with the image itself, 4 MB of base64. Codex
 *  must not be running. Its databases go too: they index each thread's items,
 *  and are built again from the history. */
function storeImages(threadId: string, count: number) {
  const codexHome = join(home, ".codex");
  for (const file of readdirSync(codexHome)) {
    if (/\.sqlite(-\w+)?$/.test(file)) rmSync(join(codexHome, file), { force: true, maxRetries: 10, retryDelay: 200 });
  }
  const sessions = join(codexHome, "sessions");
  const name = (readdirSync(sessions, { recursive: true }) as string[]).find(file => file.includes(threadId));
  assert(name, `No stored history for ${threadId}`);
  const file = join(sessions, name);
  const entries = readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  const end = entries.findLastIndex(entry => entry.payload?.type === "task_complete");
  const { timestamp, payload } = entries[end];
  entries.splice(end, 0, ...Array.from({ length: count }, (_, i) => ({ timestamp, type: "event_msg", payload: {
    type: "item_completed", thread_id: threadId, turn_id: payload.turn_id, started_at_ms: 1, completed_at_ms: 2,
    item: { type: "Extension", kind: "image_gen.generation", id: `ig_fixture_${i}`, status: "completed", revisedPrompt: "fixture", result: "A".repeat(4_000_000), savedPath: join(home, `fixture-${i}.png`), transparentBackground: false, failure: null },
  } })));
  const numbered = entries[0].ordinal !== undefined;
  writeFileSync(file, entries.map((entry, i) => JSON.stringify(numbered ? { ...entry, ordinal: i } : entry) + "\n").join(""));
}

async function largeHistory() {
  const marker = "FIXTURE_HISTORY";
  await ok(run("--content-only", marker));
  const entry = (await listedThreads("--all")).find(item => item.preview === marker);
  assert(entry);
  await stopBroker(stateDir);
  storeImages(entry.threadId, 5);

  const gate = "FIXTURE_GATE_HISTORY";
  const client = await ensureConnection(cwd, true);
  try {
    const broker = loadBrokerState(stateDir)?.pid;
    assert(broker);
    // No client resumed the thread, so the broker does, before the turn.
    const done = waitForTurn(client, entry.threadId);
    await turn(client, entry.threadId, "FIXTURE_HISTORY_NEXT");
    assert.equal((await done.wait()).status, "completed");
    const running = command(run("--resume", entry.shortId, "--content-only", gate));
    try {
      await reachesModel(gate);
      assert.doesNotMatch(await ok([...cli, "kill", entry.shortId]), /could not read\/interrupt/);
      assert.equal((await running).code, EXIT_CODES.interrupted);
    } finally {
      await releaseModel(gate);
      await running;
    }
    // The whole thread, images included, is more than a reply may be; peek
    // shows it all the same, each image as the file it was saved to.
    const whole = await client.request("thread/read", { threadId: entry.threadId, includeTurns: true }).catch((e: unknown) => e);
    assert.match(String(whole), /The reply to thread\/read is larger than 10 MiB/);
    const resumed = await ok(run("--resume", entry.shortId, "--content-only", "FIXTURE_HISTORY_PEEKED"));
    assert.match(resumed, /FIXTURE_HISTORY_PEEKED_OK/);
    assert.match(await ok([...cli, "peek", entry.shortId]), /User: FIXTURE_HISTORY_PEEKED\nCodex: FIXTURE_HISTORY_PEEKED_OK/);
    const peeked = await ok([...cli, "peek", entry.shortId, "--full", "--limit", "50"]);
    assert.equal(peeked.match(/^\[image\]: .*fixture-\d\.png$/gm)?.length, 5, peeked);
    assert(!(await ok([...cli, "peek", entry.shortId, "--full", "--limit", "50", "--json"])).includes("AAAAAAAAAA"));
    assert.match(await ok(run("--resume", entry.shortId, "--content-only", "FIXTURE_HISTORY_RESUMED")), /FIXTURE_HISTORY_RESUMED_OK/);
    assert.equal(loadBrokerState(stateDir)?.pid, broker, "The broker was replaced");
    assert(isProcessAlive(broker));
  } finally { await client.close(); }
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
    await stopBroker(stateDir);
  }
}

async function stopBroker(dir: string) {
  const { endpoint, pid } = loadBrokerState(dir) ?? {};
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
    // Its own steps may take 10 s there: 5 to stop the app-server, 3 for that
    // to exit and 2 for its connections to close.
    await until(() => isProcessAlive(pid) ? undefined : true, `broker process ${pid} shutdown`, 20_000);
  }
}

async function contract() {
  const file = join(import.meta.dir, "../../contracts/contracts.test.ts");
  const output = await ok([process.execPath, "test", file, "-t", "item/tool/call delivers plaintext"], { CODEX_COLLAB_CONTRACTS: "1" });
  assert.match(output, /1 pass/);
}

async function admin() {
  const configure = (...args: string[]) => ok([...cli, "config", ...args]);
  try {
    assert.match(await configure("mode", "cli"), /Set mode: cli/);
    assert.match(await configure("server", "private"), /Set server: private/);
    assert.match(await configure(), /mode: cli[\s\S]*server: private/);
    const invalid = await command([...cli, "config", "mode", "fixture-invalid"]);
    assert.equal(invalid.code, 1, invalid.output);
    assert.match(invalid.stderr, /invalid/i);
    assert.match(await configure("mode"), /mode: cli/);
    const health = await ok([...cli, "health"]);
    assert.match(health, /app-server: OK/);
    assert.match(health, /server: .*private/i);
    assert.match(health, /account: .+/);
    assert.match(health, /Health check passed/);
    assert.match(await ok([...cli, "models"]), /gpt-5/);
    assert.match(await ok([...cli, "models", "--claude"]), /fable[\s\S]*opus[\s\S]*sonnet[\s\S]*Effort/);
    assert.match(await ok([...cli, "templates"]), /Available templates:/);
    assert.match(await ok([...cli, "version"]), /\d+\.\d+\.\d+/);
    assert.match(await ok([...cli, "--help"]), /Usage:[\s\S]*send[\s\S]*uninstall/i);
    const noDaemon = join(home, "no-daemon");
    mkdirSync(noDaemon);
    await ok(["git", "init", "--quiet", noDaemon]);
    const shared = await command([...cli, "health", "--dir", noDaemon], {
      CODEX_COLLAB_SERVER: "shared", CODEX_COLLAB_SERVER_SOCKET: join(home, "no-fixture-daemon.sock"),
    });
    assert.equal(shared.code, 1, shared.output);
    assert.match(shared.output, /No Codex app-server is listening|shared app-server.*cannot be reached on Windows/i);
  } finally {
    await configure("mode", "--unset");
    await configure("server", "--unset");
  }
  assert.match(await configure("mode"), /not set/i);
}

async function pruning() {
  const create = async (marker: string) => {
    await ok(run("--content-only", marker));
    const entry = (await listedThreads("--all")).find(item => item.preview === marker);
    assert(entry);
    return entry;
  };
  const archived = await create("FIXTURE_ARCHIVE");
  assert.match(await ok([...cli, "delete", archived.shortId]), /archived server-side/);
  const entry = await create("FIXTURE_PRUNING");
  const purge = await command([...cli, "delete", entry.shortId, "--purge"]);
  if (purge.code !== 0) {
    assert.equal(purge.code, 1, purge.output);
    assert.match(purge.stderr, /does not support thread\/delete[\s\S]*local state kept/);
    assert.match(await ok([...cli, "output", entry.shortId]), /FIXTURE_PRUNING_OK/);
    assert.match(await ok([...cli, "delete", entry.shortId]), /archived server-side/);
  } else {
    assert.match(purge.output, /Permanently deleted/);
  }
  assert(!(await listedThreads("--all")).some(item => [entry.threadId, archived.threadId].includes(item.threadId)));
  const { killSignalsDir } = getWorkspacePaths(cwd);
  const stale = join(killSignalsDir, "fixture-stale");
  const current = join(killSignalsDir, "fixture-current");
  writeFileSync(stale, "");
  writeFileSync(current, "");
  const past = new Date(Date.now() - 48 * 60 * 60 * 1000);
  utimesSync(stale, past, past);
  assert.match(await ok([...cli, "clean"]), /1 kill signal files deleted/);
  assert(!existsSync(stale));
  assert(existsSync(current));
}

async function updateRelease() {
  const tag = "v999.0.0";
  const work = join(home, "fixture-release");
  const archive = join(home, "fixture-release.tar.gz");
  const applied = join(home, "fixture-installer-ran");
  let downloaded = 0;
  let serveArchive = false;
  if (process.platform !== "win32") {
    mkdirSync(work);
    writeFileSync(join(work, "install.sh"), 'printf "fixture release\\n" > "$HOME/fixture-installer-ran"\n');
    await ok(["tar", "-czf", archive, "-C", home, "fixture-release"]);
  }
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === `/repos/${REPO_SLUG}/releases/latest`) {
        return Response.json({ tag_name: tag, body: "Fixture release", html_url: "https://example.invalid/fixture-release" });
      }
      if (path === `/${REPO_SLUG}/archive/refs/tags/${tag}.tar.gz`) {
        downloaded++;
        return serveArchive ? new Response(Bun.file(archive)) : new Response(null, { status: 503 });
      }
      return new Response(null, { status: 404 });
    },
  });
  const env = { CODEX_COLLAB_RELEASE_API_BASE: server.url.origin, CODEX_COLLAB_RELEASE_DL_BASE: server.url.origin };
  const update = (...args: string[]) => [...cli, "update", ...args];
  try {
    assert.match(await ok(update("--check"), env), /Update available: .*999\.0\.0[\s\S]*Fixture release/);
    assert.match(await ok(update("--skip"), env), /Muted update notices up to 999\.0\.0/);
    assert.equal(loadUpdateState().mutedVersion, "999.0.0");
    assert.equal(downloaded, 0);
    const failed = await command(update("--yes"), env);
    assert.equal(failed.code, 1, failed.output);
    assert.match(failed.output, /Download failed: HTTP 503/);
    assert.equal(downloaded, 1);
    assert(!existsSync(applied));
    if (process.platform !== "win32") {
      serveArchive = true;
      assert.match(await ok(update("--yes"), env), /Updated to 999\.0\.0/);
      assert.equal(downloaded, 2);
      assert.equal(readFileSync(applied, "utf8"), "fixture release\n");
    }
  } finally { server.stop(true); }
}

async function installState() {
  const installHome = join(home, "install-home");
  const codexHome = join(installHome, ".codex");
  const dataDir = join(installHome, ".codex-collab");
  const skillDir = join(installHome, ".claude", "skills", "codex-collab");
  const env = {
    HOME: installHome, USERPROFILE: installHome, APPDATA: installHome, LOCALAPPDATA: installHome,
    XDG_CONFIG_HOME: installHome, XDG_DATA_HOME: installHome, XDG_CACHE_HOME: installHome,
    CODEX_HOME: codexHome,
  };
  const runInstall = (...args: string[]) => command([...cli, ...args], env);
  const install = (...args: string[]) => ok([...cli, ...args], env);
  const installed = join(skillDir, "SKILL.md");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(installed, "fixture stale skill\n");
  const render = await install("skill", "render", "--host", "claude");
  const codex = await install("skill", "render", "--host", "codex");
  assert.notEqual(render, codex);
  assert.match(await install("config", "codex-rule", "--print"), /prefix_rule/);
  const preview = await runInstall("skill", "sync");
  assert.equal(preview.code, 1, preview.output);
  assert.match(preview.output, /-fixture stale skill/);
  assert.equal(readFileSync(installed, "utf8"), "fixture stale skill\n");
  await install("skill", "sync", "--yes");
  assert.equal(readFileSync(installed, "utf8"), render);
  if (process.platform !== "win32") assert.equal(readFileSync(join(codexHome, "skills", "claude-collab", "SKILL.md"), "utf8"), codex);
  assert.match(await install("skill", "sync"), /already up to date/);
  await install("config", "reasoning", "low");
  const uninstall = await runInstall("uninstall");
  assert.equal(uninstall.code, 1, uninstall.output);
  assert.match(uninstall.stdout, /It removes:[\s\S]*Claude Code skill[\s\S]*These stay:/);
  assert(existsSync(installed));
  assert.match(await install("uninstall", "--yes"), /records stay/);
  assert(!existsSync(installed));
  assert(existsSync(join(dataDir, "config.json")));
  assert.match(await install("uninstall", "--yes", "--purge"), /is uninstalled/);
  assert(!existsSync(dataDir));
}

function writeCodexShim(bin: string, script: string) {
  mkdirSync(bin);
  const fixture = join(import.meta.dir, script);
  if (process.platform === "win32") {
    writeFileSync(join(bin, "codex.cmd"), `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`);
  } else {
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`, { mode: 0o755 });
  }
}

async function appServerProtocol() {
  const workspace = join(home, "rpc");
  const bin = join(home, "rpc-bin");
  mkdirSync(workspace);
  await ok(["git", "init", "--quiet", workspace]);
  writeCodexShim(bin, "app-server.ts");
  const env = { PATH: `${bin}${delimiter}${process.env.PATH}`, CODEX_COLLAB_SERVER: "private" };
  const path = (action: string, ...args: string[]) => [...cli, action, "--dir", workspace, ...args];
  const rpcRun = (...args: string[]) => path("run", "--model", model, "--reasoning", "low", ...args);
  const { approvalsDir, stateDir: rpcState } = getWorkspacePaths(workspace);
  try {
    const rejected = await command(rpcRun("FIXTURE_RPC_ERROR"), env);
    assert.equal(rejected.code, EXIT_CODES.failed, rejected.output);
    assert.match(rejected.output, /Fixture turn\/start rejected/);

    const goal = await command(rpcRun("--goal", "Fixture budget", "--budget", "1000", "--timeout", "10", "FIXTURE_RPC_GOAL"), env);
    assert.equal(goal.code, EXIT_CODES.goalBlocked, goal.output);
    assert.match(goal.output, /Goal continuation turn 1 started[\s\S]*Fixture goal continuation[\s\S]*Goal needs attention \(budgetLimited\)/);
    const goalId = goal.output.match(/Thread ([0-9a-f]+) started/)?.[1];
    assert(goalId, goal.output);
    assert.match(await ok(path("kill", goalId, "--clear"), env), /Cleared goal \(was budgetLimited\)/);

    for (const [verb, decision] of [["approve", "accept"], ["decline", "decline"]]) {
      const pending = command(rpcRun("--approval", "on-request", "--timeout", "12", "FIXTURE_RPC_APPROVAL"), env);
      try {
        const id = await until(() => readdirSync(approvalsDir).find(file => file.endsWith(".json"))?.slice(0, -5),
          `the ${verb} prompt`);
        await ok(path(verb, id), env);
        const result = await pending;
        assert.equal(result.code, 0, result.output);
        assert.match(result.output, new RegExp(`Fixture decision: ${decision}`));
        assert.deepEqual(readdirSync(approvalsDir), []);
      } finally { await pending; }
    }
    const timeout = await command(rpcRun("--approval", "on-request", "--timeout", "2", "FIXTURE_RPC_APPROVAL_TIMEOUT"), env);
    assert.match(timeout.output, /APPROVAL NEEDED/);
    assert.match(timeout.output, /Turn timed out after 2s/);
    assert.equal(timeout.code, EXIT_CODES.approvalPending, timeout.output);
    assert.deepEqual(readdirSync(approvalsDir), []);

    assert.match(await ok(rpcRun("--approval", "auto", "--timeout", "10", "FIXTURE_RPC_GUARDIAN"), env), /Guardian denied/);
    assert.match(await ok(path("approve", "--guardian"), env), /fixture-review/);
    assert.match(await ok(path("approve", "--guardian", "fixture-review"), env), /Guardian denial overridden/);
    assert.match(await ok(path("approve", "--guardian"), env), /No pending Guardian denials/);
  } finally { await stopBroker(rpcState); }
}

async function realApproval() {
  const { approvalsDir } = getWorkspacePaths(cwd);
  const pending = await command(run("--approval", "on-request", "--timeout", "2", "FIXTURE_REAL_APPROVAL"));
  assert.equal(pending.code, EXIT_CODES.approvalPending, pending.output);
  assert.match(pending.output, /APPROVAL NEEDED/);
  assert.match(pending.output, /Turn timed out after 2s/);
  assert.deepEqual(readdirSync(approvalsDir), []);
}

const scenarios: Record<string, () => Promise<void>> = {
  run: runScenario, detach, lifecycle, interrupt, review, "follow-watch": followWatch, attention, broker, "claude-routing": claudeRouting, send, "claude-sessions": claudeSessions, delivery, "claude-trust": claudeTrust, "delivery-settings": deliverySettings, peer, "peer-default": () => peer(true), "peer-topics": peerTopics, failures, held, "large-history": largeHistory, contract,
  "live-progress": liveProgress, steer, "hook-wake": hookWake, "consult-isolation": consultIsolation, admin, pruning, "update-release": updateRelease, "app-server-protocol": appServerProtocol, "real-approval": realApproval, "install-state": installState, shared,
};
const selected = process.argv[2];
if (selected && !Object.hasOwn(scenarios, selected)) throw new Error(`Unknown scenario "${selected}"; choose ${Object.keys(scenarios).join(", ")}`);
let failed = false;
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { interrupted = true; });
try {
  for (const [name, scenario] of Object.entries(scenarios)) {
    if (interrupted || (selected && selected !== name)) continue;
    if (process.platform === "win32" && name === "steer") {
      console.log(`SKIP ${name} (alternate shared socket fixture is not ported to Windows)`);
      continue;
    }
    if (process.platform === "win32" && ["claude-sessions", "claude-routing", "hook-wake", "delivery", "peer-topics", "consult-isolation"].includes(name)) {
      console.log(`SKIP ${name} (scenario fixture is not ported to Windows)`);
      continue;
    }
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
