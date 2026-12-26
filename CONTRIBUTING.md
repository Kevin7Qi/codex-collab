# Contributing to codex-collab

## Prerequisites

- [Bun](https://bun.sh/) >= 1.3.14
- [Codex CLI](https://github.com/openai/codex) with `app-server` support

## Development Setup

```bash
git clone https://github.com/Kevin7Qi/codex-collab.git
cd codex-collab
bun install
./install.sh --dev    # symlink for live iteration
```

On Windows (PowerShell):

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1 -Dev
```

## Running Tests

```bash
bun test              # run all tests (integration tests are skipped by default)
bun run typecheck     # type checking
bun run test:ci       # typecheck + tests the way CI runs them: no `claude` on PATH (Windows is not emulated)

RUN_INTEGRATION=1 bun test   # include integration tests (requires codex CLI + credentials)
RUN_UPDATE_E2E=1 bun test src/update-e2e.test.ts   # self-update E2E against a local mock release host (POSIX, requires codex CLI)
CODEX_COLLAB_CONTRACTS=1 bun test contracts/   # contract tests against the live codex and claude CLIs (signed in; spends a few trivial model turns)
bun run test:fake-models   # real CLIs against scripted loopback model APIs, no sign-in (see scripts/fake-models/README.md)
```

The contract tests also write probe entries into the real `~/.claude/sessions` and start two background Claude Code sessions in the current folder, which Claude Code must trust; all are removed afterwards.

All tests must pass and type checking must be clean before submitting a PR.

## Code of Conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md) code of conduct.

## Architecture

The codebase is organized into focused modules. These are the main ones:

| File | Purpose |
|------|---------|
| `src/cli.ts` | CLI router, signal handlers |
| `src/client.ts` | JSON-RPC client for Codex app server (spawn, handshake, request routing) |
| `src/commands/` | CLI command handlers (run, review, threads, kill, config, approve) |
| `src/broker.ts` | Shared app-server lifecycle (connection pooling, busy fallback) |
| `src/broker-server.ts` | Detached broker process (multiplexes JSON-RPC between clients and app-server) |
| `src/broker-client.ts` | Socket-based client for connecting to the broker server |
| `src/threads.ts` | Thread index, run ledger, short ID mapping |
| `src/turns.ts` | Turn lifecycle (runTurn, runReview), event wiring |
| `src/events.ts` | Event dispatcher, log writer, output accumulator |
| `src/approvals.ts` | Approval handler abstraction |
| `src/questions.ts` | Questions Codex asks mid-turn (`ask`, `answer`) |
| `src/shared-server.ts` | Attaching to Codex's own shared app-server |
| `src/peer.ts` | Codex as a peer in Claude Code's messaging: what Claude sends to Codex |
| `src/commands/send.ts` | What Codex sends to Claude: a message as a task, its delivery and its reply |
| `src/claude-sessions.ts` | Claude Code sessions: finding live ones, starting, resuming and stopping background ones |
| `src/claude-tasks.ts` | The record of each task Codex handed to Claude |
| `src/claude-channel.ts` | One address per Codex thread, and its mailbox (held by `src/commands/channel.ts`) |
| `src/claude-registry.ts` | Claude Code's session registry, as codex-collab reads and writes it |
| `src/codex-hooks.ts`, `src/codex-wake.ts` | Handing a Codex thread its messages: inside its turns, or by starting one |
| `src/local-ipc.ts` | Unix sockets, and named pipes on Windows |
| `src/types.ts` | Protocol types (JSON-RPC, threads, turns, items, approvals) |
| `src/config.ts` | Configuration constants, workspace resolution |
| `src/process.ts` | Process spawn/lifecycle utilities |
| `src/lock.ts` | Advisory file locks (sync/async, single-winner stale breaking) |
| `src/git.ts` | Git operations (default-branch detection for reviews) |
| `src/skill.ts` | Installed-skill rendering (embedded SKILL.md source), drift detection, unified diff |
| `src/update.ts` | Release checking, update-notice state (`~/.codex-collab/update-check.json`) |

## Releases

`codex-collab update` installs from GitHub releases, so publishing one is what makes a version reachable by self-update:

```bash
# 1. Bump the version
#    edit package.json "version" (e.g. 0.3.0), commit
# 2. Tag and publish — release notes double as the changelog `update` shows users,
#    so write them by hand: short, only what users care about, no PR list
git tag v0.3.0
git push origin main v0.3.0
gh release create v0.3.0 --notes-file notes.md
```

The tag must be `v<version>` matching `package.json` — `update` compares the release tag against the binary's embedded version and downloads the tag's source tarball (built locally by the release's own installer).

## Pull Requests

- Keep PRs focused — small related fixes can ship together
- Run `bun run test:ci` before submitting — it runs `bun run typecheck` and `bun test` with `claude` hidden from PATH, as CI's hosts have it
- Write tests for new functionality
- Follow existing code style and patterns
