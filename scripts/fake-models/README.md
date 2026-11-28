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
| `broker` | Two broker clients can run different threads concurrently; competing for the same thread returns `-32001`. |
| `send` | `send` auto-spawns a Claude session, replies over the per-thread channel, and replays the reply from `messages`. |
| `restart` | Changing model and effort stops and resumes an idle Claude session. Logs the old and new job IDs, PIDs and conversation IDs; verifies the first prompt arrives in the resumed model request's history, without requiring job IDs to stay the same. |
| `peer` | Claude's `ListAgents` finds the workspace broker, its `SendMessage` starts a Codex turn, and `collab.consult` reaches Claude and returns an answer before the final reply. |
| `peer-default` | The same round trip without naming a Codex model. With `--install`, it requires the pinned CLI to use Responses Lite code mode. Without `--install`, it also accepts a direct consult call when the CLI does not advertise `additional_tools`. |
| `failures` | A mid-stream model error fails the run; delaying a response triggers the CLI's timeout. |
| `held` | A separate app-server holding a thread prevents resume with exit code 8. |
| `contract` | Runs the live `item/tool/call` contract against the fixture, asserting the real callback and returned answer. |

These are opt-in and do not run under `bun test` or `bun run test:ci`. The Claude messaging scenarios are skipped on Windows. The peer scenarios may normalize Linux process start times **only** in their isolated synthetic entries for checkouts that still write `ps` timestamps. The `peer` scenario pins `gpt-5.4` to cover direct function tools; with Responses Lite, Codex instead advertises `functions.exec` in an `additional_tools` input item and exposes `collab__consult` to that tool. The `SendMessage` rule leaves automatic spawning in `auto`; it covers this one scripted action, not the classifier.

The tests verify collaboration plumbing and error propagation, not real sign-in, model judgment, account-specific feature gates, Remote Control, or provider compatibility. This harness does not replace the opt-in live contracts or a real-account smoke test.

## Timing probes

```sh
CODEX_COLLAB_FIXTURE_DELAYS='{"FIXTURE_RESTART_NEXT":300}' bun run test:fake-models restart --install --repeat 3 --keep
bun scripts/race-sweep.ts --repeat 3
bun scripts/race-sweep.ts restart mark-300 --repeat 10
```

The fake-model runner starts a fresh server and profile per iteration. `CODEX_COLLAB_FIXTURE_DELAYS` delays a response to the latest user input by 0–5000 ms, keyed by a `FIXTURE_` marker. An exact marker wins; a marker prefix followed by an underscore also matches, so it can cover the restart scenario's nonce suffix.

The focused sweep runs the existing restart and address-idle tests in fresh Bun processes and reports failures and pause hits for each schedule. Baselines have no pauses; injected schedules test specific timing windows, not natural failure rates. Use the **macOS race sweep** manual workflow to measure them on a macOS runner. It doesn't run on pull requests.

The address-idle test enables expiry only after `send --no-wait` confirms delivery. Its sweep covers host scans while a task is running, not expiry while delivery is still pending.

The product pause points are test-only and inert unless `CODEX_COLLAB_TEST_PAUSES` is set to a JSON map of names to integer delays (0–5000 ms). Without it, no timer, blocking wait, trace, or pause-detail construction runs. With it, the named point pauses only the process that reaches it; 0 records a hit without waiting. The focused runner sets `CODEX_COLLAB_TEST_PAUSE_LOG` per iteration and saves test output and JSONL traces under the printed log directory. The fake-model runner can also enable these points; it puts the trace in the disposable profile.

Run `bun run test:fake-models restart-reaper --install --keep` to pause the old reaper after it reads its own record and put the real Claude replacement in the registry before releasing it. This timing probe is opt-in and expects different job IDs. It checks that the old IDs don't resolve to the replacement and that the replacement survives the old reaper's exit.

| Point | Timing boundary |
| --- | --- |
| `reaper.after-record-read` | After the old record is accepted, before looking up the Claude registry entry. |
| `reaper.before-mark-stopped` | After concluding the old process is gone, before writing its stopped record. |
| `send.after-stop-confirm` | After `send` confirms the old process is gone, before it marks and resumes it. |
| `spawn.after-registry-before-record` | After the resumed Claude process is found in the registry, before publishing the replacement record. |
| `receiver.before-running-record` | After delivering to Claude, before the task becomes visible as running. |
| `channel.after-waiting-snapshot` | After the host snapshots waiting threads, before checking open addresses. |
| `channel.before-idle-close` | When the host decides to close an expired address without a waiting task. No hit is expected if waiting tasks protect every address. |
