// src/help.ts — the help pages: a short index, and one page per group of
// commands (`codex-collab <command> --help`), so a reader pays only for the
// commands they are about to run.

import { config } from "./config";
import { VALID_REVIEW_MODES } from "./commands/shared";

const list = (values: readonly string[]) => values.join(", ");

const INDEX = `Usage: codex-collab <command> [options]
       codex-collab <command> --help   options, exit codes and examples

Hands tasks and reviews to Codex, and lets a Codex session message peer
agent sessions. Threads, questions and tasks belong to a workspace: the git
repository of the directory. Saved defaults ('config') apply to all of them.

Give Codex work (waits for the answer; can take minutes)
  run "prompt"            Start a thread; --resume <id> continues one
                          (<id>: the short ID a run prints and 'threads' lists)
  review                  Read-only code review of this branch

Threads
  threads                 List this workspace's threads
  follow [id]             Live view of a running thread
  output <id>             Full log (--last: the latest answer only)
  progress <id>           Tail of the log
  peek <id>               Recent messages as the server holds them
  kill <id>               Stop a running thread
  delete <id>             Archive a thread and delete its local files
  clean                   Delete old logs and stale mappings

When a thread needs you
  next                    Wait for a question or approval request
  questions [id]          Pending questions
  answer <question> "text"
                          Answer a question ('questions' lists their IDs)
  approve <request>       Approve a request, named by 'next' (decline: refuse)
  ask "question"          Run by Codex mid-turn: ask the collaborator

Peer sessions (run by Codex)
  send [<peer>] "message" Hand a session a task and print its reply
  peers                   Sessions 'send' can reach (peers stop: end one)
  task status|wait|result <task>
                          Follow up on a sent task ('tasks' lists their IDs)
  tasks                   Tasks sent from this workspace
  messages [<message>]    What peer sessions sent this thread

Setup
  peer [status|up]        This workspace's endpoint for peer messages
  config [key] [value]    Saved defaults
  models, templates       What -m and --template accept
  health                  Check the installation
  skill, update, uninstall
                          Maintain the installation

  -d, --dir <path>        Act in this directory's workspace (default: cwd)
  -h, --help              This page, or a command's page
  -v, --version           Print the version (before the command only)
`;

const EXIT_CODES = `Exit codes
  0  turn completed
  1  turn or command failed
  3  turn/goal timed out (--timeout; goal is paused; continue a task with
     run --resume <id>)
  4  turn interrupted (kill)
  5  died blocked on an approval (request now void — resume the run or
     rerun the review with a longer --timeout; run can also use
     --approval auto)
  6  broker busy and fallback unavailable (transient; retry)
  7  goal ended blocked or usage/budget-limited — Codex needs you (steer
     with --resume, or kill --clear)
  8  thread held by another Codex process (app or terminal) — wait or
     close it there (nothing lost)`;

