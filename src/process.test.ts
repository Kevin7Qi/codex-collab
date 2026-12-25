import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { terminateProcessTree, isProcessAlive, isAlive, inspectWindowsProcess, inspectWindowsProcessWith, waitForProcessTreeExit, type WindowsProcessApi } from "./process";
import { spawn } from "child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "fs";
import { join, relative } from "path";
import { tmpdir } from "os";
import ts from "typescript";

const onWindows = process.platform === "win32";
/** A program that runs for a minute. Windows has no `sleep` of its own. */
const [LONG, ...LONG_ARGS] = onWindows ? ["ping", "-n", "60", "127.0.0.1"] : ["sleep", "60"];
// Ending a process tree there is a program of its own (`taskkill`), which
// alone took five seconds on one Windows 10 machine.
setDefaultTimeout(onWindows ? 30_000 : 5000);

// ─── terminateProcessTree ──────────────────────────────────────────────────

describe("terminateProcessTree", () => {
  test("kills a spawned process", async () => {
    const child = spawn(LONG, LONG_ARGS, { stdio: "ignore", windowsHide: true });
    const pid = child.pid!;
    expect(pid).toBeGreaterThan(0);

    terminateProcessTree(pid);

    expect(await waitForProcessTreeExit(pid, 5000)).toBe(true);
    expect(isProcessAlive(pid)).toBe(false);
  });

  test("does not throw for non-existent PID", () => {
    expect(() => terminateProcessTree(99999999)).not.toThrow();
  });

  test("a longer grace lets a SIGTERM handler finish before SIGKILL", async () => {
    // The broker's SIGTERM handler reaps its app-server before exiting. At
    // the default 500ms grace it would be killed mid-reap, stranding the
    // process holding codex's sqlite state — the failure this parameter
    // exists to prevent.
    if (process.platform === "win32") return; // taskkill /F has no grace to tune
    const marker = join(tmpdir(), `grace-test-${process.pid}-${Date.now()}`);
    const child = spawn(
      "bash",
      ["-c", `trap 'sleep 1; echo done > "${marker}"; exit 0' TERM; sleep 30 & wait`],
      { stdio: "ignore", detached: true, windowsHide: true },
    );
    const pid = child.pid!;
    try {
      await new Promise((r) => setTimeout(r, 300)); // let the trap install
      terminateProcessTree(pid, 4000);
      await waitForProcessTreeExit(pid, 6000);
      expect(existsSync(marker)).toBe(true);
    } finally {
      try { process.kill(-pid, "SIGKILL"); } catch {}
      rmSync(marker, { force: true });
    }
  }, 20000);
});

// ─── waitForProcessTreeExit ────────────────────────────────────────────────

