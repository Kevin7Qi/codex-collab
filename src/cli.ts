#!/usr/bin/env bun

// src/cli.ts — codex-collab CLI router

import { config } from "./config";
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
  VALID_REVIEW_MODES,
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

/** `send --help`, and the same for `peers`, `task` and `tasks`: the
 *  commands a Codex session works with Claude Code through, on one page —
 *  which session a message reaches above all, since a wrong guess there
 *  lands the message in the user's own session. */
function showClaudeHelp() {
  console.log(`codex-collab ${config.clientVersion} — Claude Code sessions, from Codex

  codex-collab peers                 Who is live in this workspace
  codex-collab send [<session>] "…"  Hand a session a message as a task, and
                                     print its reply
  codex-collab task wait <id>        Go on waiting for a task's reply
  codex-collab task result <id>      Print a task's reply if it has come
  codex-collab task status <id>      Where a task stands (--json: the record)
  codex-collab tasks                 The tasks sent from this workspace
  codex-collab messages [<id>]       What Claude Code sessions sent this
                                     thread, or one message in full
  codex-collab peers stop [<session>]
                                     Stop a session codex-collab started; its
                                     conversation is kept

send and peers stop run outside the Codex sandbox; peers, task, tasks and
messages work inside it.

Which session send reaches
  send "<session>" "…"  That live session (or --to <session>; a unique prefix
                        will do). A session codex-collab started also answers
                        to its label, and is resumed by its label or name when
                        it has stopped, with its conversation.
  send <task-id> "…"    The session that task went to, resumed if it is one
                        codex-collab started and it has stopped.
  send "…"              The only live session in this workspace — the user's
                        own, if that is the one live. With none live:
                        codex-collab's default session, resumed if it stopped
                        within a week (config spawn-resume), else started.
                        With several live: refused, with their names.
  send --new "…"        A new session of codex-collab's own, with a new
                        conversation, even while the user's sessions are live;
                        never one of theirs. --fresh is the same.
  send --new --name <label> "…"
                        The same, with a label: claude(<workspace>-<label>-…),
                        beside the default session and any others. A label is
                        lowercase letters, digits and dashes, starting with a
                        letter, at most 16 characters. Quote the message.
                        --new is refused while the session of that name is
                        live: message it, or stop it first.

A workspace is a git repository (each worktree apart), or outside any
repository, the folder itself (-d <folder>). It has a default session of
codex-collab's own, claude(<workspace>-…), and as many labelled ones as are
started beside it. Several tasks sent to one session share its conversation
and take turns. 'peers' lists the live sessions and the stopped ones, each
with how it is resumed.

A session codex-collab starts works in its workspace in Claude Code's auto
permission mode, can edit files and run commands, and stops after 60 idle
minutes (config linger), keeping its conversation. Claude Code starts it only in
a folder the user has trusted in Claude Code; with config spawn-trust codex,
which only the user turns on, send marks a folder Codex trusts as trusted in
Claude Code first. A session started any other way (claude --bg) can be
messaged while live, but codex-collab never stops or resumes it, and peers stop
refuses it.

Options for send
  --timeout <sec>       How long this command waits (default 600). The task
                        goes on for four hours from sending, or the --timeout
                        if longer, and a reply in that time is kept. For a
                        session send started, time at a prompt the user can
                        answer through Remote Control does not count, and an
                        answer leaves it at least the linger to reply.
  --no-wait             Return once the message is delivered.
  -m, --model <model>   For a session send starts or resumes: fable, opus,
                        sonnet, or a full model name ('models --claude').
  -r, --effort <level>  low, medium, high, xhigh or max (default high, or
                        config spawn-effort). Given to an idle session
                        codex-collab started that runs on another choice,
                        they restart it on the new one, with its conversation.
  --no-spawn            Never start or resume a session.
  -d, --dir <folder>    Send as if from <folder>: its workspace, its session.
  --file <path>         Read the message from a file. Run by Codex, it reads
                        only inside the folder the Codex session works in.
                        With config codex-rule on, Codex runs send without
                        asking only as a plain command; this keeps it one.
  -                     In place of the message: read it from stdin, which
                        takes a redirect or a pipe, so Codex asks first.

Other options
  task wait --timeout <sec>   How long to wait (default 600)
  peers --all, tasks --all    Every workspace (--json: as JSON)

Outcome: the last line is 'task: <id>  status: <status>'. Exit codes (send,
task wait, task result):
  0  the session replied
  3  no reply yet; the task goes on and keeps a later reply
     ('task wait <id>', 'task result <id>')
  5  a session codex-collab started stopped at a prompt nobody could answer,
     or one the user could answer through Remote Control and had not for the
     linger; it was stopped, and the next send resumes its conversation (when
     it would not stop, the error says so)
  1  no reply will come: undeliverable, the session went away, the turn of a
     session codex-collab started ended on an error, or the task expired; the
     error says which

Examples
  codex-collab send "What does src/auth.ts do?"
  codex-collab send --new -m fable -r xhigh "Review paper/ for argument gaps"
  codex-collab send "claude(myrepo-a1b2c3)" "And the tests?"
  codex-collab send "claude(myrepo-a1b2c3)" --file prompt.md
  codex-collab send --new --name docs "Bring the README up to date"
  codex-collab send docs "And the changelog?"
  codex-collab send --no-wait "Run the benchmarks"      (then: task wait <id>)
  codex-collab send -d figures/fig2 --new --no-wait --file fig2-task.md
`);
}

