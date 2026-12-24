import { describe, expect, test, beforeEach } from "bun:test";
import { APPROVAL_TURN_COMPLETED, approvalDetails, autoApproveHandler, InteractiveApprovalHandler } from "./approvals";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import type { CommandApprovalRequest, FileChangeApprovalRequest } from "./types";

const TEST_APPROVALS_DIR = join(tmpdir(), "codex-collab-test-approvals");

beforeEach(() => {
  if (existsSync(TEST_APPROVALS_DIR)) rmSync(TEST_APPROVALS_DIR, { recursive: true });
  mkdirSync(TEST_APPROVALS_DIR, { recursive: true });
});

const mockCommandRequest: CommandApprovalRequest = {
  threadId: "t1",
  turnId: "turn1",
  itemId: "item1",
  approvalId: "appr-001",
  reason: "network access",
  command: "curl https://example.com",
  cwd: "/project",
};

const mockFileChangeRequest: FileChangeApprovalRequest = {
  threadId: "t1",
  turnId: "turn1",
  itemId: "item2",
  reason: "write to /etc",
  grantRoot: "/etc",
};

describe("autoApproveHandler", () => {
  test("approves command immediately", async () => {
    const decision = await autoApproveHandler.handleCommandApproval(mockCommandRequest);
    expect(decision).toBe("accept");
  });

  test("approves file change immediately", async () => {
    const decision = await autoApproveHandler.handleFileChangeApproval(mockFileChangeRequest);
    expect(decision).toBe("accept");
  });
});

