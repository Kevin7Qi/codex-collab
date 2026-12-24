import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, rmSync, utimesSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { findRepositoryRoot } from "./config";
import { getDefaultBranch } from "./git";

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

describe("findRepositoryRoot", () => {
  test("names the folder git names, wherever in it one is", () => {
    const root = mkdtempSync(join(tmpdir(), "cc-root-"));
    // None of the caller's own settings: run from a git hook, GIT_DIR would
    // have these commands commit to the repository the hook runs in.
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))), GIT_CONFIG_GLOBAL: join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
    const git = (cwd: string, ...args: string[]) =>
      spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: join(root, cwd), encoding: "utf-8", windowsHide: true, env });
    const names = ["GIT_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES"];
    const own = names.map((name) => [name, process.env[name]] as const);
    try {
      writeFileSync(join(root, "gitconfig"), "");
      for (const name of names) delete process.env[name];
      for (const d of ["repo/sub/deep", "repo/nested/in", "repo/not-one/.git", "repo/not-one/in", "plain"]) mkdirSync(join(root, d), { recursive: true });
      git("repo", "init", "-q");
      git("repo/nested", "init", "-q");
      git("repo", "commit", "-q", "--allow-empty", "-m", "first");
      expect(git("repo", "worktree", "add", "-q", join(root, "tree")).status).toBe(0);
      mkdirSync(join(root, "tree", "in"));
      for (const d of ["repo", "repo/sub/deep", "repo/nested/in", "repo/not-one/in", "tree/in"]) {
        const asked = git(d, "rev-parse", "--show-toplevel").stdout.trim();
        expect(asked).not.toBe("");
        expect(findRepositoryRoot(join(root, d))).toBe(asked);
      }
      expect(git("plain", "rev-parse", "--show-toplevel").status).not.toBe(0);
      expect(findRepositoryRoot(join(root, "plain"))).toBeNull();
      expect(findRepositoryRoot(join(root, "gone"))).toBeNull();
      // Told to look elsewhere, git does; where, is not ours to work out.
      for (const name of names) {
        process.env[name] = join(root, "plain");
        expect(findRepositoryRoot(join(root, "repo", "sub"))).toBeNull();
        delete process.env[name];
      }
    } finally {
      for (const [name, value] of own) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("a program slower than its limit", () => {
  /** Run `code` in this folder with a stand-in for `program` first on PATH,
   *  in a home of its own. */
  const withStandIn = <T>(program: string, script: string, use: (run: (code: string, limitMs?: number) => string, dir: string) => T, size = 2 * 1024 * 1024): T => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cc-slow-")));
    try {
      mkdirSync(join(dir, ".codex-collab"));
      writeFileSync(join(dir, program), `#!/bin/sh\necho asked >> "${join(dir, "asked")}"\n${script}\nexit\n${"#".repeat(size)}\n`, { mode: 0o755 });
      return use((code, limitMs) => {
        const { CODEX_COLLAB_PEER: _peer, ...env } = process.env;
        const r = spawnSync(process.execPath, ["-e", code], {
          cwd: import.meta.dir, encoding: "utf-8", windowsHide: true,
          env: { ...env, HOME: dir, PATH: `${dir}:${env.PATH}`, ...(limitMs ? { CODEX_COLLAB_ANSWER_TIMEOUT_MS: String(limitMs) } : {}) },
        });
        return (r.stdout + r.stderr).trim();
      }, dir);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const from = (file: string, name: string) => `const { ${name} } = await import(${JSON.stringify(join(import.meta.dir, file))});`;

  test("git: a subfolder's workspace is the repository all the same; the branch to review against is not guessed", () => {
    withStandIn("git", `sleep 1; exec "${Bun.which("git")}" "$@"`, (run) => {
      expect(run(`${from("config.ts", "resolveWorkspaceDir")} console.log(resolveWorkspaceDir(process.cwd()));`, 100)).toBe(realpathSync(join(import.meta.dir, "..")));
      expect(run(`${from("git.ts", "getDefaultBranch")} console.log(getDefaultBranch(process.cwd()));`, 100)).toContain("name the branch to review against with --base");
    });
  }, 30_000);

  const messaging = `${from("peer.ts", "messagingSupported")} console.log(JSON.stringify(messagingSupported()));`;
  const answering = (version: string) => `echo "${version} (Claude Code)"`;
  const asked = (dir: string) => readFileSync(join(dir, "asked"), "utf-8").split("\n").length - 1;

  test("claude: messaging stays on, and no command waits for it again", () => {
    withStandIn("claude", "exec sleep 20", (run, dir) => {
      for (let i = 0; i < 2; i++) expect(JSON.parse(run(messaging, 300))).toEqual({ ok: true, reason: expect.stringContaining("did not answer") });
      expect(asked(dir)).toBe(1);
    });
  }, 30_000);

  test("claude's version is asked for again only when its file changed or a day has passed", () => {
    withStandIn("claude", answering("2.1.355"), (run, dir) => {
      const saved = join(dir, ".codex-collab", "claude-version.json");
      const supported = () => { expect(run(messaging)).toBe('{"ok":true,"reason":""}'); return asked(dir); };
      expect([supported(), supported()]).toEqual([1, 1]);
      utimesSync(join(dir, "claude"), new Date(), new Date(Date.now() + 5000));
      expect([supported(), supported()]).toEqual([2, 2]);
      const day = JSON.parse(readFileSync(saved, "utf-8"));
      writeFileSync(saved, JSON.stringify({ ...day, at: day.at - 24 * 3600_000 }));
      expect([supported(), supported()]).toEqual([3, 3]);
      writeFileSync(saved, "{ not json");
      expect([supported(), supported()]).toEqual([4, 4]);
    });
  }, 30_000);

  test("a claude too old for messaging is asked every time, so that its update shows at once", () => {
    withStandIn("claude", answering("2.0.1"), (run, dir) => {
      for (let i = 0; i < 2; i++) expect(run(messaging)).toContain("Claude Code 2.0.1 is older than");
      expect(asked(dir)).toBe(2);
    });
  }, 30_000);

  test("a small claude is some launcher, which may start another version elsewhere: it is asked every time", () => {
    withStandIn("claude", answering("2.1.355"), (run, dir) => {
      for (let i = 0; i < 2; i++) expect(run(messaging)).toBe('{"ok":true,"reason":""}');
      expect(asked(dir)).toBe(2);
    }, 100);
  }, 30_000);

  test("saving the version never makes codex-collab's folder", () => {
    withStandIn("claude", answering("2.1.355"), (run, dir) => {
      rmSync(join(dir, ".codex-collab"), { recursive: true });
      expect(run(`${messaging} console.log((await import("fs")).existsSync(${JSON.stringify(join(dir, ".codex-collab"))}));`)).toBe('{"ok":true,"reason":""}\nfalse');
    });
  }, 30_000);
});
