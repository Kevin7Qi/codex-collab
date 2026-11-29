# Fake-model smoke tests

From the checkout root, with Bun, Git, Node.js, Claude Code, and Codex on PATH:

```sh
bun run test:fake-models
bun run test:fake-models peer --keep
bun run test:fake-models --install
```

`--install` downloads the pinned Claude Code 2.1.332 and Codex 0.172.0 packages into a reusable, versioned cache under `~/.cache/codex-collab/fake-models/`, not globally. Otherwise the harness uses the versions on PATH and prints them. The runner binds to a random port on loopback. Each invocation starts a private workspace and isolated HOME/CODEX_HOME, with dummy API keys and only `SendMessage` explicitly allowed in the disposable Claude profile. On Unix it uses `/tmp` so the broker socket path stays short even if your home or temp path is long. It shuts down its broker and Claude background service afterwards. Failed runs (or `--keep`) retain the directory shown at startup, including `commands.log`, `model.jsonl`, and CLI state; a successful run normally removes it.

| Scenario | What it checks |
| --- | --- |
| `run` | Foreground CLI run returns the scripted response through the real app-server. |
| `detach` | Detached run can be followed through completion, including its output. |
| `lifecycle` | Stdin run, model and reasoning on the Responses wire, resume history, output/progress/peek, and local versus discovered thread lists. |
| `interrupt` | Kill a running turn (exit 4), then resume its thread. |
| `review` | Base, uncommitted, commit and custom targets in a disposable Git workspace; review mode rejects run-only flags. |
| `follow-watch` | A watcher follows two gated detached runs in order; bare `follow` replays the latest. |
| `attention` | Question creation/listing, stdin answer, fail-open ask, and `next` event/timeout/idle exits. The idle case waits for the CLI's 30-second launch grace. |
| `broker` | Two broker clients can run different threads concurrently; competing for the same thread returns `-32001`. |
| `live-progress` | Displays a real Codex turn's output before completion. A competing CLI resume gets exit 6 without reaching the model; the original turn still finishes. |
| `steer` | Two clients on a real Codex app-server listening at an alternate Unix socket. A model override is refused; a plain resume joins the owner's gated turn. The model sees the new input, and the owner observes just the original turn. |
| `send` | `send` auto-spawns a Claude session, replies over the per-thread channel, and replays the reply from `messages`. |
| `claude-sessions` | Named fresh session, duplicate-name refusal, model/effort restart, request history and model, peer listing/stop, and resumption by task ID. |
| `claude-routing` | Unique implicit selection, ambiguous implicit and prefix refusals, explicit name and unique prefix, and live task-ID routing into a busy turn. Rejects restart while busy and leaves a user-owned session on its own settings and PID. |
| `delivery` | File and stdin input, no-wait send, task status/list/timeout/result, thread-scoped mailbox lookup, and address retention while a task runs followed by expiry and reopening. |
| `claude-trust` | No-spawn refusal, untrusted-folder refusal, and explicitly opting in to copy trust from the isolated Codex profile. |
| `delivery-settings` | Installing and removing the Codex rule and hooks, and persisting the wake setting. |
| `hook-wake` | Real Codex executes the installed hook in the disposable profile using its per-invocation hook-trust override. A real Claude reply then wakes the idle private thread; the model sees the reply and the original history. |
| `peer` | Claude's `ListAgents` finds the workspace broker, its `SendMessage` starts a Codex turn, and `collab.consult` reaches Claude and returns an answer before the final reply. |
| `peer-default` | The same round trip without naming a Codex model. With `--install`, it requires the pinned CLI to use Responses Lite code mode. Without `--install`, it also accepts a direct consult call when the CLI does not advertise `additional_tools`. |
| `peer-topics` | Claude sends to two named topics via the workspace broker. The fake model checks model/effort headers, topic isolation, and continued history. |
| `consult-isolation` | Two scripted local Claude message sockets and real Codex. The consult takes the original sender's answer, not the other sender's message. When an unanswered turn times out, a late reply becomes new work on the same thread. |
| `failures` | A mid-stream model error fails the run; delaying a response triggers the CLI's timeout. |
| `held` | A separate app-server holding a thread prevents resume with exit code 8. |
| `contract` | Runs the live `item/tool/call` contract against the fixture, asserting the real callback and returned answer. |
| `admin` | Config persistence, validation and unset; model/template/version/help output; private server health and strict shared-without-daemon diagnostic in a workspace with no broker. |
| `pruning` | Archive and permanent deletion where supported, preserving local state if the server has no delete method; clean removes stale, not current, artifacts. |
| `update-release` | Local release check, skip and download refusal; on Unix also extract a fixture tarball and dispatch its inert installer without changing a real installation. |
| `app-server-protocol` | **Scripted JSON-RPC, not the real Codex server.** Exercises a rejected turn, goal continuation and budget limit (exit 7), goal clear, approval and decline decisions, an unanswered approval, and Guardian denial listing/override. |
| `real-approval` | Real Codex asks for approval of a harmless scripted tool action. No answer is sent; the run times out and exits 5. Reports whether the request JSON remains. |
| `install-state` | Skill render and sync preview/apply, uninstall preview and record preservation, and explicit purge, all under the disposable HOME. |

These are opt-in and do not run under `bun test` or `bun run test:ci`. The Claude messaging scenarios are skipped on Windows. The peer scenarios may normalize Linux process start times **only** in their isolated synthetic entries for checkouts that still write `ps` timestamps. The `peer` scenario pins `gpt-5.4` to cover direct function tools; with Responses Lite, Codex instead advertises `functions.exec` in an `additional_tools` input item and exposes `collab__consult` to that tool. The `SendMessage` rule leaves automatic spawning in `auto`; it covers this one scripted action, not the classifier.

## Coverage limits

- No real sign-in, account entitlement, Remote Control bridge, provider compatibility, or live GitHub release/build is verified. The update success fixture runs an inert shell installer, not a production installer. It does not test the PowerShell install path.
- The scripted app-server validates codex-collab's handling of goal and approval events. It does not establish how Codex decides to continue a real goal, spend a real token budget, classify commands, or make a Guardian decision. A genuinely blocked Claude permission prompt is not asserted.
- After an unanswered approval times out, the CLI can return exit 5 and leave the request JSON behind. This reproduced in 10 of 10 isolated runs on real Codex 0.172.0. The scripted RPC fixture also observed exit 3 when the approval was cancelled before finalization and the request file was removed. The scenarios report these outcomes rather than treating cleanup as covered.
- On pinned Codex 0.172.0, trying `review --resume` against an ephemeral review thread returned `-32600: ephemeral paginated thread/fork requires excludeTurns: true`. The review targets are asserted, not that resume path. On a server without `thread/delete`, the pruning scenario requires the unsupported diagnostic and a usable archive fallback rather than claiming permanent deletion.
- Standard shared-daemon attach and Windows native messaging are tracked by PR #64. Steering checks the real server at a fixture-specific socket, not the daemon's startup or standard socket discovery. App/TUI approvals and wake from a shared owner are not tested, and the private wake scenario does not exercise interactive hook trust.
- Exit 6 is asserted for the current broker's same-thread refusal. The current broker does not advertise itself as globally busy, so these runs do not exercise the legacy busy-handshake fallback to a direct connection.
- The consult isolation scenario lets the peer's turn deadline expire, not the consult's own ten-minute timer. The regular test suite also checks injection when another client settles the tool call first.

This harness does not replace the opt-in live contracts or a real-account smoke test.
