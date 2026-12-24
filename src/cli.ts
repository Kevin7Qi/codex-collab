#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null

// src/cli.ts — codex-collab CLI router

import { config } from "./config";
import { showHelp } from "./help";
import type { AppServerClient } from "./client";
import { updateThreadStatus, updateRun } from "./threads";
import { awaitPendingStart, tryInterruptTurn } from "./turns";
import { pauseThreadGoal, readThreadGoal } from "./goals";
import {
  activeClient,
  activeThreadId,
  activeReviewThreadId,
  activeShortId,
  activeTurnId,
  activeTurnOwnership,
  activeWsPaths,
  activeRunId,
  shuttingDown,
  setShuttingDown,
  removePidFile,
  exitCodeForError,
} from "./commands/shared";

// ---------------------------------------------------------------------------
// Signal handlers — clean up spawned app-server and update thread status
// ---------------------------------------------------------------------------

async function handleShutdownSignal(exitCode: number): Promise<void> {
  if (shuttingDown) {
    process.exit(exitCode);
  }
  setShuttingDown(true);
  console.error("[codex] Shutting down...");

  // Update thread status and clean up PID file synchronously before async
  // cleanup — ensures the mapping is written even if client.close() hangs.
  if (activeThreadId && activeWsPaths) {
    try {
      updateThreadStatus(activeWsPaths.stateDir, activeThreadId, "interrupted");
    } catch (e) {
      console.error(`[codex] Warning: could not update thread status during shutdown: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (activeRunId) {
      try {
        updateRun(activeWsPaths.stateDir, activeRunId, {
          status: "interrupted",
          completedAt: new Date().toISOString(),
          error: "Interrupted by signal",
          // Ctrl-C while blocked on an approval exits before the approval
          // poll's cleanup tick — terminal records must never claim a
          // pending approval or ask-channel question (same guarantee as
          // recordTerminalRunState).
          pendingApproval: null,
          pendingQuestion: null,
        });
      } catch (e) {
        console.error(`[codex] Warning: could not update run record during shutdown: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  if (activeShortId && activeWsPaths) {
    removePidFile(activeWsPaths.pidsDir, activeShortId);
  }

  // Interrupt the active turn before disconnecting. Closing the socket
  // alone only detaches from the broker; the turn would keep running and
  // hold the broker stream busy. For reviews the turn lives on a review
  // subthread distinct from activeThreadId — route there when known.
  // An active GOAL must be paused before the interrupt: interrupt alone
  // makes the server start a fresh continuation turn, so Ctrl-C would
  // leave the goal burning tokens headless after this process exits.
  // Only a turn of our OWN gets its goal paused and gets interrupted. A
  // joined turn is another client's, and while ownership is still unknown
  // (Ctrl-C during the start) the thread may be running theirs too.
  let ownership = activeTurnOwnership;
  let turnToStop = activeTurnId;
  let reviewThread = activeReviewThreadId;
  if (ownership === "unknown" && activeClient && activeThreadId) {
    // The start is still out: wait (briefly) for whose turn it became, so
    // a turn of ours is stopped — its goal paused first — rather than left
    // running for nobody, and another client's left alone.
    const late = await awaitPendingStart(activeThreadId, 5000);
    if (late) {
      ownership = late.joined ? "joined" : "own";
      if (!late.joined) {
        turnToStop = late.turnId;
        reviewThread = late.reviewThreadId ?? reviewThread;
      }
    }
  }
  const interruptThreadId = reviewThread ?? activeThreadId;
  const ownTurn = ownership === "own";
  if (ownership === "joined") {
    console.error("[codex] The turn belongs to another client of the shared app-server; it continues there.");
  }
  if (activeClient && activeThreadId && !reviewThread && ownTurn) {
    try {
      // Fail closed: skip the pause only when the read POSITIVELY says no
      // active goal. A transient read failure must still attempt the pause —
      // interrupting an active goal without pausing respawns a continuation
      // that runs headless after this process exits.
      const { goal, ok } = await readThreadGoal(activeClient, activeThreadId);
      if (!ok || goal?.status === "active") {
        if (await pauseThreadGoal(activeClient, activeThreadId)) {
          console.error("[codex] Goal paused — a new turn on this thread resumes it.");
        }
      }
    } catch (e) {
      console.error(`[codex] Warning: could not check/pause goal during shutdown: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (activeClient && interruptThreadId && turnToStop && ownTurn) {
    await tryInterruptTurn(activeClient, interruptThreadId, turnToStop);
  }

  try {
    if (activeClient) {
      await activeClient.close();
    }
  } catch (e) {
    console.error(`[codex] Warning: cleanup failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  process.exit(exitCode);
}

process.on("SIGINT", () => handleShutdownSignal(130));
process.on("SIGTERM", () => handleShutdownSignal(143));

// ---------------------------------------------------------------------------
// Help text
// ---------------------------------------------------------------------------

function printVersion() {
  console.log(`codex-collab ${config.clientVersion}`);
}

// ---------------------------------------------------------------------------
// Argument pre-scan: extract command name and check for --help
// ---------------------------------------------------------------------------

const rawArgs = process.argv.slice(2);

// Flags that consume the next argument as their value. Used only by the
// pre-scan so `codex-collab --dir /repo run "…"` finds `run` rather than
// stopping at `--dir` and reporting an unknown-option error; the real
// validation happens in commands/shared.ts parseOptions. Keep in sync with
// the value-taking branches there.
const VALUE_FLAGS = new Set([
  "-r", "--reasoning", "--effort",
  "-m", "--model",
  "-s", "--sandbox",
  "--approval",
  "-d", "--dir",
  "--timeout",
  "--limit",
  "--mode",
  "--ref",
  "--base",
  "--resume",
  "--template",
  "--goal",
  "--budget",
  "--to",
  "--file",
  "--name",
  "--host",
]);

// Boolean flags recognized by commands/shared.ts parseOptions. Combined with
// VALUE_FLAGS this lets the pre-scan tell "unknown flag" (real error) from
// "known flag but no command followed" (degenerate but not unknown).
const BOOLEAN_FLAGS = new Set([
  "--content-only",
  "--json",
  "--all",
  "--discover",
  "--full",
  "--unset",
  "--memory",
  "--detach",
  "-w", "--watch",
  "--purge",
  "--clear",
  "--last",
  "--guardian",
  "--session",
  "--yes",
  "--check",
  "--no-wait",
  "--no-spawn",
  "--new",
  "--fresh",
  "--claude",
  "--skip",
]);

function extractCommand(args: string[]): { command: string; rest: string[] } {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      showHelp();
      process.exit(0);
    }
    // Only honored before the command: `run "prompt" -v` should surface an
    // unknown-option error rather than silently printing the version and
    // exiting 0 (dangerous in scripts that expect the run to happen).
    if (arg === "-v" || arg === "--version") {
      printVersion();
      process.exit(0);
    }
    if (arg.startsWith("-")) {
      // `--name=value` is one token; `--name value` is two — only skip the
      // following arg in the latter case, and only for known value-flags.
      if (VALUE_FLAGS.has(arg)) i++;
      continue;
    }
    // First non-flag token is the command. Preserve any options that
    // appeared *before* the command — `args.slice(i + 1)` alone would drop
    // them, so `codex-collab --dir /repo run "…"` would silently run in the
    // wrong workspace. parseOptions is unordered, so the resulting rest may
    // safely interleave pre- and post-command flags.
    const rest = args.slice(0, i).concat(args.slice(i + 1));
    return { command: arg, rest };
  }
  // Reached end of args with no command found — bare flags only. Mirror the
  // pre-existing "Unknown option" error for genuinely unknown flags so
  // `codex-collab --bogus` still exits 1, but tolerate known flags missing
  // their command (the empty-command help path below handles those).
  for (const arg of args) {
    if (arg === "--") break; // end of options — nothing after is a flag
    if (!arg.startsWith("-")) continue;
    // Strip `--name=value` so we match the option name, not the joined token.
    const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (name === "-h" || name === "--help") continue;
    if (VALUE_FLAGS.has(name) || BOOLEAN_FLAGS.has(name)) continue;
    console.error(`Error: Unknown option: ${arg}`);
    console.error("Run codex-collab --help for usage");
    process.exit(1);
  }
  return { command: "", rest: [] };
}

// ---------------------------------------------------------------------------
// Main dispatch
// ---------------------------------------------------------------------------

async function main() {
  if (rawArgs.length === 0) {
    showHelp();
    process.exit(0);
  }

  const { command, rest } = extractCommand(rawArgs);

  if (!command) {
    showHelp();
    process.exit(0);
  }

  // Validate command
  const knownCommands = new Set([
    "run", "review", "threads", "jobs", "kill", "follow", "output", "progress",
    "config", "models", "templates", "approve", "decline", "clean", "delete", "health",
    "peek", "version", "ask", "answer", "questions", "next", "skill", "update", "uninstall",
    "peer", "peers", "send", "task", "tasks", "messages", "hook", "reap-claude", "recv-task", "channel-host",
  ]);
  if (!knownCommands.has(command)) {
    console.error(`Error: Unknown command: ${command}`);
    console.error("Run codex-collab --help for usage");
    process.exit(1);
  }

  // Handle --help after a command (e.g., "codex-collab run --help") — but
  // not past a `--` terminator, where it is positional prompt text.
  const optionTokens = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
  if (optionTokens.includes("-h") || optionTokens.includes("--help")) {
    showHelp(command);
    process.exit(0);
  }

  // Staleness notices (stderr, detection only — applying anything requires
  // an explicit `skill sync`/`update` invocation). Ride only the heavyweight
  // commands so quick commands stay instant and Codex-invoked ones (`ask`,
  // sandboxed) never see them. The background release fetch is reserved for
  // run/review: those live long enough for it to finish, while a pending
  // fetch would hold `health`'s exit open when offline.
  if (command === "run" || command === "review" || command === "health") {
    await (await import("./update")).maybeNotifyUpdates(command !== "health");
  }

  switch (command) {
    case "run":
      return (await import("./commands/run")).handleRun(rest);
    case "review":
      return (await import("./commands/review")).handleReview(rest);
    case "threads":
      return (await import("./commands/threads")).handleThreads(rest);
    case "jobs":
      console.error("[codex] Warning: 'jobs' is deprecated, use 'threads'");
      return (await import("./commands/threads")).handleThreads(rest);
    case "kill":
      return (await import("./commands/kill")).handleKill(rest);
    case "follow":
      return (await import("./commands/follow")).handleFollow(rest);
    case "output":
      return (await import("./commands/threads")).handleOutput(rest);
    case "progress":
      return (await import("./commands/threads")).handleProgress(rest);
    case "config":
      return (await import("./commands/config")).handleConfig(rest);
    case "models":
      return (await import("./commands/config")).handleModels(rest);
    case "templates":
      return (await import("./commands/config")).handleTemplates(rest);
    case "ask":
      return (await import("./commands/ask")).handleAsk(rest);
    case "answer":
      return (await import("./commands/answer")).handleAnswer(rest);
    case "questions":
      return (await import("./commands/answer")).handleQuestions(rest);
    case "next":
      return (await import("./commands/next")).handleNext(rest);
    case "approve":
      return (await import("./commands/approve")).handleApprove(rest);
    case "decline":
      return (await import("./commands/approve")).handleDecline(rest);
    case "clean":
      return (await import("./commands/threads")).handleClean(rest);
    case "delete":
      return (await import("./commands/threads")).handleDelete(rest);
    case "health":
      return (await import("./commands/config")).handleHealth(rest);
    case "skill":
      return (await import("./commands/update")).handleSkill(rest);
    case "update":
      return (await import("./commands/update")).handleUpdate(rest);
    case "uninstall":
      return (await import("./commands/uninstall")).handleUninstall(rest);
    case "peek":
      return (await import("./commands/peek")).handlePeek(rest);
    case "peer":
      return (await import("./commands/peer")).handlePeer(rest);
    case "peers":
      return (await import("./commands/peers")).handlePeers(rest);
    case "send":
      return (await import("./commands/send")).handleSend(rest);
    case "task":
      return (await import("./commands/task")).handleTask(rest);
    case "tasks":
      return (await import("./commands/task")).handleTasks(rest);
    case "messages":
      return (await import("./commands/task")).handleMessages(rest);
    case "hook":
      // Run by Codex as a hook (`config codex-hook on`): hands the thread
      // what Claude Code sessions sent it (see commands/hook.ts).
      return (await import("./commands/hook")).handleHook(rest);
    case "reap-claude":
      // Private: the detached reaper `send` starts for a Claude session it
      // spawned (see claude-sessions.ts). Not in --help.
      return (await import("./commands/peers")).handleReapClaude(rest);
    case "recv-task":
      // Private: the detached receiver `send` starts for each task — it
      // delivers the message and collects the reply (see commands/send.ts).
      return (await import("./commands/send")).handleRecvTask(rest);
    case "channel-host":
      // Private: the detached host of a workspace's Codex thread addresses,
      // which a task's receiver starts (see claude-channel.ts). Not in --help.
      return (await import("./commands/channel")).handleChannelHost(rest);
    case "version":
      return printVersion();
  }
}

main().catch(async (e) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error(`Fatal: ${msg}`);
  // A failed connection reports the symptom ("process exited unexpectedly")
  // while the cause sits in a stderr line the user has no reason to connect
  // to it. Say what happened and what to do, when we can be specific.
  const { explainConnectionFailure } = await import("./client");
  const explained = explainConnectionFailure(e);
  if (explained) console.error(explained);
  if (msg.includes("timed out")) {
    console.error("Tip: Increase --timeout, or continue a task with run --resume <id>");
  }
  process.exit(exitCodeForError(e));
});
