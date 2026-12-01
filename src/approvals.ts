// src/approvals.ts — Approval handler abstraction

import { writeFileSync, readFileSync, unlinkSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import type {
  ApprovalDecision,
  CommandApprovalRequest,
  FileChangeApprovalRequest,
  PendingApproval,
} from "./types";
import { validateId } from "./config";
import { sanitizeForTerminal } from "./questions";
import { SERVER_REQUEST_RESOLVED } from "./rpc";

export interface ApprovalHandler {
  handleCommandApproval(req: CommandApprovalRequest, signal?: AbortSignal): Promise<ApprovalDecision>;
  handleFileChangeApproval(req: FileChangeApprovalRequest, signal?: AbortSignal): Promise<ApprovalDecision>;
}

export const APPROVAL_TURN_COMPLETED = Symbol("approval turn completed");

/** Auto-approve all requests immediately. */
export const autoApproveHandler: ApprovalHandler = {
  async handleCommandApproval() {
    return "accept";
  },
  async handleFileChangeApproval() {
    return "accept";
  },
};

/** Max time to wait for a human approval decision before giving up. */
const APPROVAL_TIMEOUT_MS = 3_600_000; // 1 hour

/** Quote a value for safe copy-paste into a shell — used by the approve/
 *  decline and answer hints, whose `-d` paths may contain quotes or spaces. */
export function shellQuote(value: string): string {
  if (process.platform === "win32") {
    return `'${value.replace(/'/g, "''")}'`;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface InteractiveApprovalOptions {
  /** Workspace dir echoed in the approve/decline hint (falls back to the request's cwd). */
  workspaceDir?: string;
  /** Decision-file poll interval in ms (default 1000; tests use small values). */
  pollIntervalMs?: number;
  /** Mirrors the latest pending request, or null when no approval remains.
   *  On abnormal turn abort, run finalization reads and clears the flag to
   *  classify the exit.
   *  Exceptions are swallowed; a broken observer must not break approvals. */
  onPending?: (pending: PendingApproval | null) => void;
}

/** File-based IPC approval handler. Writes a .json request file, then polls for
 *  a .decision file created by `codex-collab approve/decline` in a separate process. */
export class InteractiveApprovalHandler implements ApprovalHandler {
  private workspaceDir?: string;
  private pollIntervalMs: number;
  private onPending?: (pending: PendingApproval | null) => void;
  private readonly pending = new Map<string, PendingApproval>();
  private mirroredPending: PendingApproval | null = null;

  constructor(
    private approvalsDir: string,
    private onProgress: (line: string) => void,
    opts?: InteractiveApprovalOptions,
  ) {
    this.workspaceDir = opts?.workspaceDir;
    this.pollIntervalMs = opts?.pollIntervalMs ?? 1000;
    this.onPending = opts?.onPending;
    if (!existsSync(approvalsDir)) mkdirSync(approvalsDir, { recursive: true, mode: 0o700 });
  }

  private notifyPending(pending: PendingApproval | null): void {
    this.mirroredPending = pending;
    try {
      this.onPending?.(pending);
    } catch (e) {
      console.error(`[codex] Warning: pending-approval observer failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async handleCommandApproval(req: CommandApprovalRequest, signal?: AbortSignal): Promise<ApprovalDecision> {
    const id = validateId(req.approvalId ?? req.itemId);
    if (signal?.aborted) throw new Error(`Approval ${id} cancelled`);
    const cwd = this.workspaceDir ?? req.cwd;
    const dirFlag = cwd ? ` -d ${shellQuote(cwd)}` : "";
    this.onProgress(`APPROVAL NEEDED`);
    // The command and reason are Codex-proposed text headed for the user's
    // terminal at the moment of a permission decision — strip escape
    // sequences so embedded ANSI can't redraw the prompt and disguise what
    // is being approved.
    this.onProgress(`  Command: ${sanitizeForTerminal(req.command ?? "(no command)")}`);
    if (req.reason) this.onProgress(`  Reason: ${sanitizeForTerminal(req.reason)}`);
    this.onProgress(`  Approve: codex-collab approve ${id}${dirFlag}`);
    this.onProgress(`  Decline: codex-collab decline ${id}${dirFlag}`);

    this.writeRequestFile(id, {
      type: "commandExecution",
      command: req.command,
      cwd: req.cwd,
      workspaceDir: cwd,
      reason: req.reason,
      threadId: req.threadId,
      turnId: req.turnId,
    });
    return this.pollForDecision({
      id,
      kind: "commandExecution",
      summary: req.command ?? req.reason ?? null,
      requestedAt: new Date().toISOString(),
    }, signal);
  }

  async handleFileChangeApproval(req: FileChangeApprovalRequest, signal?: AbortSignal): Promise<ApprovalDecision> {
    const id = validateId(req.itemId);
    if (signal?.aborted) throw new Error(`Approval ${id} cancelled`);
    const cwd = this.workspaceDir ?? req.grantRoot;
    const dirFlag = cwd ? ` -d ${shellQuote(cwd)}` : "";
    this.onProgress(`APPROVAL NEEDED (file change)`);
    if (req.reason) this.onProgress(`  Reason: ${sanitizeForTerminal(req.reason)}`);
    this.onProgress(`  Approve: codex-collab approve ${id}${dirFlag}`);
    this.onProgress(`  Decline: codex-collab decline ${id}${dirFlag}`);

    this.writeRequestFile(id, {
      type: "fileChange",
      reason: req.reason,
      grantRoot: req.grantRoot,
      workspaceDir: cwd,
      threadId: req.threadId,
      turnId: req.turnId,
    });
    return this.pollForDecision({
      id,
      kind: "fileChange",
      summary: req.reason ?? null,
      requestedAt: new Date().toISOString(),
    }, signal);
  }

  private writeRequestFile(id: string, data: unknown): void {
    try {
      writeFileSync(join(this.approvalsDir, `${id}.json`), JSON.stringify(data, null, 2), { mode: 0o600 });
    } catch (e) {
      console.error(`[codex] Failed to write approval request: ${e instanceof Error ? e.message : e}`);
      throw e;
    }
  }

  private async pollForDecision(pending: PendingApproval, signal?: AbortSignal): Promise<ApprovalDecision> {
    const { id } = pending;
    const decisionPath = join(this.approvalsDir, `${id}.decision`);
    const requestPath = join(this.approvalsDir, `${id}.json`);
    const deadline = Date.now() + APPROVAL_TIMEOUT_MS;
    const clearPending = () => {
      if (this.pending.get(id) !== pending) return;
      this.pending.delete(id);
      if (this.mirroredPending === pending) {
        this.notifyPending([...this.pending.values()].at(-1) ?? null);
      }
    };

    let filesRemoved = false;
    const removeFiles = () => {
      if (filesRemoved) return;
      filesRemoved = true;
      for (const path of [decisionPath, requestPath]) {
        try {
          unlinkSync(path);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
            console.error(`[codex] Warning: Failed to clean up ${path}: ${(e as Error).message}`);
          }
        }
      }
    };

    // Remove the IPC files before turn finalization or follow can proceed.
    // Keep the flag on abnormal abort so finalization can classify the exit.
    const onAbort = () => {
      removeFiles();
      if (signal?.reason === APPROVAL_TURN_COMPLETED || signal?.reason === SERVER_REQUEST_RESOLVED) clearPending();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      this.pending.delete(id);
      this.pending.set(id, pending);
      this.notifyPending(pending);
      while (Date.now() < deadline) {
        if (signal?.aborted) throw new Error(`Approval ${id} cancelled`);
        if (existsSync(decisionPath)) {
          let decision: string;
          try {
            decision = readFileSync(decisionPath, "utf-8").trim();
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw e;
          }
          const validDecisions = new Set(["accept", "acceptForSession", "decline", "cancel"]);
          if (!validDecisions.has(decision)) {
            console.error(`[codex] Warning: Invalid decision "${decision}" for approval ${id}, treating as decline`);
            return "decline";
          }
          return decision as ApprovalDecision;
        }
        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      }
      throw new Error(`Approval ${id} timed out waiting for decision after ${APPROVAL_TIMEOUT_MS / 1000}s`);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      removeFiles();
      if (!signal?.aborted) clearPending();
    }
  }
}