const RUN = `codex-collab run "prompt" [options]
codex-collab run - [options]              Prompt from stdin
codex-collab run --resume <id> "prompt"   Continue a thread; it keeps its
                                          settings unless you pass options

Starts a turn, prints "[codex] Thread <id> started", waits for the turn to
finish and prints the answer.

Options
  -m, --model <model>     Model (default: auto — latest available;
                          'models' lists them)
  -r, --reasoning <lvl>   ${list(config.reasoningEfforts)}
                          (default: auto — highest up to ${config.autoEffortCeiling})
  -s, --sandbox <mode>    ${list(config.sandboxModes)}
                          (default: ${config.defaultSandbox})
  --approval <policy>     ${list(config.approvalModes)}
                          (default: ${config.defaultApprovalPolicy}).
                          never: nobody is asked; Codex works within the
                          sandbox. auto: Codex's Guardian reviewer approves
                          or denies each request, never a human. on-request,
                          on-failure and untrusted ask you: 'next --help'
  --timeout <sec>         Turn timeout (default: ${config.defaultTimeout}). When a goal is
                          active it scopes the WHOLE goal; on expiry the
                          goal is paused, never left running
  --template <name>       Prompt template ('templates' lists them;
                          ~/.codex-collab/templates/ is checked first)
  --goal <objective>      Create the thread's goal before the first turn
                          (replaces the objective on --resume); needs
                          goals = true in ~/.codex/config.toml. With
                          --template collab the objective also notes the
                          ask channel
  --budget <tokens>       Token budget for --goal
  --memory                Let Codex's memory feature learn from threads this
                          run creates (default: they are excluded)
  --detach                Return once the turn is running; then 'follow <id>',
                          'kill <id>', 'output <id> --last'
  --content-only          Print only the answer (no progress lines)
  -d, --dir <path>        Working directory (default: cwd)
  --                      End of options; remaining args are prompt text

Goal mode: when a goal is active — created by Codex mid-turn or by --goal —
a run follows the server's continuation turns until the goal completes, is
paused, or gets blocked: the run IS the goal, not just its first turn.

${EXIT_CODES}

Examples
  codex-collab run "what does this project do?" -s read-only --content-only
  cat prompt.md | codex-collab run - --content-only
  codex-collab run --resume abc123 "now summarize the key files"
`;

const REVIEW = `codex-collab review [options]        This branch against its base
codex-collab review "instructions"   Review as instructed (--mode custom)

Read-only: waits for the review and prints it.

Options
  --mode <mode>           ${list(VALID_REVIEW_MODES)} (default: ${VALID_REVIEW_MODES[0]})
  --ref <hash>            Commit for --mode commit (default: HEAD)
  --base <branch>         Base branch for --mode pr (default: the
                          repository's default branch)
  -m, -r, -d, --timeout, --content-only
                          As for run ('run --help')
  -s and --approval are rejected: a review is read-only and never asks.

${EXIT_CODES}

Examples
  codex-collab review -d /path/to/project --content-only
  codex-collab review --mode uncommitted --content-only
  codex-collab review "Focus on security issues" --content-only
`;

const THREADS = `<id> is a thread's short ID: a run prints it, 'threads' lists them.

  threads                 List this workspace's threads
      --limit <n>           Number shown (--all: no limit)
      --discover            Merge in server-side threads not started here
      --session             Only threads this session has run
      --json                JSON output
  follow [id]             Live view of a running thread; exits on completion.
                          No id: the workspace's active run, or a replay of
                          the most recent one
      -w, --watch           Keep following each new run (Ctrl-C to stop)
  output <id>             Full log for the thread
      --last                Only the latest turn's answer
      --content-only        No progress lines
  progress <id>           Recent activity (tail of the log)
  peek <id>               Recent conversation slice from the server
      --limit <n>           Number of items
      --full                All item types, not only messages
      --json                JSON output
  kill <id>               Stop a running thread. An active goal is paused
                          first (interrupt alone would just respawn a
                          continuation turn)
      --clear               Abandon the goal instead
  delete <id>             Archive the thread (recoverable) and delete its
                          local files
      --purge               Delete it server-side instead, permanently
  clean                   Delete old logs, expired approval, question,
                          task and message records, and stale mappings

  -d, --dir <path>        Working directory (default: cwd)

Examples
  codex-collab threads --json
  codex-collab output abc123 --last
  codex-collab kill abc123
`;