function showHelp() {
  console.log(`codex-collab ${config.clientVersion} — Claude + Codex collaboration tool

Usage: codex-collab <command> [options]

Commands:
  run "prompt" [opts]     Send prompt, wait for result, print output
  run - [opts]            Read the prompt from stdin (no shell-quoting hazards)
  run --resume <id> "p"   Resume existing thread with new prompt
  review [opts]           Run code review (PR-style by default)
  review "instructions"   Custom review with specific focus
  threads [--json] [--all] List threads (--limit <n>, --discover,
                          --session: only threads this session has run)
  kill <id> [--clear]     Stop a running thread. An active goal is paused
                          first (interrupt alone would just respawn a
                          continuation turn); --clear abandons the goal
  follow [id] [--watch]   Live view of a running thread; exits on completion
                          (no id: attach to the workspace's active run,
                          or replay the most recent one; --watch: keep the
                          pane open and pick up each new run automatically)
  output <id> [--last]    Read full log for thread (--last: only the latest
                          turn's output; implies --content-only)
  progress <id>           Show recent activity for thread
  peek <id>               Show recent conversation slice from server
  config [key] [value]    Show or set persistent defaults
  config codex-rule --print
                          Print the Codex exec-policy rule to stdout without
                          enabling or installing it
  models [--claude]       List available Codex models (--claude: the Claude
                          models and efforts a session 'send' starts can
                          run on)
  templates               List available prompt templates
  ask "question"          (for Codex, mid-turn) Post a question to the
                          collaborator and wait for the answer; --timeout <sec>
                          sets the deadline (default 600). Fails open: on
                          expiry it prints proceed-on-your-judgment guidance
                          and exits 0
  answer <id> "text"      Answer a pending question (answer <id> - for stdin)
  questions [id]          List pending questions in this workspace; with an
                          ID, show that question's full text
  next                    Block until something needs attention (question or
                          approval), print it in full with how to respond, exit
  approve <id>            Approve a pending request
  approve --guardian [id] Override a Guardian denial (no id: list pending
                          denials); takes effect on the thread's next run
  decline <id>            Decline a pending request
  clean                   Delete old logs and stale mappings
  delete <id> [--purge]   Archive thread (recoverable) and delete local files;
                          --purge permanently deletes it server-side instead
  skill sync [--yes]      Regenerate the installed skill files if stale —
                          Claude's SKILL.md and the Codex-side one — shows
                          the diffs and asks before writing (--yes: apply
                          without prompting)
  skill render --claude|--codex
                          Print the generated SKILL.md to stdout:
                          --claude: Claude Code loads it to work with Codex
                          --codex: Codex loads it to work with Claude Code
  update                  Check GitHub for a newer release and show its
                          changelog; with consent (prompt or --yes) download,
                          build, and reinstall (--check: report only;
                          --skip: mute notices for the latest release)
  uninstall [--yes] [--purge]
                          Remove codex-collab from this machine: its Codex
                          hooks and rule, both skills and the command, once
                          what it left running is stopped; shows what goes
                          and asks first (--yes: without prompting). Its
                          records in ~/.codex-collab stay unless you say
                          they go too (asked at a terminal; --purge)
  health                  Check prerequisites
  peer [status|up]        Show this workspace's peer — capability, broker,
                          registry entry, socket — or start one with 'up'
                          (peer messaging is off entirely under
                          'config mode cli')
  peers [--all]           (for Codex) List the Claude Code sessions live in
                          this workspace — the ones 'send' can reach
                          (--all: every workspace; --json)
  peers stop [<peer>]     Stop a session codex-collab started, the way it was
                          started: its conversation is kept, so the next
                          'send' picks it up. A session it did not start is
                          its user's to close, and is refused
  send [<peer>] "message" (for Codex, outside its sandbox) Hand a message to a
                          Claude Code session as a task and print its reply.
                          With none live, codex-collab resumes or starts a
                          session of its own; --new starts a new one beside
                          whoever is live. 'codex-collab send --help' covers
                          which session gets it, the options and exit codes
  task status <id>        (for Codex) Where a task stands: whom it went to,
                          when, what that session is doing now (--json: the
                          whole record). Works inside the sandbox, as do:
  task wait <id>          Wait for a task's reply and print it (--timeout
                          <sec>, default 600)
  task result <id>        Print a task's reply if it is there; never waits
  tasks [--all]           List the tasks sent from this workspace (--json)
  messages [<id>]         (for Codex) What Claude Code sessions sent this
                          Codex thread, or one message in full
  version                 Print version

Options:
  -m, --model <model>     Model name (default: auto — latest available)
  -r, --reasoning <lvl>   Reasoning: ${config.reasoningEfforts.join(", ")} (default: auto — highest up to ${config.autoEffortCeiling})
  -s, --sandbox <mode>    Sandbox: ${config.sandboxModes.join(", ")}
                          (default: ${config.defaultSandbox}; rejected by review,
                          which always runs read-only)
  -d, --dir <path>        Working directory (default: cwd)
  --resume <id>           (run) Resume existing thread
  --timeout <sec>         Turn timeout in seconds (default: ${config.defaultTimeout}).
                          When a goal is active it scopes the WHOLE goal;
                          on expiry the goal is paused, never left running
  --approval <policy>     Approval: ${config.approvalModes.join(", ")} (default: ${config.defaultApprovalPolicy})
                          "auto": Codex's Guardian reviewer approves or denies
                          each request autonomously (never blocks on a human)
                          (rejected by review — Codex locks review sub-agents
                          to "never", so the flag could never take effect)
  --memory                Let Codex's memory feature learn from threads this
                          run creates (default: created threads are excluded)
  --detach                (run) Return once the turn is running; watch it with
                          'follow <id>', stop it with 'kill <id>'
  -w, --watch             (follow) Don't exit when the run finishes — keep
                          following each new run (Ctrl-C to stop)
  --mode <mode>           Review mode: ${VALID_REVIEW_MODES.join(", ")}
  --ref <hash>            Commit ref for --mode commit
  --base <branch>         Base branch for PR review (default: auto-detected default branch)
  --template <name>       Prompt template (run command; checks ~/.codex-collab/templates/ first)
  --goal <objective>      (run) Create the thread's goal before the first turn
                          (replaces the objective on --resume); needs goals =
                          true in ~/.codex/config.toml. With --template collab
                          the objective also notes the ask channel
  --budget <tokens>       (run) Token budget for --goal
  --limit <n>             Number of items shown (peek, threads commands)
  --full                  Include all item types (peek command)
  --content-only          Print only result text (no progress lines)
  --json                  JSON output (threads, peek, peers, tasks, task)
  --all                   List all threads without the display limit
  --discover              Merge server-side threads into the local list (threads)
  --purge                 (delete) Delete server-side; (uninstall) delete the
                          records in ~/.codex-collab as well
  --yes                   (skill sync, update, uninstall) Apply without prompting — pass
                          only after the user has explicitly agreed
  --check                 (update) Show the latest release without installing
  --skip                  (update) Mute update notices for the latest release
  --                      End of options; remaining args are prompt text
  -v, --version           Print version and exit (before the command only)

Exit codes (run, review):
  0  turn completed        3  turn/goal timed out (--timeout; goal is paused;
  1  turn/command failed      continue a task with run --resume <id>)
                           4  turn interrupted (kill)
                           5  died blocked on an approval (request now void —
                              resume the run or rerun the review with a longer
                              --timeout; run can also use --approval auto)
                           6  broker busy and fallback unavailable (transient; retry)
                           7  goal ended blocked or usage/budget-limited —
                              Codex needs you (steer with --resume, or kill --clear)
                           8  thread held by another Codex process (app or
                              terminal) — wait or close it there (nothing lost)

Goal mode: when a goal is active (goals = true in ~/.codex/config.toml) —
created by Codex mid-turn or by you with run --goal — a run follows the
server's continuation turns until the goal completes, is paused, or gets
blocked: the run IS the goal, not just its first turn.

Exit codes (send, task wait, task result): see 'codex-collab send --help'.

Exit codes (next):
  0  event delivered           3  --timeout elapsed with no event
  10 workspace idle — nothing running, nothing pending

Examples:
  codex-collab run "what does this project do?" -s read-only --content-only
  cat prompt.md | codex-collab run - --content-only
  codex-collab run --resume abc123 "now summarize the key files" --content-only
  codex-collab review -d /path/to/project --content-only
  codex-collab review --mode uncommitted -d /path/to/project --content-only
  codex-collab review "Focus on security issues" --content-only
  codex-collab threads --json
  codex-collab kill abc123
  codex-collab health
`);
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
  "--codex",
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
    if (["send", "peers", "task", "tasks", "messages"].includes(command)) showClaudeHelp();
    else showHelp();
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
