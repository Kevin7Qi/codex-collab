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

/** What is asked for, as the user is to see it before allowing it: everything
 *  the request says, and not only Codex's own reason for it. `record` is the
 *  request as its file has it, for the prompt and for `next` alike. Nothing in
 *  it may redraw the prompt, reorder what is read, or pass for a line of ours. */
export function approvalDetails(record: Record<string, unknown>): string[] {
  const shown = (value: unknown): string | null => typeof value !== "string" || !value ? null
    : sanitizeForTerminal(value).replace(/[\u202a-\u202e\u2066-\u2069]/g, "").replace(/\n/g, "\n    | ");
  const lines: string[] = [];
  const add = (label: string, value: unknown) => { const text = shown(value); if (text !== null) lines.push(`${label}: ${text}`); };
  if (record.type !== "fileChange") lines.push(`Command: ${shown(record.command) ?? "(no command)"}`);
  if (record.cwd && record.cwd !== record.workspaceDir) add("In folder", record.cwd);
  const network = record.network as { host?: unknown; protocol?: unknown } | null | undefined;
  if (network) add("Network access", `${network.protocol ?? "?"}://${network.host ?? "?"}`);
  const files = Array.isArray(record.files) ? record.files : [];
  for (const file of files.slice(0, MAX_FILES_SHOWN)) add("File", file);
  if (files.length > MAX_FILES_SHOWN) lines.push(`File: and ${files.length - MAX_FILES_SHOWN} more`);
  add("Allows writing anywhere in", record.grantRoot);
  add("Reason", record.reason);
  return lines;
}

const MAX_FILES_SHOWN = 20;

export interface InteractiveApprovalOptions {
  /** The files an item is about to change, as Codex announced it. */
  filesOf?: (itemId: string) => string[];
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
  private filesOf: (itemId: string) => string[];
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
    this.filesOf = opts?.filesOf ?? (() => []);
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
    const record = {
      type: "commandExecution",
      command: req.command,
      cwd: req.cwd,
      workspaceDir: cwd,
      reason: req.reason,
      network: req.networkApprovalContext,
      threadId: req.threadId,
      turnId: req.turnId,
    };
    this.onProgress(`APPROVAL NEEDED`);
    for (const line of approvalDetails(record)) this.onProgress(`  ${line}`);
    this.onProgress(`  Approve: codex-collab approve ${id}${dirFlag}`);
    this.onProgress(`  Decline: codex-collab decline ${id}${dirFlag}`);
    this.writeRequestFile(id, record);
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
    const record = {
      type: "fileChange",
      reason: req.reason,
      grantRoot: req.grantRoot,
      files: this.filesOf(req.itemId),
      workspaceDir: cwd,
      threadId: req.threadId,
      turnId: req.turnId,
    };
    this.onProgress(`APPROVAL NEEDED (file change)`);
    for (const line of approvalDetails(record)) this.onProgress(`  ${line}`);
    this.onProgress(`  Approve: codex-collab approve ${id}${dirFlag}`);
    this.onProgress(`  Decline: codex-collab decline ${id}${dirFlag}`);
    this.writeRequestFile(id, record);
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
