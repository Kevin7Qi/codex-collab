import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { ensureConnection, isBrokerAlive, loadBrokerState, parseEndpoint } from "../../src/broker";
import { connectToBroker } from "../../src/broker-client";
import { channelSocketPath, readHostClaim } from "../../src/claude-channel";
import { procStartTicksOf, sessionsDir } from "../../src/claude-registry";
import { listClaudeSessions, parseBackgroundId, readSpawnedSessions } from "../../src/claude-sessions";
import type { TaskRecord } from "../../src/claude-tasks";
import { claudeTrusts } from "../../src/claude-trust";
import { codexHooksInSync, hookCommand } from "../../src/codex-hooks";
import { connectDirect, type AppServerClient } from "../../src/client";
import { EXIT_CODES, getWorkspacePaths } from "../../src/commands/shared";
import { config, resolveStateDir } from "../../src/config";
import { readPeerState } from "../../src/peer";
import { isProcessAlive } from "../../src/process";
import { codexRulesInSync, codexSkillInstallDir, skillInstallDir } from "../../src/skill";
import type { ThreadStartResponse, TurnCompletedParams } from "../../src/types";
import { loadUpdateState, REPO_SLUG } from "../../src/update";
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

async function command(argv: string[], env: Record<string, string> = {}, input?: string) {
  const proc = Bun.spawn(argv, {
    cwd, env: { ...process.env, ...env }, stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe", stderr: "pipe", timeout: 40_000, killSignal: "SIGKILL",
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

async function until<T>(look: () => T | undefined, label: string, timeout = 8000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = look();
    if (value !== undefined) return value;
    await Bun.sleep(75);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function waitForTurn(client: AppServerClient, threadId: string) {
  const { promise, resolve } = Promise.withResolvers<TurnCompletedParams["turn"]>();
  const off = client.on("turn/completed", params => {
    const event = params as TurnCompletedParams;
    if (event.threadId === threadId) resolve(event.turn);
  });
  return {
    async wait() {
      const { promise: timeout, reject } = Promise.withResolvers<never>();
      const timer = setTimeout(() => reject(new Error(`No turn completion for ${threadId}`)), 10_000);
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
  await git("checkout", "-b", "fixture-review");
  writeFileSync(join(cwd, "review.txt"), "fixture change\n");
  await git("add", "review.txt");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture change");
  const sha = (await git("rev-parse", "HEAD")).trim();
  writeFileSync(join(cwd, "review.txt"), "fixture uncommitted change\n");
  const reviewArgs = [...cli, "review", "--model", model, "--timeout", "20", "--content-only"];
  for (const target of [["--base", "fixture-base"], ["--mode", "uncommitted"], ["--mode", "commit", "--ref", sha], ["FIXTURE_REVIEW_CUSTOM"]]) {
    assert.match(await ok([...reviewArgs, ...target]), /FIXTURE_(?:CODEX|REVIEW_CUSTOM)_OK/);
  }
  for (const flag of [["--sandbox", "read-only"], ["--approval", "never"], ["--goal", "not a review"]]) {
    const result = await command([...reviewArgs, ...flag]);
    assert.equal(result.code, 1, result.output);
    assert.match(result.stderr, /review always|review cannot/);
  }
}

async function followWatch() {
  const markers = ["FIXTURE_GATE_WATCH_ONE", "FIXTURE_GATE_WATCH_TWO"];
  const watch = Bun.spawn([...cli, "follow", "--watch"], { cwd, stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: 30000 });
  let output = "";
  const read = (async () => {
    for await (const chunk of watch.stdout.pipeThrough(new TextDecoderStream())) output += chunk;
  })();
  try {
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

async function claudeSessions() {
  claudeUsed = true;
  const label = "fixture-restart";
  const first = "FIXTURE_RESTART_FIRST";
  const next = "FIXTURE_RESTART_NEXT";
  const model = "claude-haiku-4-5-20251001";
  const env = await sender();
  const send = (...args: string[]) => ok([...cli, "send", "--timeout", "20", ...args], env);
  const active = () => readSpawnedSessions(stateDir).find(session => session.label === label && !session.stoppedAt);
  const idle = (pid: number) => until(() => listClaudeSessions({ cwd, stateDir })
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
    const dispatched = await ok(argv("send", "--no-wait", "--new", "--name", label, "--file", file), {
      ...env, CODEX_COLLAB_CHANNEL_CHECK_MS: "5000",
    });
    const id = dispatched.match(/\bas task ([0-9a-f]+)\b/)?.[1];
    assert(id, dispatched);
    const status = await command(argv("task", "status", id, "--json"), env);
    assert.equal(status.code, 0, status.output);
    const record = JSON.parse(status.stdout) as TaskRecord;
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
    await ok(argv("config", "address-idle", "1"));
    await Bun.sleep(2200);
    assert(existsSync(socket), "The address expired despite a running task");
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
  delete profile.projects[realpathSync(cwd)];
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
    await until(() => isProcessAlive(pid) ? undefined : true, `broker process ${pid} shutdown`);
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
  const installed = join(skillInstallDir(), "SKILL.md");
  mkdirSync(skillInstallDir(), { recursive: true });
  writeFileSync(installed, "fixture stale skill\n");
  const render = await ok([...cli, "skill", "render"]);
  const codex = await ok([...cli, "skill", "render", "--codex"]);
  assert.notEqual(render, codex);
  assert.match(await ok([...cli, "skill", "render", "--rules"]), /prefix_rule/);
  const preview = await command([...cli, "skill", "sync"]);
  assert.equal(preview.code, 1, preview.output);
  assert.match(preview.output, /-fixture stale skill/);
  assert.equal(readFileSync(installed, "utf8"), "fixture stale skill\n");
  await ok([...cli, "skill", "sync", "--yes"]);
  assert.equal(readFileSync(installed, "utf8"), render);
  if (process.platform !== "win32") assert.equal(readFileSync(join(codexSkillInstallDir(), "SKILL.md"), "utf8"), codex);
  assert.match(await ok([...cli, "skill", "sync"]), /already up to date/);
  await ok([...cli, "config", "reasoning", "low"]);
  const uninstall = await command([...cli, "uninstall"]);
  assert.equal(uninstall.code, 1, uninstall.output);
  assert.match(uninstall.stdout, /It removes:[\s\S]*Claude Code skill[\s\S]*These stay:/);
  assert(existsSync(installed));
  assert.match(await ok([...cli, "uninstall", "--yes"]), /records stay/);
  assert(!existsSync(installed));
  assert(existsSync(config.configFile));
  assert.match(await ok([...cli, "uninstall", "--yes", "--purge"]), /is uninstalled/);
  assert(!existsSync(config.dataDir));
}

async function appServerProtocol() {
  const workspace = join(home, "rpc");
  const bin = join(home, "rpc-bin");
  mkdirSync(workspace);
  mkdirSync(bin);
  await ok(["git", "init", "--quiet", workspace]);
  const fixture = join(import.meta.dir, "app-server.ts");
  if (process.platform === "win32") {
    writeFileSync(join(bin, "codex.cmd"), `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`);
  } else {
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`, { mode: 0o755 });
  }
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
    assert.equal(timeout.code, EXIT_CODES.approvalPending, timeout.output);
    assert.match(timeout.output, /APPROVAL NEEDED/);
    if (readdirSync(approvalsDir).length > 0) {
      console.log("  Timed-out approval left a stale request file (exit 5 still returned)");
    }

    assert.match(await ok(rpcRun("--approval", "auto", "--timeout", "10", "FIXTURE_RPC_GUARDIAN"), env), /Guardian denied/);
    assert.match(await ok(path("approve", "--guardian"), env), /fixture-review/);
    assert.match(await ok(path("approve", "--guardian", "fixture-review"), env), /Guardian denial overridden/);
    assert.match(await ok(path("approve", "--guardian"), env), /No pending Guardian denials/);
  } finally { await stopBroker(rpcState); }
}

const scenarios: Record<string, () => Promise<void>> = {
  run: runScenario, detach, lifecycle, interrupt, review, "follow-watch": followWatch, attention, broker, send, "claude-sessions": claudeSessions, delivery, "claude-trust": claudeTrust, "delivery-settings": deliverySettings, peer, "peer-default": () => peer(true), "peer-topics": peerTopics, failures, held, contract,
  admin, pruning, "update-release": updateRelease, "app-server-protocol": appServerProtocol, "install-state": installState,
};
const selected = process.argv[2];
if (selected && !Object.hasOwn(scenarios, selected)) throw new Error(`Unknown scenario "${selected}"; choose ${Object.keys(scenarios).join(", ")}`);
let failed = false;
let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { interrupted = true; });
try {
  for (const [name, scenario] of Object.entries(scenarios)) {
    if (interrupted || (selected && selected !== name)) continue;
    if (process.platform === "win32" && ["send", "claude-sessions", "delivery", "claude-trust", "delivery-settings", "peer", "peer-default", "peer-topics"].includes(name)) {
      console.log(`SKIP ${name} (Claude cross-session messaging unavailable on Windows)`);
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
