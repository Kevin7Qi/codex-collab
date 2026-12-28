// src/codex-hooks.test.ts — adding codex-collab's hooks to Codex's hooks file, and taking them out
//
// Every case works on a hooks file of its own under a temp dir, and leaves
// the user's own hooks where they were.

import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bunOptions } from "./bun-options";
import { HOOK_CONTEXT_LIMIT, HOOK_TIMEOUT_SEC, RECENT_HOOK_RUN_MS, codexHooksInSync, forgetHookRuns, hookCommand, hooksAfterOurs, hooksRunIn, installCodexHooks, isOurHandler, lastHookRun, noteHookRan, removeCodexHooks, restoreCodexHooks, snapshotCodexHooks, stableCliPath } from "./codex-hooks";

const ROOT = mkdtempSync(join(tmpdir(), "codex-collab-hooks-"));
let n = 0;
const fresh = () => {
  const dir = join(ROOT, `c-${++n}`);
  mkdirSync(dir, { recursive: true });
  return join(dir, "hooks.json");
};
const COMMAND = hookCommand("/opt/bun", "/home/u/.local/bin/codex-collab", "linux");
const read = (path: string) => JSON.parse(readFileSync(path, "utf-8"));
const userHook = { hooks: [{ type: "command", command: "notify-me" }] };

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe("codex-collab's hooks in Codex's hooks file", () => {
  test("the command runs Bun and this CLI by absolute path, quoted", () => {
    expect(COMMAND).toBe("'/opt/bun' --no-env-file --config=/dev/null --tsconfig-override=/dev/null '/home/u/.local/bin/codex-collab' hook");
    expect(hookCommand("/opt/bun", "/it's here/cli.ts", "linux")).toBe("'/opt/bun' --no-env-file --config=/dev/null --tsconfig-override=/dev/null '/it'\\''s here/cli.ts' hook");
    expect(isOurHandler({ command: COMMAND })).toBe(true);
    // As they were before they had Bun's options: ours, to be replaced.
    expect(isOurHandler({ command: "'/opt/bun' --no-env-file --config=/dev/null '/home/u/.local/bin/codex-collab' hook" }, "other")).toBe(true);
    expect(isOurHandler({ command: "'/opt/bun' '/home/u/.local/bin/codex-collab' hook" }, "other")).toBe(true);
    expect(isOurHandler({ command: hookCommand("/opt/bun", "/home/u/src/codex-collab/src/cli.ts") })).toBe(true);
    expect(isOurHandler({ command: "notify-me" })).toBe(false);
    expect(isOurHandler({ command: "'/x/codex-collab' hook --other" })).toBe(false);
    // A hook of the user's own that happens to look alike is theirs.
    expect(isOurHandler({ command: "bun ~/proj/src/cli.ts hook" })).toBe(false);
    expect(isOurHandler({ command: "'/opt/bun' '/home/u/proj/tool.ts' hook" })).toBe(false);
    // Another project's `cli.ts hook`, quoted just as ours, is not ours —
    // unless it is the very command this install writes.
    const other = "'/opt/bun' '/home/u/other-project/src/cli.ts' hook";
    expect(isOurHandler({ command: other })).toBe(false);
    expect(isOurHandler({ command: other }, other)).toBe(true);
  });

  test("Windows hooks invoke Bun without PowerShell and recognize prior installs", () => {
    const command = hookCommand("C:\\Program Files\\Bun\\bun.exe", "C:\\my repo\\codex-collab\\src\\cli.ts", "win32");
    expect(command).toEndWith('\\System32\\cmd.exe /d /c echo --% >nul & "C:\\Program Files\\Bun\\bun.exe" --no-env-file "' + bunOptions("win32").slice(1).join('" "') + '" "C:\\my repo\\codex-collab\\src\\cli.ts" hook');
    expect(isOurHandler({ command }, COMMAND)).toBe(true);
    expect(isOurHandler({ command: '"C:\\Program Files\\Bun\\bun.exe" "C:\\my repo\\codex-collab\\src\\cli.ts" hook' }, COMMAND)).toBe(true);
    expect(isOurHandler({ command: '"C:\\bun.exe" "C:\\other\\src\\cli.ts" hook' }, COMMAND)).toBe(false);

    const path = fresh();
    const old = '"C:\\Bun’s\\bun.exe" "C:\\other repo\\src\\cli.ts" hook';
    const upgraded = hookCommand("C:\\Bun’s\\bun.exe", "C:\\other repo\\src\\cli.ts", "win32");
    installCodexHooks(old, path);
    expect(codexHooksInSync(upgraded, path)).toBe(false);
    installCodexHooks(upgraded, path);
    expect(codexHooksInSync(upgraded, path)).toBe(true);
    expect(readFileSync(path, "utf-8")).not.toContain(old);
  });

  test.skipIf(process.platform !== "win32")("the Windows hook receives stdin and returns stdout from cmd and PowerShell", () => {
    const dir = dirname(fresh());
    const file = join(dir, "hook fixture's ‘curly’‚‛ & ^ ($name) `n script.ts");
    const bun = join(dir, "Bun’s bun.exe");
    copyFileSync(process.execPath, bun);
    writeFileSync(file, 'console.log(await Bun.stdin.text());');
    const command = hookCommand(bun, file);
    for (const [shell, args, windowsVerbatimArguments] of [
      ["cmd.exe", ["/d", "/s", "/c", `"${command}"`], true],
      ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], false],
    ] as const) {
      const child = spawnSync(shell, args, { input: "fixture hook JSON", encoding: "utf-8", timeout: 20_000, windowsVerbatimArguments, windowsHide: true });
      // Bun before 1.4.3 has this to say about the empty tsconfig we give it.
      // Codex reads a hook's stderr only when it exits with 2.
      expect(child.stderr.replace(/^Internal error: directory mismatch for directory "[^"\n]*no-tsconfig\.json", fd [^\n]*\r?\n/, "")).toBe("");
      expect(child.status).toBe(0);
      expect(child.stdout.trim()).toBe("fixture hook JSON");
    }
  }, 45_000);

  test.skipIf(process.platform !== "win32")("hook status and removal work from a path that cannot install hooks", () => {
    const path = fresh();
    const script = process.argv[1];
    process.argv[1] = "C:\\with%expansion!\\codex-collab";
    try {
      expect(() => hookCommand()).toThrow("expansion characters");
      expect(codexHooksInSync(undefined, path)).toBeNull();
      installCodexHooks(COMMAND, path);
      expect(codexHooksInSync(undefined, path)).toBe(false);
      expect(removeCodexHooks(path)).toBe(true);
    } finally {
      process.argv[1] = script;
    }
  });

  test("hooks reach the CLI by the installer's link when it leads to this CLI, so that a checkout moving changes nothing", () => {
    if (process.platform === "win32") return;
    const dir = join(ROOT, `links-${++n}`);
    mkdirSync(dir, { recursive: true });
    const cli = join(dir, "cli.ts");
    const other = join(dir, "other.ts");
    writeFileSync(cli, "");
    writeFileSync(other, "");
    const link = join(dir, "codex-collab");
    symlinkSync(cli, link);
    const elsewhere = join(dir, "elsewhere");
    symlinkSync(other, elsewhere);
    const dangling = join(dir, "dangling");
    symlinkSync(join(dir, "gone.ts"), dangling);
    expect(stableCliPath(cli, [link])).toBe(link);
    // The second place is looked at when the first is no use.
    expect(stableCliPath(cli, [null, dangling, elsewhere, link])).toBe(link);
    // A link leading to another install is not this one, and none is none.
    expect(stableCliPath(cli, [elsewhere])).toBe(cli);
    expect(stableCliPath(cli, [])).toBe(cli);
    expect(stableCliPath(join(dir, "missing.ts"), [link])).toBe(join(dir, "missing.ts"));
    // A hook written through the link is ours, wherever the link leads.
    expect(isOurHandler({ command: hookCommand("/opt/bun", link) }, "other")).toBe(true);
  });

  test("into no file: one hook for each of the three events, with a timeout, and room for a message on the two that add context", () => {
    const path = fresh();
    expect(codexHooksInSync(COMMAND, path)).toBeNull();
    installCodexHooks(COMMAND, path);
    const doc = read(path);
    expect(Object.keys(doc.hooks).sort()).toEqual(["PostToolUse", "Stop", "UserPromptSubmit"]);
    expect(doc.hooks.PostToolUse).toEqual([{ hooks: [{ type: "command", command: COMMAND, timeout: HOOK_TIMEOUT_SEC, additionalContextLimit: HOOK_CONTEXT_LIMIT }] }]);
    expect(doc.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: COMMAND, timeout: HOOK_TIMEOUT_SEC }] }]);
    expect(codexHooksInSync(COMMAND, path)).toBe(true);
    if (process.platform !== "win32") expect((Bun.file(path).size)).toBeGreaterThan(0);
  });

  test("beside the user's own hooks: ours go after theirs, written again without doubling, and only ours come out", () => {
    const path = fresh();
    const theirs = { model: "kept", hooks: { Stop: [userHook], PreToolUse: [userHook] } };
    writeFileSync(path, JSON.stringify(theirs));
    installCodexHooks(COMMAND, path);
    installCodexHooks(COMMAND, path);
    const doc = read(path);
    expect(doc.model).toBe("kept");
    expect(doc.hooks.PreToolUse).toEqual([userHook]);
    // Theirs keeps its place, which is what Codex keys its trust by.
    expect(doc.hooks.Stop[0]).toEqual(userHook);
    expect(doc.hooks.Stop).toHaveLength(2);
    expect(doc.hooks.PostToolUse).toHaveLength(1);
    expect(removeCodexHooks(path)).toBe(true);
    expect(read(path)).toEqual(theirs);
    expect(removeCodexHooks(path)).toBe(false);
  });

  test("written again, ours stay where they were: a hook of the user's after them keeps its place, and with it Codex's trust", () => {
    const path = fresh();
    const later = { hooks: [{ type: "command", command: "after-ours" }] };
    installCodexHooks(hookCommand("/old/bun", "/home/u/.local/bin/codex-collab"), path);
    const doc = read(path);
    doc.hooks.Stop = [userHook, ...doc.hooks.Stop, later];
    writeFileSync(path, JSON.stringify(doc));
    installCodexHooks(COMMAND, path);
    const stop = read(path).hooks.Stop;
    expect(stop).toHaveLength(3);
    expect(stop[0]).toEqual(userHook);
    expect(stop[1].hooks[0].command).toBe(COMMAND);
    expect(stop[2]).toEqual(later);
  });

  test("a hooks file that is a link stays a link, and the file it points to is the one changed", () => {
    if (process.platform === "win32") return;
    const real = fresh();
    writeFileSync(real, JSON.stringify({ hooks: { Stop: [userHook] } }));
    const path = join(ROOT, `c-${++n}`, "hooks.json");
    mkdirSync(join(path, ".."), { recursive: true });
    symlinkSync(real, path);
    installCodexHooks(COMMAND, path);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(read(real).hooks.Stop).toHaveLength(2);
    expect(removeCodexHooks(path)).toBe(true);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(read(real)).toEqual({ hooks: { Stop: [userHook] } });
  });

  test("a snapshot puts the file back as it was, byte for byte, or removes one there was none of", () => {
    const path = fresh();
    const text = '{ "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "notify-me" } ] } ] } }\n';
    writeFileSync(path, text);
    const snap = snapshotCodexHooks(path);
    installCodexHooks(COMMAND, path);
    restoreCodexHooks(snap, path);
    expect(readFileSync(path, "utf-8")).toBe(text);
    const none = fresh();
    const empty = snapshotCodexHooks(none);
    installCodexHooks(COMMAND, none);
    restoreCodexHooks(empty, none);
    expect(existsSync(none)).toBe(false);
  });

  test("a hook of another project that looks like ours is neither replaced nor removed", () => {
    const path = fresh();
    const theirs = { hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "'/opt/bun' '/home/u/other-project/src/cli.ts' hook" }] }] } };
    writeFileSync(path, JSON.stringify(theirs));
    installCodexHooks(COMMAND, path);
    expect(read(path).hooks.PostToolUse).toHaveLength(2);
    expect(read(path).hooks.PostToolUse[0]).toEqual(theirs.hooks.PostToolUse[0]);
    expect(removeCodexHooks(path, COMMAND)).toBe(true);
    expect(read(path)).toEqual(theirs);
  });

  test("a group the user shares with ours keeps their handler", () => {
    const path = fresh();
    writeFileSync(path, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-me" }, { type: "command", command: COMMAND }] }] } }));
    expect(removeCodexHooks(path)).toBe(true);
    expect(read(path)).toEqual({ hooks: { Stop: [userHook] } });
  });

  test("taking ours out of a file that held nothing else removes the file", () => {
    const path = fresh();
    installCodexHooks(COMMAND, path);
    expect(removeCodexHooks(path)).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(removeCodexHooks(path)).toBe(false);
  });

  test("hooks written by another install, or one missing, are out of date", () => {
    const path = fresh();
    installCodexHooks(hookCommand("/old/bun", "/home/u/.local/bin/codex-collab"), path);
    expect(codexHooksInSync(COMMAND, path)).toBe(false);
    const doc = read(path);
    delete doc.hooks.Stop;
    writeFileSync(path, JSON.stringify(doc));
    expect(codexHooksInSync(hookCommand("/old/bun", "/home/u/.local/bin/codex-collab"), path)).toBe(false);
    installCodexHooks(COMMAND, path);
    expect(codexHooksInSync(COMMAND, path)).toBe(true);
  });

  test("a file that is not a hooks file is reported and never written over", () => {
    for (const text of ["{ not json", "[]", JSON.stringify({ hooks: [] })]) {
      const path = fresh();
      writeFileSync(path, text);
      expect(() => installCodexHooks(COMMAND, path)).toThrow("codex-collab leaves it as it is");
      expect(() => removeCodexHooks(path)).toThrow("codex-collab leaves it as it is");
      expect(readFileSync(path, "utf-8")).toBe(text);
      expect(codexHooksInSync(COMMAND, path)).toBe(false);
    }
  });
});

