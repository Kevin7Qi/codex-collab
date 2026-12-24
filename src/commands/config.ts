// src/commands/config.ts — config, models, health command handlers

import { config, listTemplates, resolveStateDir, resolveWorkspaceDir } from "../config";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { peerCapability, COLLAB_MODES, readConfiguredMode, resolveCollabMode, readPeerState, type PeerState } from "../peer";
import { SERVER_PREFERENCES, controlSocketPath, serverPreference } from "../shared-server";
import { CLAUDE_EFFORTS, CLAUDE_MODEL_TIERS, DEFAULT_SPAWN_AUTOCOMPACT, DEFAULT_SPAWN_EFFORT, DEFAULT_SPAWN_LINGER_SEC, DEFAULT_SPAWN_RESUME_SEC, describeModelChoice, isAutocompactWindow, isModelName, isSpawnEffortSetting, spawnEffortFor } from "../claude-sessions";
import { codexRuleEnabled, codexRulesInSync, codexRulesInstallPath, codexSkillInSync, codexSkillInstallDir, expectedCodexRules, installCodexRules, removeCodexRules } from "../skill";
import { claudeConfigFile, claudeTrusts, codexConfigFile, codexTrust, isSpawnTrustSetting, trustReachesHome } from "../claude-trust";
import { codexHookEnabled, codexHooksInSync, codexHooksPath, forgetHookRuns, hooksAfterOurs, installCodexHooks, lastHookRun, ourHooksPrint, removeCodexHooks, restoreCodexHooks, snapshotCodexHooks } from "../codex-hooks";
import { DEFAULT_ADDRESS_IDLE_SEC, claimEveryMessage } from "../claude-channel";

/** `config codex-rule on|off` is applied as it is set: the setting IS the
 *  consent to write (or remove) the Codex exec-policy rule. */
function applyCodexRule(on: boolean): void {
  if (on) {
    const path = installCodexRules();
    console.log(`Wrote ${path} — Codex runs \`codex-collab send\` and \`codex-collab peers stop\` without asking, outside its sandbox (new Codex sessions pick it up).`);
  } else if (removeCodexRules()) {
    console.log(`Removed ${codexRulesInstallPath()} — Codex asks again before running \`codex-collab send\` or \`codex-collab peers stop\` outside its sandbox.`);
  }
}

