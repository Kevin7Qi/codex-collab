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
| `send` | `send` auto-spawns a Claude session, replies over the per-thread channel, and replays the reply from `messages`. |
| `claude-sessions` | Named fresh session, duplicate-name refusal, model/effort restart, request history and model, peer listing/stop, and resumption by task ID. |
| `delivery` | File and stdin input, no-wait send, task status/list/timeout/result, thread-scoped mailbox lookup, and address retention while a task runs followed by expiry and reopening. |
| `claude-trust` | No-spawn refusal, untrusted-folder refusal, and explicitly opting in to copy trust from the isolated Codex profile. |
| `delivery-settings` | Installing and removing the Codex rule and hooks, and persisting the wake setting. |
| `peer` | Claude's `ListAgents` finds the workspace broker, its `SendMessage` starts a Codex turn, and `collab.consult` reaches Claude and returns an answer before the final reply. |
| `peer-default` | The same round trip without naming a Codex model. With `--install`, it requires the pinned CLI to use Responses Lite code mode. Without `--install`, it also accepts a direct consult call when the CLI does not advertise `additional_tools`. |
| `peer-topics` | Claude sends to two named topics via the workspace broker. The fake model checks model/effort headers, topic isolation, and continued history. |
| `failures` | A mid-stream model error fails the run; delaying a response triggers the CLI's timeout. |
| `held` | A separate app-server holding a thread prevents resume with exit code 8. |
| `contract` | Runs the live `item/tool/call` contract against the fixture, asserting the real callback and returned answer. |
| `admin` | Config persistence, validation and unset; model/template/version/help output; private server health and strict shared-without-daemon diagnostic in a workspace with no broker. |
| `pruning` | Archive and permanent deletion where supported, preserving local state if the server has no delete method; clean removes stale, not current, artifacts. |
| `update-release` | Local release check, skip and download refusal; on Unix also extract a fixture tarball and dispatch its inert installer without changing a real installation. |
| `app-server-protocol` | **Scripted JSON-RPC, not the real Codex server.** Exercises a rejected turn, goal continuation and budget limit (exit 7), goal clear, approval and decline decisions, blocked-approval timeout (exit 5), and Guardian denial listing/override. |
| `install-state` | Skill render and sync preview/apply, uninstall preview and record preservation, and explicit purge, all under the disposable HOME. |

These are opt-in and do not run under `bun test` or `bun run test:ci`. The Claude messaging scenarios are skipped on Windows. The peer scenarios may normalize Linux process start times **only** in their isolated synthetic entries for checkouts that still write `ps` timestamps. The `peer` scenario pins `gpt-5.4` to cover direct function tools; with Responses Lite, Codex instead advertises `functions.exec` in an `additional_tools` input item and exposes `collab__consult` to that tool. The `SendMessage` rule leaves automatic spawning in `auto`; it covers this one scripted action, not the classifier.

## Coverage limits

- No real sign-in, account entitlement, Remote Control bridge, provider compatibility, or live GitHub release/build is verified. The update success fixture runs an inert shell installer, not a production installer. It does not test the PowerShell install path.
- The scripted app-server validates codex-collab's handling of goal and approval events. It does not establish how Codex decides to continue a real goal, spend a real token budget, classify commands, or make a Guardian decision. A genuinely blocked Claude permission prompt is not asserted.
- In the scripted blocked-approval case, the CLI returns exit 5 but can leave an approval request file behind. That is not a pending server turn; the fixture reports the leftover rather than treating file cleanup as covered.
- On pinned Codex 0.172.0, trying `review --resume` against an ephemeral review thread returned `-32600: ephemeral paginated thread/fork requires excludeTurns: true`. The review targets are asserted, not that resume path. On a server without `thread/delete`, the pruning scenario requires the unsupported diagnostic and a usable archive fallback rather than claiming permanent deletion.
- Standard shared-daemon attach and Windows native messaging are tracked by PR #64. The strict no-daemon check does not verify shared-client steering, app/TUI approvals, or wake from a shared owner. Real hook trust and execution, and actual automatic wake, are not asserted by the settings scenario.
- The consult scenarios check the successful round trip, not the ten-minute unanswered deadline or late/unrelated answer isolation. The regular test suite has peer tests for cancellation when its turn ends and answer injection when another client has already settled the tool call.

This harness does not replace the opt-in live contracts or a real-account smoke test.