describe("waitForProcessTreeExit", () => {
  test("returns true immediately for a PID that is already gone", async () => {
    const started = Date.now();
    expect(await waitForProcessTreeExit(99999999, 2000)).toBe(true);
    // Nothing to wait for, so it must not burn the deadline.
    expect(Date.now() - started).toBeLessThan(500);
  });

  test("returns false when the tree outlives the deadline", async () => {
    const child = spawn(LONG, LONG_ARGS, { stdio: "ignore", detached: true, windowsHide: true });
    const pid = child.pid!;
    try {
      expect(await waitForProcessTreeExit(pid, 200)).toBe(false);
    } finally {
      terminateProcessTree(pid);
    }
  });

  test("returns true once a terminated tree is actually gone", async () => {
    // The point of the helper: terminateProcessTree only SENDS signals, so a
    // caller that respawns on the next line races the dying process. Awaiting
    // this makes "terminated" mean "exited".
    const child = spawn(LONG, LONG_ARGS, { stdio: "ignore", detached: true, windowsHide: true });
    const pid = child.pid!;
    child.unref();

    terminateProcessTree(pid);
    expect(await waitForProcessTreeExit(pid, 3000)).toBe(true);
    expect(isProcessAlive(pid)).toBe(false);
  });

  test("terminating a parent takes its child with it", async () => {
    // The premise the broker fallback rests on, and the one thing that differs
    // by platform: Unix reaches the child through the process group, Windows
    // through `taskkill /T`. Assert the OUTCOME so both mechanisms are covered
    // — this is the only Windows-executed test of that guarantee.
    const pidFile = join(tmpdir(), `child-pid-${process.pid}-${Date.now()}`);
    const parent = spawn(
      "bun",
      ["-e", `const c = Bun.spawn(${JSON.stringify([LONG, ...LONG_ARGS])}, { windowsHide: true }); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setInterval(() => {}, 1000);`],
      { stdio: "ignore", detached: process.platform !== "win32", windowsHide: true },
    );
    const parentPid = parent.pid!;
    try {
      let childPid = 0;
      for (let i = 0; i < 100 && !childPid; i++) {
        if (existsSync(pidFile)) childPid = Number(readFileSync(pidFile, "utf-8").trim());
        if (!childPid) await new Promise((r) => setTimeout(r, 50));
      }
      expect(childPid).toBeGreaterThan(0);

      terminateProcessTree(parentPid, 2000);
      await waitForProcessTreeExit(parentPid, 5000);

      let childAlive = true;
      for (let i = 0; i < 40 && childAlive; i++) {
        childAlive = isProcessAlive(childPid);
        if (childAlive) await new Promise((r) => setTimeout(r, 100));
      }
      expect(childAlive).toBe(false);
    } finally {
      try { process.kill(parentPid, "SIGKILL"); } catch {}
      rmSync(pidFile, { force: true });
    }
  }, 30000);

  test("reports a single terminated process as gone on every platform", async () => {
    // Windows has no process groups, so waitForProcessTreeExit degrades to a
    // one-PID check there. Pin that it still answers correctly — the Unix
    // group probe must not be the only path that works.
    const child = spawn(LONG, LONG_ARGS, { stdio: "ignore", windowsHide: true });
    const pid = child.pid!;
    terminateProcessTree(pid);
    expect(await waitForProcessTreeExit(pid, 5000)).toBe(true);
    expect(isProcessAlive(pid)).toBe(false);
  }, 20000);

  test("waits for a group member that outlives the leader", async () => {
    // The app-server is a group MEMBER, not the leader we hold a PID for.
    // Probing only the leader would report "gone" while the process still
    // holding codex's sqlite state is alive — the exact race being closed.
    if (process.platform === "win32") return; // no process groups
    const leader = spawn(
      "bash",
      ["-c", "sleep 30 & sleep 0.2"],
      { stdio: "ignore", detached: true, windowsHide: true },
    );
    const pgid = leader.pid!;
    try {
      // Leader exits after ~200ms; the backgrounded child keeps the group
      // alive, so a 1s wait must still report the tree as present.
      expect(await waitForProcessTreeExit(pgid, 1000)).toBe(false);
    } finally {
      terminateProcessTree(pgid);
    }
  });
});

// ─── isProcessAlive ────────────────────────────────────────────────────────