function applyCodexRuleOrDie(on: boolean): void {
  try {
    applyCodexRule(on);
  } catch (e) {
    die(`Could not ${on ? "write" : "remove"} ${codexRulesInstallPath()}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Apply the rule change and record the setting as one step. The setting
 *  is what `health` and `skill sync` go by, so a rule the config does not
 *  claim — or the absence of one it does — must not outlive a failed save:
 *  the change is undone before the failure is reported. */
function setCodexRuleAndSave(cfg: UserConfig, on: boolean): void {
  const hadRule = existsSync(codexRulesInstallPath());
  applyCodexRuleOrDie(on);
  try {
    saveUserConfigOrThrow(cfg);
  } catch (e) {
    let undone: string;
    try {
      if (on) {
        removeCodexRules();
        undone = "the rule was removed again";
      } else if (hadRule) {
        installCodexRules();
        undone = "the rule was put back";
      } else {
        undone = "no rule was in place";
      }
    } catch (u) {
      undone = `and the rule could not be ${on ? "removed again" : "put back"}: ${u instanceof Error ? u.message : String(u)}`;
    }
    die(`Could not save config to ${config.configFile}: ${e instanceof Error ? e.message : String(e)} — ${undone}.`);
  }
}

/** `config codex-hook on|off` is applied as it is set, as `codex-rule` is:
 *  the setting IS the consent to add (or take out) the hooks. */
function applyCodexHook(on: boolean): void {
  if (on) {
    const path = installCodexHooks();
    console.log(`Added codex-collab's hooks to ${path}. Codex asks you to trust them the next time it starts (in the app or the terminal UI); from then on it hands a Codex thread what Claude Code sessions send it: after each tool call, when a turn would end, and with your next message.`);
  } else if (removeCodexHooks()) {
    console.log(`Took codex-collab's hooks out of ${codexHooksPath()}: what Claude Code sessions send a Codex thread reaches it through \`send\`, \`task wait\`, \`task result\` and \`messages\` only.`);
  }
}

/** Apply the hook change and record the setting as one step: a setting
 *  that cannot be saved puts the hooks file back as it was, byte for byte.
 *  Turned on, the hooks hand over what arrives from now on: what is in the
 *  mailboxes already went out through `send` and `task`, or was there to be
 *  read, and would come back as a flood. Runs of the hook noted before a
 *  change to ours say nothing of them after it (`forgetHookRuns`). */
function setCodexHookAndSave(cfg: UserConfig, on: boolean): void {
  const before = snapshotCodexHooks();
  const printBefore = ourHooksPrint();
  const wasOn = codexHooksInSync() !== null;
  const moved = on ? [] : hooksAfterOurs();
  try {
    applyCodexHook(on);
  } catch (e) {
    die(`Could not ${on ? "add hooks to" : "take hooks out of"} ${codexHooksPath()}: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    saveUserConfigOrThrow(cfg);
  } catch (e) {
    let undone: string;
    try {
      restoreCodexHooks(before);
      undone = "the hooks file was put back as it was";
    } catch (u) {
      undone = `and the hooks file could not be put back as it was: ${u instanceof Error ? u.message : String(u)}`;
    }
    die(`Could not save config to ${config.configFile}: ${e instanceof Error ? e.message : String(e)} — ${undone}.`);
  }
  if (ourHooksPrint() !== printBefore) forgetHookRuns();
  if (on && !wasOn) claimEveryMessage();
  if (moved.length > 0) {
    console.log(`Note: hooks of your own came after codex-collab's in ${codexHooksPath()} (${moved.join(", ")}) and have moved up. Codex keys its trust in a hook by its place in the file, so it asks you to trust them again, and they do not run until you do.`);
  }
}
import type { Model, AccountRead } from "../types";
import { MIN_BUN, bunTooOld } from "../bun-version";
import {
  die,
  parseOptions,
  withClient,
  fetchAllPages,
  loadUserConfig,
  saveUserConfig,
  saveUserConfigOrThrow,
  type UserConfig,
  MAX_TIMEOUT_SECONDS,
} from "./shared";
import { sessionsDir } from "../claude-registry";
import { underCodex } from "../codex-session";
import { formatAge } from "../format";
import { isAlive } from "../process";

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

export async function handleConfig(args: string[]): Promise<void> {
  const printIndex = args.indexOf("--print");
  const endOfOptions = args.indexOf("--");
  if (printIndex !== -1) {
    const argCount = endOfOptions === args.length - 1 ? endOfOptions : args.length;
    if (argCount !== 2 || !args.includes("codex-rule") || (endOfOptions !== -1 && endOfOptions < printIndex)) {
      die("Usage: codex-collab config codex-rule --print");
    }
    process.stdout.write(expectedCodexRules());
    return;
  }
  const { positional, options } = parseOptions(args);

  const VALID_KEYS: Record<string, { validate: (v: string) => boolean; hint: string }> = {
    model:     { validate: v => v.length > 0 && !/[^a-zA-Z0-9._\-\/:]/.test(v), hint: "model name (e.g. gpt-5.6-sol, gpt-5.5)" },
    reasoning: { validate: v => (config.reasoningEfforts as readonly string[]).includes(v), hint: config.reasoningEfforts.join(", ") },
    sandbox:   { validate: v => (config.sandboxModes as readonly string[]).includes(v), hint: config.sandboxModes.join(", ") },
    approval:  { validate: v => (config.approvalModes as readonly string[]).includes(v), hint: config.approvalModes.join(", ") },
    timeout:   { validate: v => { const n = Number(v); return Number.isFinite(n) && n > 0 && n <= MAX_TIMEOUT_SECONDS; }, hint: `seconds, 1-${MAX_TIMEOUT_SECONDS} (e.g. 3600)` },
    memory:    { validate: v => v === "true" || v === "false", hint: "true, false (let Codex memory learn from created threads)" },
    mode:      { validate: v => (COLLAB_MODES as readonly string[]).includes(v), hint: `${COLLAB_MODES.join(", ")} (auto: peer messaging where supported, CLI otherwise)` },
    server:    { validate: v => (SERVER_PREFERENCES as readonly string[]).includes(v), hint: `${SERVER_PREFERENCES.join(", ")} (auto: attach to Codex's own app-server when its socket answers, else run a private one)` },
    spawn:     { validate: v => v === "on" || v === "off", hint: "on, off (start a background Claude Code session when a Codex `send` finds none live; default on)" },
    "codex-rule": { validate: v => v === "on" || v === "off", hint: "on, off (on: a Codex exec-policy rule lets Codex run `codex-collab send` and `codex-collab peers stop` without asking, outside its sandbox, when each is a plain command; default off)" },
    "codex-hook": { validate: v => v === "on" || v === "off", hint: "on, off (on: Codex hooks hand a Codex thread what Claude Code sessions send it — after each tool call, when a turn would end, and with the user's next message; Codex asks you to trust them first; default off)" },
    "address-idle": { validate: v => v === "off" || (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) <= MAX_TIMEOUT_SECONDS), hint: `seconds a Codex thread's address stays open with nothing sent through it — no message to it, no send from the thread, no task waiting — 1-${MAX_TIMEOUT_SECONDS}, or off to keep it while a Claude Code session it talked to runs (default ${DEFAULT_ADDRESS_IDLE_SEC}, a day); the thread's next send opens it again` },
    "codex-wake": { validate: v => v === "on" || v === "off", hint: "on, off (on: when a Claude Code session sends a Codex thread a message while the thread is idle on Codex's shared app-server — the Codex app over SSH, a terminal `codex` attached to it — codex-collab starts a turn on it with the message, where Codex runs codex-hook's hooks; a thread whose latest codex-collab run was a task (`codex-collab run`, or a turn for a Claude Code session that messaged Codex), and no server holds, is resumed with it as a detached run; a message that comes during a turn is the hooks' to hand over; default off)" },
    linger:    { validate: v => { const n = Number(v); return Number.isInteger(n) && n > 0 && n <= MAX_TIMEOUT_SECONDS; }, hint: `seconds a started Claude Code session may idle before it is stopped, 1-${MAX_TIMEOUT_SECONDS} (default ${DEFAULT_SPAWN_LINGER_SEC})` },
    "spawn-model":  { validate: isModelName, hint: `the model a started Claude Code session runs on when \`send\` names none: ${CLAUDE_MODEL_TIERS.map((t) => t.alias).join(", ")}, or a full model name (default: your Claude Code default; see \`codex-collab models --claude\`)` },
    "spawn-models": { validate: v => v.split(",").every((name) => isModelName(name.trim())), hint: "comma-separated full model names to offer a Codex session besides the aliases, e.g. claude-opus-4-6,claude-sonnet-4-6 (shown by `codex-collab models --claude`; any model name works with `send --model` whether listed or not)" },
    "spawn-autocompact": { validate: isAutocompactWindow, hint: `how much context a started Claude Code session fills before it compacts itself: 100k-1M tokens (\`500k\`, \`200000\`), or auto for Claude Code's own window (default ${DEFAULT_SPAWN_AUTOCOMPACT})` },
    "spawn-resume": { validate: v => v === "off" || (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) <= MAX_TIMEOUT_SECONDS), hint: `seconds after it was stopped that the workspace's default session is still resumed, with its conversation, by a \`send\` that names nobody, 1-${MAX_TIMEOUT_SECONDS}, or off to always start a new one (default ${DEFAULT_SPAWN_RESUME_SEC}, a week; \`send --new\` starts a new one once; a session a \`send\` names is resumed whenever it stopped)` },
    "spawn-effort": { validate: isSpawnEffortSetting, hint: `the effort a started Claude Code session runs at when \`send\` names none: ${CLAUDE_EFFORTS.join(", ")}, or auto for your Claude Code settings (default ${DEFAULT_SPAWN_EFFORT})` },
    "spawn-trust": { validate: isSpawnTrustSetting, hint: "off, codex (codex: when Claude Code will not start a session in a folder because it is not trusted, and Codex trusts that folder, `send` marks it trusted in Claude Code too; yours to turn on, from your own terminal; default off)" },
  };

  const cfg = loadUserConfig();

  // No args -> show current config, or --unset to clear all
  if (positional.length === 0) {
    if (options.explicit.has("unset")) {
      const had = cfg as Record<string, unknown>;
      if (had["codex-hook"] === "on") setCodexHookAndSave({ ...(had["codex-rule"] === "on" ? { "codex-rule": "on" } : {}) } as UserConfig, false);
      if (had["codex-rule"] === "on") setCodexRuleAndSave({}, false);
      else saveUserConfig({});
      console.log("All config values cleared. Using auto-detected defaults.");
      return;
    }
    if (Object.keys(cfg).length === 0) {
      console.log("No user config set. Using auto-detected defaults.");
      console.log(`\nConfig file: ${config.configFile}`);
    } else {
      for (const [k, v] of Object.entries(cfg)) {
        console.log(`  ${k}: ${v}`);
      }
      console.log(`\nConfig file: ${config.configFile}`);
    }
    console.log(`\nAvailable keys: ${Object.keys(VALID_KEYS).join(", ")}`);
    console.log("Set a value:   codex-collab config <key> <value>");
    console.log("Unset a value: codex-collab config <key> --unset");
    return;
  }

  const key = positional[0];
  if (!Object.hasOwn(VALID_KEYS, key)) {
    die(`Unknown config key: ${key}\nValid keys: ${Object.keys(VALID_KEYS).join(", ")}`);
  }

  // Unset
  if (options.explicit.has("unset")) {
    delete (cfg as Record<string, unknown>)[key];
    if (key === "codex-rule") setCodexRuleAndSave(cfg, false);
    else if (key === "codex-hook") setCodexHookAndSave(cfg, false);
    else saveUserConfig(cfg);
    console.log(`Unset ${key} (will use auto-detected default)`);
    return;
  }

  // Key only -> show value
  if (positional.length === 1) {
    const val = (cfg as Record<string, unknown>)[key];
    if (val !== undefined) {
      console.log(`${key}: ${val}`);
    } else {
      console.log(`${key}: (not set — auto-detected)`);
    }
    // stderr: stdout stays the one `key: value` line scripts read (install.sh).
    console.error(`Accepts: ${VALID_KEYS[key].hint}`);
    return;
  }

  const value = positional[1];

  // Validate and set
  const spec = VALID_KEYS[key];
  if (!spec.validate(value)) {
    die(`Invalid value for ${key}: ${value}\nValid: ${spec.hint}`);
  }

  // Turning it on is the user's consent to having folders trusted in Claude
  // Code on their behalf, so it cannot come from the agent it serves.
  // Turning it off, or unsetting it, is anyone's to do.
  if (key === "spawn-trust" && value === "codex" && underCodex()) {
    die("spawn-trust codex is the user's to turn on, from their own terminal: with it, codex-collab marks folders trusted in Claude Code, and their settings, hooks and MCP servers then run under the user's account. It is not turned on from a command Codex runs.");
  }
  (cfg as Record<string, unknown>)[key] =
    key === "timeout" || key === "linger" || ((key === "spawn-resume" || key === "address-idle") && value !== "off") ? Number(value) : key === "memory" ? value === "true" : value;
  if (key === "codex-rule") setCodexRuleAndSave(cfg, value === "on");
  else if (key === "codex-hook") setCodexHookAndSave(cfg, value === "on");
  else saveUserConfig(cfg);
  console.log(`Set ${key}: ${value}`);
  if (key === "spawn-trust" && value === "codex") {
    console.log(`When Claude Code will not start a session in a folder because it is not trusted, and Codex trusts that folder (${codexConfigFile()}), \`send\` marks it trusted in ${claudeConfigFile()}, as accepting Claude Code's trust prompt there would, and starts the session. The folder's settings, hooks and MCP servers then run in Claude Code under your account.`);
  }
  if (key === "mode") {
    // The mode is read when a broker starts. One already running keeps its
    // peer (or its lack of one) until it restarts, so the setting alone
    // changes nothing visible for that workspace.
    console.log("Brokers already running keep their current peer state until they restart — `codex-collab peer up` applies the mode to this workspace's broker.");
  }
  if (key === "server") {
    // Same lifecycle: a broker chooses its app-server once, when it starts.
    console.log("Brokers already running keep the app-server they started on — `codex-collab peer up` restarts this workspace's broker so the setting applies.");
  }
}