const NEXT = `A running thread can need two things: an answer to a question (Codex asks
with 'ask'; runs started with --template collab are told to), or approval
of an action (only under run --approval on-request, on-failure, untrusted).

  next                    Block until something needs attention, print it in
                          full with the command that responds, exit
      --timeout <sec>       Stop waiting (default: until the workspace is idle)
  questions [id]          List pending questions in this workspace; with an
                          ID, show that question's full text
  answer <id> "text"      Answer a pending question (answer <id> - for stdin)
  approve <id>            Approve a pending request
  decline <id>            Decline a pending request
  approve --guardian [id] Override a Guardian denial (no id: list pending
                          denials); takes effect on the thread's next run
  ask "question"          Run by Codex mid-turn: post a question to the
                          collaborator and wait for the answer. Fails open:
                          on expiry it prints proceed-on-your-judgment
                          guidance and exits 0
      --timeout <sec>       Deadline (default: 600)

  -d, --dir <path>        Working directory (default: cwd)

Exit codes (next)
  0   event delivered
  3   --timeout elapsed with no event
  10  workspace idle — nothing running, nothing pending

Examples
  codex-collab next -d /path/to/project
  codex-collab answer q7f3a2c1 "Dual-write; drop the constraints later"
`;

const CONFIG = `Saved values apply to every workspace; --dir makes no difference here.

  config                  Show the saved values and list the keys
  config <key>            Show one value (and, on stderr, what it accepts)
  config <key> <value>    Set it
  config <key> --unset    Back to the built-in default (--unset alone: all)
  config codex-rule --print
                          Print the Codex exec-policy rule to stdout without
                          enabling or installing it
  models                  List available Codex models
      --claude              The Claude models and efforts a session 'send'
                            starts can run on
  templates               List available prompt templates
`;

const SETUP = `  health                  Check prerequisites
  skill sync [--yes]      Regenerate the installed skill files if stale —
                          Claude's SKILL.md and the Codex-side one — shows
                          the diffs and asks before writing
  skill render --host claude|codex
                          Print the generated SKILL.md to stdout:
                          claude: Claude Code loads it to work with Codex
                          codex: Codex loads it to work with Claude Code
  update                  Check GitHub for a newer release and show its
                          changelog; with consent (prompt or --yes) download,
                          build, and reinstall
      --check               Report only
      --skip                Mute notices for the latest release
  uninstall               Remove codex-collab from this machine: its Codex
                          hooks and rule, both skills and the command, once
                          what it left running is stopped; shows what goes
                          and asks first. Its records in ~/.codex-collab
                          stay unless you say they go too
      --purge               Delete those records as well
  version                 Print version

  --yes                   (skill sync, update, uninstall) Apply without
                          prompting — pass only after the user has
                          explicitly agreed
`;

const PEER = `  peer [status]           Show this workspace's peer — capability, broker,
                          registry entry, socket
  peer up                 Start one

Peer messaging is off entirely under 'config mode cli'. The commands a
Codex session sends with are on 'codex-collab send --help'.
`;

/** `send --help`, and the same for `peers`, `task`, `tasks` and `messages`:
 *  the commands a Codex session works with Claude Code through, on one page —
 *  which session a message reaches above all, since a wrong guess there
 *  lands the message in the user's own session. */
const SEND = `Claude Code sessions, from Codex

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
`;

const PAGES: Record<string, string> = {
  run: RUN,
  review: REVIEW,
  threads: THREADS, follow: THREADS, output: THREADS, progress: THREADS,
  peek: THREADS, kill: THREADS, delete: THREADS, clean: THREADS,
  next: NEXT, questions: NEXT, answer: NEXT, approve: NEXT, decline: NEXT, ask: NEXT,
  config: CONFIG, models: CONFIG, templates: CONFIG,
  health: SETUP, skill: SETUP, update: SETUP, uninstall: SETUP, version: SETUP,
  peer: PEER,
  send: SEND, peers: SEND, task: SEND, tasks: SEND, messages: SEND,
};

/** The commands that have a help page: every public command. */
export const HELP_COMMANDS = Object.keys(PAGES);

/** Print a command's page, or the index when there is none. */
export function showHelp(command?: string): void {
  const page = command === undefined ? undefined : PAGES[command];
  console.log(`codex-collab ${config.clientVersion}${page === SEND ? " — " : "\n\n"}${page ?? INDEX}`);
}