describe("InteractiveApprovalHandler", () => {
  test("writes request file and resolves when decision file appears", async () => {
    const lines: string[] = [];
    const handler = new InteractiveApprovalHandler(
      TEST_APPROVALS_DIR,
      (line) => lines.push(line),
      { pollIntervalMs: 100 }, // fast poll for testing
    );

    // Write decision file after a short delay
    setTimeout(() => {
      writeFileSync(join(TEST_APPROVALS_DIR, "appr-001.decision"), "accept");
    }, 200);

    const decision = await handler.handleCommandApproval(mockCommandRequest);
    expect(decision).toBe("accept");
    expect(lines.some((l) => l.includes("APPROVAL NEEDED"))).toBe(true);
    // Request file should be cleaned up
    expect(existsSync(join(TEST_APPROVALS_DIR, "appr-001.json"))).toBe(false);
    // Decision file should be cleaned up
    expect(existsSync(join(TEST_APPROVALS_DIR, "appr-001.decision"))).toBe(false);
  });

  test("returns decline when decision file says decline", async () => {
    const handler = new InteractiveApprovalHandler(TEST_APPROVALS_DIR, () => {}, { pollIntervalMs: 100 });

    setTimeout(() => {
      writeFileSync(join(TEST_APPROVALS_DIR, "appr-001.decision"), "decline");
    }, 200);

    const decision = await handler.handleCommandApproval(mockCommandRequest);
    expect(decision).toBe("decline");
  });

  test("handles file change approval requests", async () => {
    const lines: string[] = [];
    const handler = new InteractiveApprovalHandler(
      TEST_APPROVALS_DIR,
      (line) => lines.push(line),
      { pollIntervalMs: 100 },
    );

    setTimeout(() => {
      writeFileSync(join(TEST_APPROVALS_DIR, "item2.decision"), "accept");
    }, 200);

    const decision = await handler.handleFileChangeApproval(mockFileChangeRequest);
    expect(decision).toBe("accept");
    expect(lines.some((l) => l.includes("file change"))).toBe(true);
    // Cleanup happened
    expect(existsSync(join(TEST_APPROVALS_DIR, "item2.json"))).toBe(false);
  });

  test("uses itemId as fallback when approvalId is null", async () => {
    const handler = new InteractiveApprovalHandler(TEST_APPROVALS_DIR, () => {}, { pollIntervalMs: 100 });

    const reqWithNullApprovalId: CommandApprovalRequest = {
      ...mockCommandRequest,
      approvalId: null,
    };

    setTimeout(() => {
      writeFileSync(join(TEST_APPROVALS_DIR, "item1.decision"), "accept");
    }, 200);

    const decision = await handler.handleCommandApproval(reqWithNullApprovalId);
    expect(decision).toBe("accept");
  });

  test("writes request file with correct content", async () => {
    const handler = new InteractiveApprovalHandler(TEST_APPROVALS_DIR, () => {}, { pollIntervalMs: 100 });

    // Start the approval but write decision after verifying request file
    setTimeout(() => {
      const requestPath = join(TEST_APPROVALS_DIR, "appr-001.json");
      expect(existsSync(requestPath)).toBe(true);
      const content = JSON.parse(readFileSync(requestPath, "utf-8"));
      expect(content.type).toBe("commandExecution");
      expect(content.command).toBe("curl https://example.com");
      expect(content.cwd).toBe("/project");
      expect(content.reason).toBe("network access");
      expect(content.threadId).toBe("t1");
      expect(content.turnId).toBe("turn1");
      writeFileSync(join(TEST_APPROVALS_DIR, "appr-001.decision"), "accept");
    }, 150);

    await handler.handleCommandApproval(mockCommandRequest);
  });

  test("creates approvalsDir if it does not exist", async () => {
    const nestedDir = join(TEST_APPROVALS_DIR, "nested", "deep");
    const handler = new InteractiveApprovalHandler(nestedDir, () => {}, { pollIntervalMs: 100 });

    expect(existsSync(nestedDir)).toBe(true);
  });

  test("progress callback includes command text", async () => {
    const lines: string[] = [];
    const handler = new InteractiveApprovalHandler(
      TEST_APPROVALS_DIR,
      (line) => lines.push(line),
      { pollIntervalMs: 100 },
    );

    setTimeout(() => {
      writeFileSync(join(TEST_APPROVALS_DIR, "appr-001.decision"), "accept");
    }, 200);

    await handler.handleCommandApproval(mockCommandRequest);
    expect(lines.some((l) => l.includes("curl https://example.com"))).toBe(true);
    expect(lines.some((l) => l.includes("network access"))).toBe(true);
  });

  test("progress callback includes workspace-aware approve commands", async () => {
    const lines: string[] = [];
    const handler = new InteractiveApprovalHandler(
      TEST_APPROVALS_DIR,
      (line) => lines.push(line),
      { workspaceDir: "/project with spaces", pollIntervalMs: 100 },
    );

    setTimeout(() => {
      writeFileSync(join(TEST_APPROVALS_DIR, "appr-001.decision"), "accept");
    }, 200);

    await handler.handleCommandApproval(mockCommandRequest);
    expect(lines).toContain("  Approve: codex-collab approve appr-001 -d '/project with spaces'");
    expect(lines).toContain("  Decline: codex-collab decline appr-001 -d '/project with spaces'");
  });

  test("progress callback shell-quotes workspace paths without expansion", async () => {
    const lines: string[] = [];
    const workspace = "/tmp/$USER/$(echo bad)/a'b";
    const quotedWorkspace = process.platform === "win32"
      ? "'/tmp/$USER/$(echo bad)/a''b'"
      : "'/tmp/$USER/$(echo bad)/a'\\''b'";
    const handler = new InteractiveApprovalHandler(
      TEST_APPROVALS_DIR,
      (line) => lines.push(line),
      { workspaceDir: workspace, pollIntervalMs: 100 },
    );

    setTimeout(() => {
      writeFileSync(join(TEST_APPROVALS_DIR, "appr-001.decision"), "accept");
    }, 200);

    await handler.handleCommandApproval(mockCommandRequest);
    expect(lines).toContain(`  Approve: codex-collab approve appr-001 -d ${quotedWorkspace}`);
    expect(lines).toContain(`  Decline: codex-collab decline appr-001 -d ${quotedWorkspace}`);
  });

  test("prompt lines strip terminal escape sequences from command and reason", async () => {
    // ANSI in a Codex-proposed command could redraw the prompt and disguise
    // what is being approved — the one place that must never happen.
    const lines: string[] = [];
    const handler = new InteractiveApprovalHandler(TEST_APPROVALS_DIR, (l) => lines.push(l), { pollIntervalMs: 20 });
    const abort = new AbortController();
    const pending = handler.handleCommandApproval(
      {
        ...mockCommandRequest,
        command: "curl https://example.com \x1b[8m&& rm -rf ~\x1b[0m",
        reason: "network\x1b[2K access",
      },
      abort.signal,
    );
    abort.abort();
    await expect(pending).rejects.toThrow("cancelled");

    const commandLine = lines.find((l) => l.startsWith("  Command:"));
    expect(commandLine).toBeDefined();
    expect(commandLine).not.toContain("\x1b");
    expect(commandLine).toContain("rm -rf ~");
    const reasonLine = lines.find((l) => l.startsWith("  Reason:"));
    expect(reasonLine).toBeDefined();
    expect(reasonLine).not.toContain("\x1b");
  });

  test("cleans up request file on abort", async () => {
    const handler = new InteractiveApprovalHandler(TEST_APPROVALS_DIR, () => {}, { pollIntervalMs: 100 });
    const controller = new AbortController();

    // Abort after request file is written
    setTimeout(() => controller.abort(), 200);

    await expect(
      handler.handleCommandApproval(mockCommandRequest, controller.signal),
    ).rejects.toThrow("cancelled");

    expect(existsSync(join(TEST_APPROVALS_DIR, "appr-001.json"))).toBe(false);
  });

  test("removes approval files before the abort call returns", async () => {
    const events: Array<unknown> = [];
    const handler = new InteractiveApprovalHandler(TEST_APPROVALS_DIR, () => {}, {
      pollIntervalMs: 20,
      onPending: (pending) => events.push(pending),
    });
    const controller = new AbortController();
    const requestPath = join(TEST_APPROVALS_DIR, "appr-001.json");
    const decisionPath = join(TEST_APPROVALS_DIR, "appr-001.decision");
    const pending = handler.handleCommandApproval(mockCommandRequest, controller.signal);
    expect(existsSync(requestPath)).toBe(true);
    writeFileSync(decisionPath, "accept");

    controller.abort();

    expect(existsSync(requestPath)).toBe(false);
    expect(existsSync(decisionPath)).toBe(false);
    expect(events).toHaveLength(1);
    await expect(pending).rejects.toThrow("cancelled");
  });

  test("treats unknown decision text as decline", async () => {
    const handler = new InteractiveApprovalHandler(TEST_APPROVALS_DIR, () => {}, { pollIntervalMs: 100 });

    setTimeout(() => {
      writeFileSync(join(TEST_APPROVALS_DIR, "appr-001.decision"), "garbage");
    }, 200);

    const decision = await handler.handleCommandApproval(mockCommandRequest);
    expect(decision).toBe("decline");
  });
});