// ---------------------------------------------------------------------------
// models
// ---------------------------------------------------------------------------

/** `models --claude`: what a Claude Code session `send` starts can run on —
 *  for a Codex session choosing `--model` / `--effort`, which is a choice
 *  about the user's money as much as about capability. Reads nothing but the
 *  user config, so it works inside Codex's sandbox. Exported for tests. */
export function formatClaudeModels(cfg: UserConfig): string {
  const width = Math.max(...CLAUDE_MODEL_TIERS.map((t) => t.alias.length));
  const model = typeof cfg["spawn-model"] === "string" ? cfg["spawn-model"] : undefined;
  // As `send` reads it: unset is our default, `auto` leaves it to Claude Code.
  const effort = spawnEffortFor(cfg["spawn-effort"]);
  // Specific versions are the user's to offer (`config spawn-models`): a
  // list kept here would name models that age and retire.
  const extra = typeof cfg["spawn-models"] === "string"
    ? cfg["spawn-models"].split(",").map((name) => name.trim()).filter(isModelName)
    : [];
  return [
    "Models for a Claude Code session that `codex-collab send` starts (most capable first):",
    ...CLAUDE_MODEL_TIERS.map((t) => `  ${t.alias.padEnd(width)}  ${t.description}`),
    ...(extra.length ? ["", "Specific versions the user also offers:", ...extra.map((name) => `  ${name}`)] : []),
    "",
    "An alias always means the latest model of its tier; a full model name works as well.",
    `Effort, lowest first: ${CLAUDE_EFFORTS.join(", ")}`,
    "On a model without xhigh or max (claude-opus-4-6, for one), Claude Code runs those at high.",
    "",
    `With nothing chosen, a started session runs on: ${describeModelChoice(model, effort)}`,
    "  per message:  codex-collab send \"…\" --model <model> --effort <level>",
    "  the default:  codex-collab config spawn-model <model> · codex-collab config spawn-effort <level>",
    "",
    "The choice is made when `send` starts a session, or resumes one it stopped, and holds until that session",
    "next stops. A session that is already live keeps what it runs on — the user's own sessions are theirs to set.",
  ].join("\n");
}

