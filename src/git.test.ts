import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { buildRegistryEntry, registryProcStart } from "./claude-registry";
import { config } from "./config";
import { getDefaultBranch } from "./git";
import { ASIDE_TIMEOUT_MS } from "./process";

describe("getDefaultBranch", () => {
  test("returns 'main' for this repo", () => {
    // This project uses 'main' as its default branch
    expect(getDefaultBranch(process.cwd())).toBe("main");
  });

  test("returns a non-empty string", () => {
    const branch = getDefaultBranch(process.cwd());
    expect(branch.length).toBeGreaterThan(0);
  });

  test("preserves slashes in default branch names like release/2026", () => {
    // symbolic-ref returns the full refname; splitting on "/" and taking the
    // last segment loses everything before the slash for branches whose
    // names contain "/". Real users have release/<year>, hotfix/<id>,
    // feature/<topic> conventions — review would otherwise compare against
    // "2026" instead of "release/2026".
    const tmp = join(process.env.TMPDIR ?? "/tmp", `git-test-slashy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(tmp, { recursive: true });
    try {
      spawnSync("git", ["init", "-q", tmp], { windowsHide: true });
      // Stage a symbolic-ref file directly so we don't need a populated
      // remote tracking branch — getDefaultBranch only inspects the ref.
      const refDir = join(tmp, ".git", "refs", "remotes", "origin");
      mkdirSync(refDir, { recursive: true });
      writeFileSync(join(refDir, "HEAD"), "ref: refs/remotes/origin/release/2026\n");
      expect(getDefaultBranch(tmp)).toBe("release/2026");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === "win32")("a program slower than its limit", () => {
  // Its answer is missing, and is not guessed: each of these guesses was once made.
  const ask = (program: "git" | "claude", code: string, limitMs: number) => {
    const dir = mkdtempSync(join(tmpdir(), "cc-slow-"));
    try {
      const real = Bun.which(program);
      writeFileSync(join(dir, program), `#!/bin/sh\nsleep 1\n${program === "git" ? `exec "${real}" "$@"` : 'echo "2.1.355 (Claude Code)"'}\n`, { mode: 0o755 });
      const r = spawnSync(process.execPath, ["-e", code], {
        cwd: import.meta.dir, encoding: "utf-8", windowsHide: true,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CODEX_COLLAB_ANSWER_TIMEOUT_MS: String(limitMs) },
      });
      return r.stdout + r.stderr;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const from = (file: string, name: string) => `const { ${name} } = await import(${JSON.stringify(join(import.meta.dir, file))});`;

  test("git: the workspace and the default branch are errors, and right once it answers", () => {
    const workspace = `${from("config.ts", "resolveWorkspaceDir")} console.log(resolveWorkspaceDir(process.cwd()));`;
    expect(ask("git", workspace, 100)).toContain("it is not known which workspace this is");
    expect(ask("git", workspace, 20_000).trim()).toBe(realpathSync(join(import.meta.dir, "..")));
    const branch = `${from("git.ts", "getDefaultBranch")} console.log(getDefaultBranch(process.cwd()));`;
    expect(ask("git", branch, 100)).toContain("name the branch to review against with --base");
  }, 30_000);

  test("git: another session's folder where it hangs does not keep the sessions from being listed", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cc-slow-")));
    try {
      for (const d of ["bin", "registry", "hangs", "state"]) mkdirSync(join(dir, d));
      writeFileSync(join(dir, "bin", "git"), `#!/bin/sh\ncase "$(pwd -P)" in */hangs) echo asked >> ${join(dir, "asked")}; sleep 1;; esac\nexec "${Bun.which("git")}" "$@"\n`, { mode: 0o755 });
      writeFileSync(join(dir, "registry", `${process.pid}.json`), JSON.stringify(buildRegistryEntry({
        pid: process.pid, cwd: join(dir, "hangs"), name: "elsewhere", socketPath: join(dir, "s.sock"),
        version: "2.1.355", procStart: registryProcStart(process.pid), sessionId: "00000000-0000-4000-8000-000000000001",
      })));
      const list = (all: boolean) => {
        const r = spawnSync(process.execPath, ["-e", `${from("claude-sessions.ts", "listClaudeSessions")} const list = () => listClaudeSessions({ cwd: ${JSON.stringify(import.meta.dir)}, all: ${all}, stateDir: ${JSON.stringify(join(dir, "state"))} }); await list(); console.log(JSON.stringify((await list()).map((s) => s.name)));`], {
          encoding: "utf-8", windowsHide: true,
          env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, CODEX_COLLAB_SESSIONS_DIR: join(dir, "registry"), CODEX_COLLAB_ANSWER_TIMEOUT_MS: "500" },
        });
        return (r.stdout + r.stderr).trim();
      };
      expect(list(true)).toBe('["elsewhere"]');
      expect(list(false)).toBe("[]");
      // Twice in each of two commands, and waited for once in each.
      expect(readFileSync(join(dir, "asked"), "utf-8")).toBe("asked\nasked\n");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);

  test("claude: messaging stays on, and a broker still starts in time", () => {
    const messaging = `${from("peer.ts", "messagingSupported")} console.log(JSON.stringify(messagingSupported()));`;
    expect(JSON.parse(ask("claude", messaging, 100))).toEqual({ ok: true, reason: expect.stringContaining("did not answer 'claude --version' within 0.1 s") });
    // The broker asks before it listens, and its app-server has to start too.
    expect(ASIDE_TIMEOUT_MS).toBeLessThanOrEqual(config.brokerReadyTimeout / 3);
    expect(ask("claude", messaging, 20_000).trim()).toBe('{"ok":true,"reason":""}');
  }, 30_000);
});