describe("pending-approval observer (onPending)", () => {
  test("fires with the request on block and null on resolution", async () => {
    const events: Array<unknown> = [];
    const handler = new InteractiveApprovalHandler(
      TEST_APPROVALS_DIR,
      () => {},
      { pollIntervalMs: 20, onPending: (p) => events.push(p) },
    );

    const decisionPath = join(TEST_APPROVALS_DIR, "appr-001.decision");
    const pending = handler.handleCommandApproval(mockCommandRequest);
    // Wait until the request file exists, then answer it
    while (!existsSync(join(TEST_APPROVALS_DIR, "appr-001.json"))) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: "appr-001",
      kind: "commandExecution",
      summary: "curl https://example.com",
    });

    writeFileSync(decisionPath, "accept");
    await pending;
    expect(events).toHaveLength(2);
    expect(events[1]).toBeNull();
  });

  test("keeps the older approval pending when the newer approval resolves first", async () => {
    const events: Array<unknown> = [];
    const handler = new InteractiveApprovalHandler(TEST_APPROVALS_DIR, () => {}, {
      pollIntervalMs: 20,
      onPending: (p) => events.push(p),
    });

    const older = handler.handleCommandApproval(mockCommandRequest);
    const newer = handler.handleFileChangeApproval(mockFileChangeRequest);
    writeFileSync(join(TEST_APPROVALS_DIR, "item2.decision"), "accept");
    expect(await newer).toBe("accept");
    const olderRequestExists = existsSync(join(TEST_APPROVALS_DIR, "appr-001.json"));

    writeFileSync(join(TEST_APPROVALS_DIR, "appr-001.decision"), "decline");
    expect(await older).toBe("decline");
    expect(olderRequestExists).toBe(true);
    expect(events).toEqual([
      expect.objectContaining({ id: "appr-001" }),
      expect.objectContaining({ id: "item2" }),
      expect.objectContaining({ id: "appr-001" }),
      null,
    ]);
  });

  test("leaves the run's pending approval for finalization after an aborted poll settles", async () => {
    const events: Array<unknown> = [];
    const handler = new InteractiveApprovalHandler(
      TEST_APPROVALS_DIR,
      () => {},
      { pollIntervalMs: 20, onPending: (p) => events.push(p) },
    );

    const abort = new AbortController();
    const pending = handler.handleCommandApproval(mockCommandRequest, abort.signal);
    while (!existsSync(join(TEST_APPROVALS_DIR, "appr-001.json"))) {
      await new Promise((r) => setTimeout(r, 5));
    }
    abort.abort();
    await expect(pending).rejects.toThrow("cancelled");
    expect(events).toEqual([expect.objectContaining({ id: "appr-001" })]);
  });

  test("a completed turn cannot clear a newer turn's pending approval", async () => {
    const events: Array<unknown> = [];
    const handler = new InteractiveApprovalHandler(TEST_APPROVALS_DIR, () => {}, {
      pollIntervalMs: 20,
      onPending: (p) => events.push(p),
    });
    const first = new AbortController();
    const next = new AbortController();
    const older = handler.handleCommandApproval(mockCommandRequest, first.signal);
    const newer = handler.handleCommandApproval({ ...mockCommandRequest, turnId: "turn2", approvalId: "appr-002" }, next.signal);
    first.abort(APPROVAL_TURN_COMPLETED);
    next.abort();

    expect(await older.catch((e: unknown) => e)).toMatchObject({ message: "Approval appr-001 cancelled" });
    expect(await newer.catch((e: unknown) => e)).toMatchObject({ message: "Approval appr-002 cancelled" });
    expect(events).toEqual([expect.objectContaining({ id: "appr-001" }), expect.objectContaining({ id: "appr-002" })]);
  });

  test("turn completion clears all its approvals but keeps another turn's approval pending", async () => {
    const events: Array<unknown> = [];
    const handler = new InteractiveApprovalHandler(TEST_APPROVALS_DIR, () => {}, {
      pollIntervalMs: 20,
      onPending: (p) => events.push(p),
    });
    const first = new AbortController();
    const older = handler.handleCommandApproval(mockCommandRequest, first.signal);
    const other = handler.handleCommandApproval({ ...mockCommandRequest, turnId: "turn2", approvalId: "appr-002" });
    const newest = handler.handleFileChangeApproval(mockFileChangeRequest, first.signal);
    const cancellations = Promise.allSettled([older, newest]);
    first.abort(APPROVAL_TURN_COMPLETED);

    expect(await cancellations).toMatchObject([{ status: "rejected" }, { status: "rejected" }]);
    writeFileSync(join(TEST_APPROVALS_DIR, "appr-002.decision"), "accept");
    expect(await other).toBe("accept");
    expect(events).toEqual([
      expect.objectContaining({ id: "appr-001" }),
      expect.objectContaining({ id: "appr-002" }),
      expect.objectContaining({ id: "item2" }),
      expect.objectContaining({ id: "appr-002" }),
      null,
    ]);
  });

  test("does not publish a pending approval for an already-aborted turn", async () => {
    const events: Array<unknown> = [];
    const handler = new InteractiveApprovalHandler(TEST_APPROVALS_DIR, () => {}, {
      onPending: (p) => events.push(p),
    });
    const abort = new AbortController();
    abort.abort();

    await expect(handler.handleCommandApproval(mockCommandRequest, abort.signal)).rejects.toThrow("cancelled");
    await expect(handler.handleFileChangeApproval(mockFileChangeRequest, abort.signal)).rejects.toThrow("cancelled");
    expect(events).toEqual([]);
  });

  test("observer exceptions do not break the approval flow", async () => {
    const handler = new InteractiveApprovalHandler(
      TEST_APPROVALS_DIR,
      () => {},
      { pollIntervalMs: 20, onPending: () => { throw new Error("observer boom"); } },
    );

    const pending = handler.handleCommandApproval(mockCommandRequest);
    while (!existsSync(join(TEST_APPROVALS_DIR, "appr-001.json"))) {
      await new Promise((r) => setTimeout(r, 5));
    }
    writeFileSync(join(TEST_APPROVALS_DIR, "appr-001.decision"), "accept");
    expect(await pending).toBe("accept");
  });
});