export async function handleModels(args: string[]): Promise<void> {
  // Parse for -d/--dir support and so unknown flags error like every other
  // command instead of being silently ignored.
  const { options } = parseOptions(args);
  if (options.claude) {
    console.log(formatClaudeModels(loadUserConfig()));
    return;
  }
  const allModels = await withClient((client) =>
    fetchAllPages<Model>(client, "model/list", { includeHidden: true }),
  options.dir);

  for (const m of allModels) {
    const efforts =
      m.supportedReasoningEfforts?.map((o) => o.reasoningEffort).join(", ") ?? "";
    console.log(
      `  ${m.id.padEnd(25)} ${(m.description ?? "").slice(0, 50).padEnd(52)} ${efforts}`,
    );
  }
}

// ---------------------------------------------------------------------------
// health
// ---------------------------------------------------------------------------

/** Classify `account/read` into a health verdict.
 *
 *  Fails OPEN on anything inconclusive. A false "not authenticated" is the
 *  worse error here: it tells a working user their setup is broken. Only the
 *  case where Codex reports no account AND says it needs OpenAI credentials
 *  is treated as a real failure. */
export function describeAuth(read: AccountRead | "unknown"): { ready: boolean; detail: string } {
  if (read === "unknown") {
    return { ready: true, detail: "not reported (this codex build may predate account/read)" };
  }
  const account = read.account ?? null;
  if (account?.type === "chatgpt") {
    const who = [account.planType, account.email].filter(Boolean).join(" — ");
    return { ready: true, detail: who ? `ChatGPT login active (${who})` : "ChatGPT login active" };
  }
  if (account?.type === "apiKey") {
    // Presence is not validity — the key is only proven by a real request.
    return { ready: true, detail: "API key configured (not verified here)" };
  }
  if (read.requiresOpenaiAuth === false) {
    return { ready: true, detail: "provider configured; OpenAI authentication not required" };
  }
  if (account?.type) {
    return { ready: true, detail: `${account.type} (unrecognized account type — assuming usable)` };
  }
  // No account. Only an explicit "OpenAI auth IS required" makes that a real
  // failure: `requiresOpenaiAuth` is optional and nullable, so an absent or
  // null flag is inconclusive and must not be reported as logged out.
  if (read.requiresOpenaiAuth === true) {
    return { ready: false, detail: "NOT AUTHENTICATED" };
  }
  return { ready: true, detail: "not reported (no account and no auth requirement given)" };
}