test("taking our hooks out names the events where the user's own hooks came after ours, which move up and lose Codex's trust", () => {
  const path = fresh();
  writeFileSync(path, JSON.stringify({ hooks: { Stop: [userHook] } }));
  installCodexHooks(COMMAND, path);
  expect(hooksAfterOurs(path, COMMAND)).toEqual([]);
  // The user adds one of their own after ours.
  const doc = read(path);
  doc.hooks.PostToolUse.push({ hooks: [{ type: "command", command: "lint-after" }] });
  writeFileSync(path, JSON.stringify(doc));
  expect(hooksAfterOurs(path, COMMAND)).toEqual(["PostToolUse"]);
});

describe("whether Codex runs the hooks in a thread", () => {
  const THREAD = "01a0985a-445b-7ee2-85b5-52e2b36a6ba4";
  const OTHER = "01a0985a-445b-7ee2-85b5-00000000abcd";
  /** A runs dir, and Codex's hooks file with ours in it. */
  const setup = () => {
    const dir = join(ROOT, `r-${++n}`);
    const opts = { runsDir: join(dir, "hook-runs"), hooksPath: join(dir, "hooks.json"), enabled: true };
    mkdirSync(dir, { recursive: true });
    installCodexHooks(COMMAND, opts.hooksPath);
    return opts;
  };
  type Opts = ReturnType<typeof setup>;
  /** Codex ran the hook in the thread (at `at`). */
  const ran = (thread: string, opts: Opts, at?: Date) => noteHookRan(thread, opts.runsDir, at, opts.hooksPath);
  /** The hooks file edited, as the user might by hand. */
  const edit = (opts: Opts, change: (doc: any) => void) => {
    const doc = read(opts.hooksPath);
    change(doc);
    writeFileSync(opts.hooksPath, JSON.stringify(doc, null, 2));
  };

  test("only where the hook ran with ours where and what they are now: Codex asks to trust one of ours that moved or changed again, until it runs again", () => {
    const opts = setup();
    expect(hooksRunIn(THREAD, opts)).toBe(false);
    ran(THREAD, opts);
    expect(hooksRunIn(THREAD, opts)).toBe(true);
    // Another thread's run says nothing of this one.
    expect(hooksRunIn(OTHER, opts)).toBe(false);
    // Edits that leave ours alone change nothing: Codex's trust in each of
    // ours rests on its place and its own definition only.
    const later = new Date(Date.now() + 5000);
    utimesSync(opts.hooksPath, later, later);
    edit(opts, (doc) => {
      doc.hooks.PostToolUse.push({ hooks: [{ type: "command", command: "lint-after" }] });
      doc.hooks.PostToolUse[0].hooks.push({ type: "command", command: "also-after" });
      doc.hooks.SessionStart = [{ hooks: [{ type: "command", command: "hello" }] }];
      doc.hooks.Stop[0].hooks[0] = Object.fromEntries(Object.entries(doc.hooks.Stop[0].hooks[0]).reverse());
    });
    expect(hooksRunIn(THREAD, opts)).toBe(true);
    // A hook of the user's put before one of ours moves it.
    edit(opts, (doc) => { doc.hooks.Stop.unshift({ hooks: [{ type: "command", command: "first" }] }); });
    expect(hooksRunIn(THREAD, opts)).toBe(false);
    ran(THREAD, opts);
    expect(hooksRunIn(THREAD, opts)).toBe(true);
    // One of ours changed, or the matcher of its group.
    edit(opts, (doc) => { doc.hooks.UserPromptSubmit[0].hooks[0].timeout = 30; });
    expect(hooksRunIn(THREAD, opts)).toBe(false);
    ran(THREAD, opts);
    edit(opts, (doc) => { doc.hooks.PostToolUse[0].matcher = "Bash"; });
    expect(hooksRunIn(THREAD, opts)).toBe(false);
  });

  test("forgetting the runs noted leaves no thread with hooks until the hook runs there again", () => {
    const opts = setup();
    ran(THREAD, opts);
    ran(OTHER, opts);
    forgetHookRuns(opts.runsDir);
    expect(hooksRunIn(THREAD, opts) || hooksRunIn(OTHER, opts)).toBe(false);
    expect(lastHookRun(opts)).toBeNull();
    ran(THREAD, opts);
    expect(hooksRunIn(THREAD, opts)).toBe(true);
  });

  test("Codex rewriting its own config leaves a thread as it was: an idle one, where the hook cannot run, stays one with hooks", () => {
    const opts = setup();
    ran(THREAD, opts, new Date(Date.now() - 30_000));
    const home = join(dirname(opts.hooksPath), "codex-home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.toml"), "model = \"m\"\n");
    const was = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      expect(hooksRunIn(THREAD, opts)).toBe(true);
      expect(lastHookRun(opts)?.current).toBe(true);
    } finally {
      if (was === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = was;
    }
  });

  test("asked with a window, only where the hook ran within it: hooks Codex stopped running show nowhere else", () => {
    const opts = setup();
    ran(THREAD, opts, new Date(Date.now() - 2 * 3600_000));
    expect(hooksRunIn(THREAD, opts)).toBe(true);
    expect(hooksRunIn(THREAD, { ...opts, within: RECENT_HOOK_RUN_MS })).toBe(false);
    ran(THREAD, opts);
    expect(hooksRunIn(THREAD, { ...opts, within: RECENT_HOOK_RUN_MS })).toBe(true);
    expect(hooksRunIn(THREAD, { ...opts, within: RECENT_HOOK_RUN_MS, now: Date.now() + RECENT_HOOK_RUN_MS + 1000 })).toBe(false);
  });

  test("hooks turned off, ours taken out, or a hooks file gone, run nowhere, whatever ran before", () => {
    const opts = setup();
    ran(THREAD, opts);
    expect(hooksRunIn(THREAD, { ...opts, enabled: false })).toBe(false);
    writeFileSync(opts.hooksPath, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }] } }));
    expect(hooksRunIn(THREAD, opts)).toBe(false);
    // `config codex-hook off` removes the file when ours were all it held.
    rmSync(opts.hooksPath);
    expect(hooksRunIn(THREAD, opts)).toBe(false);
  });

  test("an id that is not a thread's is never one", () => {
    const opts = setup();
    ran(THREAD, opts);
    ran("../escape", opts);
    expect(readdirSync(opts.runsDir)).toEqual([THREAD]);
    expect(hooksRunIn("../escape", opts)).toBe(false);
  });

  test("a thread's first note clears notes of threads the hook has not run in for a week; later ones only touch their own", () => {
    const opts = setup();
    const stale = "01a0985a-445b-7ee2-85b5-0000000000aa";
    const recent = "01a0985a-445b-7ee2-85b5-0000000000bb";
    ran(stale, opts, new Date(Date.now() - 8 * 24 * 3600 * 1000));
    ran(recent, opts, new Date(Date.now() - 6 * 24 * 3600 * 1000));
    ran(THREAD, opts);
    expect(readdirSync(opts.runsDir).sort()).toEqual([THREAD, recent].sort());
  });

  test("the last run anywhere, and whether it still says the hooks run", () => {
    const opts = setup();
    expect(lastHookRun(opts)).toBeNull();
    const at = new Date(Date.now() - 5000);
    ran(OTHER, opts, new Date(Date.now() - 20_000));
    ran(THREAD, opts, at);
    expect(lastHookRun(opts)).toEqual({ at: at.getTime(), current: true });
    edit(opts, (doc) => { doc.hooks.Stop.unshift({ hooks: [{ type: "command", command: "first" }] }); });
    expect(lastHookRun(opts)).toEqual({ at: at.getTime(), current: false });
  });
});