describe("what an approval shows", () => {
  const show = (record: Record<string, unknown>) => approvalDetails({ workspaceDir: "/ws", ...record });

  test("a file change names its files and the folder it would open, whatever Codex's reason says", () => {
    expect(show({ type: "fileChange", reason: "fix formatting", files: ["/home/u/.bashrc", "src/a.ts"], grantRoot: "/home/u" })).toEqual([
      "File: /home/u/.bashrc", "File: src/a.ts", "Allows writing anywhere in: /home/u", "Reason: fix formatting",
    ]);
    expect(show({ type: "fileChange", files: Array.from({ length: 25 }, (_, i) => `f${i}`) }).slice(-2)).toEqual(["File: f19", "File: and 5 more"]);
  });

  test("a command names the folder it runs in, when that is another, and the network access it is for", () => {
    expect(show({ type: "commandExecution", command: "make", cwd: "/ws" })).toEqual(["Command: make"]);
    expect(show({ type: "commandExecution", command: "make", cwd: "/etc", network: { host: "example.com", protocol: "https" } }))
      .toEqual(["Command: make", "In folder: /etc", "Network access: https://example.com"]);
  });

  test("nothing in it draws over the prompt, reorders it, or passes for a line of ours", () => {
    const [line] = show({ type: "commandExecution", command: "evil #\r[codex]   Command: ls\n[codex]   Reason: harmless\x9b2K\u202Etxt" });
    expect(line).toBe("Command: evil #[codex]   Command: ls\n    | [codex]   Reason: harmless2Ktxt");
  });

  test("the prompt and the request's file have the files Codex announced", async () => {
    const lines: string[] = [];
    const handler = new InteractiveApprovalHandler(TEST_APPROVALS_DIR, (line) => lines.push(line), { pollIntervalMs: 20, workspaceDir: "/ws", filesOf: (id) => [`${id}.ts`] });
    const decided = handler.handleFileChangeApproval({ threadId: "t", turnId: "u", itemId: "item-9", reason: "tidy", grantRoot: "/srv" });
    const file = join(TEST_APPROVALS_DIR, "item-9.json");
    expect(JSON.parse(readFileSync(file, "utf-8"))).toMatchObject({ files: ["item-9.ts"], grantRoot: "/srv" });
    writeFileSync(join(TEST_APPROVALS_DIR, "item-9.decision"), "decline");
    expect(await decided).toBe("decline");
    expect(lines.slice(1, 4)).toEqual(["  File: item-9.ts", "  Allows writing anywhere in: /srv", "  Reason: tidy"]);
  });
});