/** One-line native-peer verdict for `health`.
 *
 *  Never fatal: peer messaging is an enhancement, and every CLI path works
 *  without it. The point is to make the fallback VISIBLE — on Windows, on an
 *  older Claude Code, or with the peer switched off, the user should be able
 *  to see that codex-collab is running in its degraded-but-complete mode
 *  rather than wonder why `ListAgents` shows nothing. */
export function describePeer(dir: string): string {
  // Name the mode that is in force, and where it came from. Whether the peer
  // runs is now a setting as well as a capability, and "unavailable" without
  // a reason reads like a broken install when it may be a deliberate choice.
  const { mode, reason } = resolveCollabMode(readConfiguredMode());
  if (mode === "cli") {
    // A broker that registered its peer before the mode changed keeps it
    // until it restarts; "off" alone would contradict what ListAgents shows.
    let lingering: PeerState | null = null;
    try { lingering = readPeerState(resolveStateDir(dir)); } catch { /* unreadable — report the mode alone */ }
    return lingering && isAlive(lingering.pid)
      ? `off — collaboration mode is cli (${reason}), but the broker running as pid ${lingering.pid} still serves "${lingering.name}" from before the change ('codex-collab peer up' retires it)`
      : `off — collaboration mode is cli (${reason}); the CLI paths are unaffected`;
  }
  const capability = peerCapability();
  if (!capability.ok) return `unavailable — ${capability.reason} (CLI paths unaffected)`;
  const available = `available${capability.reason && ` (${capability.reason})`}`;
  let state: PeerState | null = null;
  try {
    state = readPeerState(resolveStateDir(dir));
  } catch {
    return `${available} (state unreadable)`;
  }
  if (!state) return `${available}, not running (start it with 'codex-collab peer up')`;
  if (!isAlive(state.pid)) return `${available}, not running (stale state — 'codex-collab peer up')`;
  const registered = existsSync(join(sessionsDir(), `${state.pid}.json`));
  return registered
    ? `registered as "${state.name}" (broker pid ${state.pid})${capability.reason && `; messaging ${capability.reason}`}`
    : `broker running (pid ${state.pid}) but its registry entry is missing — 'codex-collab peer up'`;
}