describe("isProcessAlive", () => {
  test("returns true for own process", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  test("returns false for non-existent PID", () => {
    expect(isProcessAlive(99999999)).toBe(false);
  });

  test("treats EPERM as alive (PID 1 on Linux as non-root)", () => {
    // PID 1 (init/systemd) is always alive but owned by root.
    // As non-root, kill(1, 0) throws EPERM — should still report alive.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      expect(isProcessAlive(1)).toBe(true);
    }
  });

  test("rejects non-integer, zero, negative, and non-finite PIDs without signaling", () => {
    const kill = spyOn(process, "kill");
    try {
      for (const bad of [1.5, 0, -1, -process.pid, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(isProcessAlive(bad)).toBe(false);
        expect(isAlive(bad)).toBe(false);
      }
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });

  test("inspectWindowsProcessWith uses SYNCHRONIZE + WaitForSingleObject and handles exit-259 / missing times", () => {
    const SYNCHRONIZE = 0x00100000;
    const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    const WAIT_OBJECT_0 = 0;
    const WAIT_TIMEOUT = 0x102;
    const WAIT_FAILED = 0xffffffff;

    const makeApi = (overrides: Partial<WindowsProcessApi> = {}) => {
      let openedAccess = 0;
      let closed = 0;
      let timesCalls = 0;
      const api: WindowsProcessApi = {
        openProcess: (access) => {
          openedAccess = access;
          return 1234;
        },
        waitForSingleObject: () => WAIT_TIMEOUT,
        getProcessTimes: () => {
          timesCalls++;
          return "133800000000000000";
        },
        closeHandle: () => {
          closed++;
        },
        getLastError: () => 0,
        setLastError: () => {},
        ...overrides,
      };
      return { api, getOpenedAccess: () => openedAccess, getClosed: () => closed, getTimesCalls: () => timesCalls };
    };

    // Live process: WAIT_TIMEOUT classifies as live using only creation time (exit time is never inspected).
    {
      const { api, getOpenedAccess, getClosed } = makeApi();
      expect(inspectWindowsProcessWith(4242, api)).toEqual({ state: "live", startTime: "133800000000000000" });
      expect(getOpenedAccess()).toBe(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION);
      expect(getClosed()).toBe(1);
    }

    // Live process whose creation time cannot be read still reports live with null startTime.
    {
      const { api, getClosed } = makeApi({ getProcessTimes: () => null });
      expect(inspectWindowsProcessWith(4242, api)).toEqual({ state: "live", startTime: null });
      expect(getClosed()).toBe(1);
    }

    // Terminated process (including exit code 259 / STILL_ACTIVE with a lingering handle and failed GetProcessTimes):
    // WaitForSingleObject returns WAIT_OBJECT_0 -> dead without relying on exit code or GetProcessTimes.
    {
      const { api, getClosed, getTimesCalls } = makeApi({
        waitForSingleObject: () => WAIT_OBJECT_0,
        getProcessTimes: () => null,
      });
      expect(inspectWindowsProcessWith(4242, api)).toEqual({ state: "dead" });
      expect(getTimesCalls()).toBe(0);
      expect(getClosed()).toBe(1);
    }

    // OpenProcess failures map ERROR_INVALID_PARAMETER to dead and retry with
    // PROCESS_QUERY_LIMITED_INFORMATION alone on ERROR_ACCESS_DENIED.
    {
      const { api, getClosed } = makeApi({ openProcess: () => null, getLastError: () => 87 });
      expect(inspectWindowsProcessWith(4242, api)).toEqual({ state: "dead" });
      expect(getClosed()).toBe(0);
    }
    {
      const seen: number[] = [];
      const { api, getClosed } = makeApi({
        openProcess: (access) => {
          seen.push(access);
          return access === PROCESS_QUERY_LIMITED_INFORMATION ? 5678 : null;
        },
        getLastError: () => 5,
      });
      expect(inspectWindowsProcessWith(4242, api)).toEqual({
        state: "inaccessible",
        startTime: "133800000000000000",
      });
      expect(seen).toEqual([SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION]);
      expect(getClosed()).toBe(1);
    }
    {
      const { api, getClosed } = makeApi({ openProcess: () => null, getLastError: () => 5 });
      expect(inspectWindowsProcessWith(4242, api)).toEqual({ state: "inaccessible" });
      expect(getClosed()).toBe(0);
    }
    {
      let calls = 0;
      const { api, getClosed } = makeApi({
        openProcess: () => null,
        getLastError: () => (++calls === 1 ? 5 : 87),
      });
      expect(inspectWindowsProcessWith(4242, api)).toEqual({ state: "dead" });
      expect(getClosed()).toBe(0);
    }

    // Unexpected WaitForSingleObject failure is treated conservatively as inaccessible.
    {
      const { api, getClosed } = makeApi({ waitForSingleObject: () => WAIT_FAILED });
      expect(inspectWindowsProcessWith(4242, api)).toEqual({ state: "inaccessible" });
      expect(getClosed()).toBe(1);
    }
  });

  test.skipIf(process.platform !== "win32")("uses Win32 OpenProcess instead of process.kill(pid, 0) on Windows", async () => {
    const kill = spyOn(process, "kill");
    try {
      const self = inspectWindowsProcess(process.pid);
      expect(self.state).toBe("live");
      if (self.state === "live") expect(self.startTime).toMatch(/^\d{18}$/);
      expect(isProcessAlive(process.pid)).toBe(true);
      expect(isAlive(process.pid)).toBe(true);
      expect(inspectWindowsProcess(99999999)).toEqual({ state: "dead" });
      expect(inspectWindowsProcess(0)).toEqual({ state: "dead" });
      expect(inspectWindowsProcess(-1)).toEqual({ state: "dead" });
      expect(isProcessAlive(99999999)).toBe(false);
      expect(isAlive(99999999)).toBe(false);

      // An exited process — including one exiting with code 259 (STILL_ACTIVE) while
      // another handle keeps the kernel process object alive — must read as dead.
      const { dlopen, ptr } = require("bun:ffi") as typeof import("bun:ffi");
      const { symbols } = dlopen("kernel32.dll", {
        OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
        GetExitCodeProcess: { args: ["ptr", "ptr"], returns: "i32" },
        CloseHandle: { args: ["ptr"], returns: "i32" },
      });
      const child = spawn(
        process.execPath,
        [
          "-e",
          'const { dlopen } = require("bun:ffi"); const { symbols } = dlopen("kernel32.dll", { ExitProcess: { args: ["u32"], returns: "void" } }); setTimeout(() => symbols.ExitProcess(259), 150);',
        ],
        {
          stdio: "ignore",
          windowsHide: true,
        },
      );
      const pid = child.pid!;
      const lingering = symbols.OpenProcess(0x00101000, 0, pid);
      expect(lingering).toBeTruthy();
      try {
        await new Promise<void>((r) => child.once("exit", () => r()));
        const codeBuf = new Uint32Array(1);
        expect(Boolean(symbols.GetExitCodeProcess(lingering, ptr(codeBuf)))).toBe(true);
        expect(codeBuf[0]).toBe(259);
        expect(inspectWindowsProcess(pid)).toEqual({ state: "dead" });
        expect(isProcessAlive(pid)).toBe(false);
        expect(isAlive(pid)).toBe(false);
      } finally {
        if (lingering) symbols.CloseHandle(lingering);
      }
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
});

describe("escalation reaches a group that outlived its leader", () => {
  test("a descendant ignoring SIGTERM is still SIGKILLed after the grace", async () => {
    // The app-server is a detached group LEADER whose tool subprocesses are
    // members, so "leader exited, group did not" is the normal shape of a
    // stuck tree — and gating escalation on the leader's own liveness strands
    // exactly the descendant the escalation exists to reap.
    if (process.platform === "win32") return; // no process groups
    const pidFile = join(tmpdir(), `grouped-child-${process.pid}-${Date.now()}`);
    // Leader backgrounds a TERM-ignoring child into its own group, records the
    // child's pid, then exits — leaving the group alive without its leader.
    const leader = spawn(
      "bash",
      ["-c", `bun -e 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)' & echo $! > "${pidFile}"; exit 0`],
      { stdio: "ignore", detached: true, windowsHide: true },
    );
    const pgid = leader.pid!;
    let childPid = 0;
    try {
      for (let i = 0; i < 100 && !childPid; i++) {
        if (existsSync(pidFile)) childPid = Number(readFileSync(pidFile, "utf-8").trim());
        if (!childPid) await new Promise((r) => setTimeout(r, 50));
      }
      expect(childPid).toBeGreaterThan(0);
      // Let the leader exit and the child install its handler.
      await new Promise((r) => setTimeout(r, 600));
      expect(isProcessAlive(pgid)).toBe(false); // leader really is gone
      expect(isProcessAlive(childPid)).toBe(true); // group really is not

      terminateProcessTree(pgid, 300);

      let alive = true;
      for (let i = 0; i < 40 && alive; i++) {
        alive = isProcessAlive(childPid);
        if (alive) await new Promise((r) => setTimeout(r, 100));
      }
      expect(alive).toBe(false);
    } finally {
      if (childPid) { try { process.kill(childPid, "SIGKILL"); } catch {} }
      try { process.kill(-pgid, "SIGKILL"); } catch {}
      rmSync(pidFile, { force: true });
    }
  }, 30000);
});

describe("delayed SIGKILL identity check", () => {
  test("a process that exits during the grace is not escalated against", async () => {
    // The escalation timer outlives its target. Without an identity check it
    // would SIGKILL whatever inherited the PID — a real hazard once the grace
    // is seconds rather than milliseconds.
    if (process.platform === "win32") return; // taskkill is immediate, no timer
    const child = spawn("bash", ["-c", "exit 0"], { stdio: "ignore", detached: true, windowsHide: true });
    const pid = child.pid!;
    await new Promise<void>((r) => child.on("exit", () => r()));
    // Schedule an escalation against an already-dead PID; it must not throw
    // and must not signal anything when the timer fires.
    expect(() => terminateProcessTree(pid, 150)).not.toThrow();
    await new Promise((r) => setTimeout(r, 400));
    expect(isProcessAlive(process.pid)).toBe(true); // we are still here
  }, 20000);
});

describe("Windows subprocess window-hiding audit", () => {
  const CHILD_PROCESS_FNS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]);
  const REPO_ROOT = join(import.meta.dir, "..");

  function listTsFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...listTsFiles(full));
      else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
    }
    return out;
  }

  function isChildProcessModule(expr: ts.Expression): boolean {
    return ts.isStringLiteral(expr) && (expr.text === "child_process" || expr.text === "node:child_process");
  }

  function hasWindowsHideTrue(arg: ts.Expression | undefined): boolean {
    if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
    return arg.properties.some(
      (p) =>
        ts.isPropertyAssignment(p) &&
        ((ts.isIdentifier(p.name) && p.name.text === "windowsHide") ||
          (ts.isStringLiteral(p.name) && p.name.text === "windowsHide")) &&
        p.initializer.kind === ts.SyntaxKind.TrueKeyword,
    );
  }

  test("every subprocess launch across src/, scripts/, and contracts/ passes windowsHide: true", () => {
    const missing: string[] = [];
    const files = ["src", "scripts", "contracts"].flatMap((d) => listTsFiles(join(REPO_ROOT, d)));

    for (const file of files) {
      const source = readFileSync(file, "utf-8");
      const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      const localFns = new Map<string, string>(); // localName -> canonical child_process fn name
      const namespaceAliases = new Set<string>();

      const recordBindings = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && isChildProcessModule(node.moduleSpecifier)) {
          const nb = node.importClause?.namedBindings;
          if (nb && ts.isNamedImports(nb)) {
            for (const el of nb.elements) {
              const orig = (el.propertyName ?? el.name).text;
              if (CHILD_PROCESS_FNS.has(orig)) localFns.set(el.name.text, orig);
            }
          } else if (nb && ts.isNamespaceImport(nb)) {
            namespaceAliases.add(nb.name.text);
          }
        }
        if (ts.isVariableDeclaration(node) && node.initializer) {
          let init: ts.Expression = node.initializer;
          if (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;
          if (ts.isAwaitExpression(init)) init = init.expression;
          const isCpCall =
            ts.isCallExpression(init) &&
            init.arguments.length === 1 &&
            isChildProcessModule(init.arguments[0]) &&
            ((ts.isIdentifier(init.expression) && init.expression.text === "require") ||
              init.expression.kind === ts.SyntaxKind.ImportKeyword);
          if (isCpCall) {
            if (ts.isObjectBindingPattern(node.name)) {
              for (const el of node.name.elements) {
                const orig = el.propertyName && ts.isIdentifier(el.propertyName)
                  ? el.propertyName.text
                  : ts.isIdentifier(el.name) ? el.name.text : "";
                if (CHILD_PROCESS_FNS.has(orig) && ts.isIdentifier(el.name)) {
                  localFns.set(el.name.text, orig);
                }
              }
            } else if (ts.isIdentifier(node.name)) {
              namespaceAliases.add(node.name.text);
            }
          }
        }
        ts.forEachChild(node, recordBindings);
      };
      recordBindings(sf);

      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          let kind: "bun" | "exec" | "spawn" | null = null;
          if (ts.isPropertyAccessExpression(node.expression)) {
            const obj = node.expression.expression;
            const prop = node.expression.name.text;
            if (ts.isIdentifier(obj) && obj.text === "Bun" && (prop === "spawn" || prop === "spawnSync")) {
              kind = "bun";
            } else if (ts.isIdentifier(obj) && namespaceAliases.has(obj.text) && CHILD_PROCESS_FNS.has(prop)) {
              kind = prop === "exec" || prop === "execSync" ? "exec" : "spawn";
            }
          } else if (ts.isIdentifier(node.expression)) {
            const canonical = localFns.get(node.expression.text);
            if (canonical) {
              kind = canonical === "exec" || canonical === "execSync" ? "exec" : "spawn";
            }
          }

          if (kind) {
            let optsArg: ts.Expression | undefined;
            if (kind === "bun") {
              optsArg = node.arguments.length === 1 && ts.isObjectLiteralExpression(node.arguments[0])
                ? node.arguments[0]
                : node.arguments[1];
            } else if (kind === "exec") {
              optsArg = node.arguments[1];
            } else {
              optsArg = node.arguments[2] ?? (node.arguments[1] && ts.isObjectLiteralExpression(node.arguments[1]) ? node.arguments[1] : undefined);
            }
            if (!hasWindowsHideTrue(optsArg)) {
              const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
              missing.push(`${relative(REPO_ROOT, file).replaceAll("\\", "/")}:${line + 1}`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(missing).toEqual([]);
  });
});