/** One line naming the app-server a connection reached, and — when it is a
 *  private child — whether Codex's shared server was available instead.
 *  The point is to make the topology visible: whether the Codex app or the
 *  TUI will see codex-collab's turns live depends on nothing else. */
export function describeServer(
  server: { kind: string; socketPath?: string; pid?: number },
  env: NodeJS.ProcessEnv = process.env,
  socketExists: (path: string) => boolean = existsSync,
  /** Whether the connection described runs through the workspace broker
   *  (which keeps the server it started on) or is this invocation's own. */
  brokered = true,
): string {
  const { preference, reason } = serverPreference(env);
  if (server.kind === "shared") {
    return `shared — Codex's own app-server at ${server.socketPath ?? controlSocketPath(env)} (${reason}); its other clients see codex-collab's turns live`;
  }
  const pid = server.pid !== undefined ? ` (pid ${server.pid})` : "";
  if (preference === "private") return `private app-server${pid} (${reason})`;
  const socket = controlSocketPath(env);
  if (!socketExists(socket)) {
    return `private app-server${pid} — no Codex app-server is listening at ${socket} ('codex app-server daemon start' shares one; the TUI attaches to it too)`;
  }
  return brokered
    ? `private app-server${pid} — Codex's socket at ${socket} exists but the broker keeps the server it started on (\`codex-collab peer up\` to restart on the shared one)`
    : `private app-server${pid} — Codex's socket at ${socket} exists but this invocation did not attach (under \`auto\`, tried the socket and fell back)`;
}

/** One line on the Codex-side skill: where it is, and whether it is
 *  current (`inSync` null: not installed). */
export function describeCodexSkill(inSync: boolean | null, dir: string): string {
  const file = join(dir, "SKILL.md");
  if (inSync === null) return `not installed — 'codex-collab skill sync' installs it at ${file}`;
  if (!inSync) return `${file} (out of date — run 'codex-collab skill sync')`;
  return `${file} (up to date)`;
}

/** One line on the opt-in exec-policy rule: on and current, on but the
 *  file drifted or vanished, or off (Codex asks before each `send`). */
export function describeCodexRule(enabled: boolean, inSync: boolean | null, path: string): string {
  if (!enabled) return "off — Codex asks before each `codex-collab send` and `peers stop` ('codex-collab config codex-rule on' lets it run them without asking)";
  if (inSync === null) return `on, but ${path} is missing — run 'codex-collab skill sync'`;
  if (!inSync) return `on, but ${path} is out of date — run 'codex-collab skill sync'`;
  return `on (${path}) — Codex runs \`codex-collab send\` and \`peers stop\` without asking when each is a plain command (\`send --file <path>\` for a message in a file)`;
}

/** One line on the opt-in hooks: on and as this binary writes them, on but
 *  missing or different, or off. */
export function describeCodexHooks(enabled: boolean, inSync: boolean | null, path: string, lastRun: { at: number; current: boolean } | null = null): string {
  if (!enabled) return "off — what Claude Code sessions send a Codex thread reaches it through `send`, `task wait`, `task result` and `messages` ('codex-collab config codex-hook on' hands it over in the thread's turns)";
  if (inSync === null) return `on, but codex-collab's hooks are missing from ${path} — run 'codex-collab config codex-hook on'`;
  if (!inSync) return `on, but codex-collab's hooks in ${path} are out of date — run 'codex-collab config codex-hook on'`;
  if (lastRun?.current) return `on (${path}) — Codex hands a thread what Claude Code sessions send it; it last ran the hooks ${formatAge(lastRun.at / 1000)}`;
  // Codex runs them only once the user has trusted them, and asks again
  // after their command changes.
  return `on (${path}), but Codex has not run the hooks since they last changed — it runs them once you have trusted them in Codex; until then, Codex is not told that replies come to its thread by themselves`;
}

/** One line on waking an idle thread. */
export function describeCodexWake(enabled: boolean): string {
  if (!enabled) return "off — a message to an idle Codex thread waits for its next turn ('codex-collab config codex-wake on' starts one when the thread is idle on Codex's shared app-server, or when its latest codex-collab run was a task — `codex-collab run`, or a turn for a Claude Code session that messaged Codex — and no server holds it)";
  return "on — a message that reaches a Codex thread while it is idle on Codex's shared app-server starts a turn on it, where Codex runs the hooks (codex-hook), and one that reaches a thread whose latest codex-collab run was a task (`codex-collab run`, or a turn for a Claude Code session that messaged Codex), held by no server, resumes it as a detached run; one that comes during a turn is the hooks' to hand over, and a thread open in a server of its own (the Codex app on local files) gets it at its next turn";
}

/** One line on whether `send` can start a Claude Code session in this
 *  workspace: whether Claude Code trusts the folder, and when it does not,
 *  whether Codex does and what `spawn-trust` makes of that. Claude Code has
 *  the last word when it starts the session; this reads the same config. */
export function describeClaudeTrust(folder: string, claude: boolean | undefined, codex: "trusted" | "untrusted" | undefined, setting: unknown, reachesHome = false): string {
  if (claude === undefined) return `${folder} — Claude Code's config (${claudeConfigFile()}) could not be read`;
  if (claude) return `${folder} is trusted in Claude Code`;
  const refused = `${folder} is not trusted in Claude Code, so \`send\` cannot start a session here until it is ('claude' run there once, with its trust prompt accepted)`;
  if (codex !== "trusted") return codex === "untrusted" ? `${refused}; Codex has it as untrusted` : `${refused}; Codex has not trusted it either`;
  if (reachesHome) return `${refused}; Codex trusts it, but codex-collab carries no trust over to the home directory or a folder above it`;
  if (setting === "codex") return `${folder} is not trusted in Claude Code yet; Codex trusts it, so \`send\` marks it trusted when it starts a session here (spawn-trust codex)`;
  return `${refused}. Codex trusts it: 'codex-collab config spawn-trust codex' has \`send\` carry that over`;
}

export async function handleHealth(args: string[]): Promise<void> {
  const { options } = parseOptions(args);
  const findCmd = process.platform === "win32" ? "where" : "which";
  const which = Bun.spawnSync([findCmd, "codex"], { windowsHide: true });
  if (which.exitCode !== 0) {
    die("codex CLI not found. Install: npm install -g @openai/codex");
  }

  console.log(`  codex-collab: ${config.clientVersion}`);
  console.log(`  bun:   ${Bun.version}${bunTooOld() ? ` — older than ${MIN_BUN}, the oldest codex-collab runs on: expect hangs and refusals that name no cause until it is upgraded ('bun upgrade')` : ""}`);
  // `where` on Windows returns multiple matches; show only the first
  console.log(`  codex: ${which.stdout.toString().trim().split("\n")[0].trim()}`);

  let account: AccountRead | "unknown" = "unknown";
  try {
    account = await withClient(async (client) => {
      console.log(`  app-server: OK (${client.userAgent})`);
      console.log(`  server: ${describeServer(client.server, process.env, existsSync, client.isBrokered)}`);
      // A failure here must not fail the whole check: older codex builds may
      // not know account/read, and a busy broker or transient RPC error is
      // not evidence that the user is logged out.
      try {
        return await client.request<AccountRead>("account/read", { refreshToken: false });
      } catch {
        return "unknown" as const;
      }
    }, options.dir);
  } catch (e) {
    console.log(`  app-server: FAILED (${e instanceof Error ? e.message : e})`);
    process.exit(1);
  }

  const auth = describeAuth(account);
  console.log(`  account: ${auth.detail}`);
  console.log(`  peer: ${describePeer(options.dir)}`);
  // Codex's side of the channel: whether a Codex session in this workspace
  // can find `peers`/`send`, and whether it may run `send` without asking.
  console.log(`  codex skill: ${describeCodexSkill(codexSkillInSync(), codexSkillInstallDir())}`);
  console.log(`  codex rule: ${describeCodexRule(codexRuleEnabled(), codexRulesInSync(), codexRulesInstallPath())}`);
  console.log(`  codex hooks: ${describeCodexHooks(codexHookEnabled(), codexHooksInSync(), codexHooksPath(), lastHookRun())}`);
  console.log(`  codex wake: ${describeCodexWake(loadUserConfig()["codex-wake"] === "on")}`);
  const ws = resolveWorkspaceDir(options.dir);
  console.log(`  claude trust: ${describeClaudeTrust(ws, claudeTrusts(ws), codexTrust(ws), loadUserConfig()["spawn-trust"], trustReachesHome(ws))}`);

  // Missing auth is reported, never fatal. This command's exit code answers
  // "is the installation sound?" — install.sh runs it as its own final check,
  // so failing here would tell anyone who installs before `codex login` that
  // their installation is broken. Logging in is a separate, later step.
  if (!auth.ready) {
    console.log("\nHealth check passed, but Codex is not authenticated — run 'codex login' before your first task.");
    return;
  }

  console.log("\nHealth check passed.");
}

// ---------------------------------------------------------------------------
// templates
// ---------------------------------------------------------------------------

export function handleTemplates(args: string[]): void {
  parseOptions(args); // reject unknown flags like every other command
  const templates = listTemplates();

  if (templates.length === 0) {
    console.log("No templates found.");
  } else {
    console.log("Available templates:\n");
    const maxName = Math.max(...templates.map(t => t.name.length));
    for (const t of templates) {
      const sandbox = t.sandbox ? ` (${t.sandbox})` : "";
      console.log(`  ${t.name.padEnd(maxName + 2)} ${t.description}${sandbox}`);
    }
  }

  console.log(`\nTemplate directories:`);
  console.log(`  User:     ~/.codex-collab/templates/`);
  console.log(`  Built-in: (bundled with codex-collab)`);
  console.log(`\nUsage: codex-collab run "prompt" --template <name>`);
}
