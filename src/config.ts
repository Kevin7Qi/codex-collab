// src/config.ts — Configuration for codex-collab

import { homedir, tmpdir } from "os";
import { join, basename, dirname, resolve, sep } from "path";
import { createHash } from "crypto";
import { realpathSync, existsSync, readFileSync, readdirSync, statSync } from "fs";
import { spawnSync } from "child_process";
import pkg from "../package.json";
import { answerTimeout, ranOutOfTime } from "./process";

function getHome(): string {
  const home = homedir();
  if (!home) throw new Error("Cannot determine home directory");
  return home;
}

// ─── Model aliases ──────────────────────────────────────────────────────────

/** Short names for model ids, resolved wherever a model is named. None ship
 *  at the moment; the tests add their own to exercise the resolving. */
export const MODEL_ALIASES: Record<string, string> = {};

/** Every alias and the model id it stands for. Exported for the contract
 *  test that checks each target still exists on the server: an alias
 *  resolves cleanly to a retired model forever, and no unit test can tell. */
export function modelAliasTargets(): Readonly<Record<string, string>> {
  return { ...MODEL_ALIASES };
}

// ─── Effort levels ──────────────────────────────────────────────────────────

// The full effort enum the app server accepts, ascending. Not every model
// advertises every level in its `supportedReasoningEfforts`.
const VALID_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

// ─── Workspace state schema version ─────────────────────────────────────────
// Bumped whenever the on-disk shape of a workspace state dir
// ({stateDir}/threads.json, runs/*.json) changes in a way that needs migration.
// Persisted per-workspace in {stateDir}/migration-state.json so the legacy
// global→workspace migration runs once and subsequent commands skip it
// (avoids the synthetic-run churn against pruneRuns when the workspace has
// more migrated threads than maxRunsPerWorkspace).
export const STATE_SCHEMA_VERSION = 1;
export const MIGRATION_STATE_FILENAME = "migration-state.json";

/**
 * True iff `candidate` is the same path as `root` or lives inside `root`.
 * Caller should pass absolute paths; comparison is string-based using the
 * platform separator (so "/a/b" is NOT inside "/a/bb").
 */
export function isPathInside(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

// ─── Config object ──────────────────────────────────────────────────────────

export const config = {
  // Reasoning effort levels
  reasoningEfforts: VALID_EFFORTS,
  // Highest level auto-selection will settle on. Levels above it stay reachable
  // through an explicit -r flag or user config, but are never chosen for you.
  autoEffortCeiling: "xhigh" as const,

  // Sandbox modes
  sandboxModes: ["read-only", "workspace-write", "danger-full-access"] as const,
  defaultSandbox: "workspace-write" as const,

  // Approval policies accepted by the Codex app server
  approvalPolicies: ["never", "on-request", "on-failure", "untrusted"] as const,
  // CLI/config approval modes: server policies plus "auto", which maps to
  // approvalPolicy "on-request" reviewed by Codex's Guardian subagent
  // (approvalsReviewer "auto_review") with the interactive flow as the
  // escalation path.
  approvalModes: ["never", "on-request", "on-failure", "untrusted", "auto"] as const,
  defaultApprovalPolicy: "never" as const,

  // Timeouts
  defaultTimeout: 3600, // seconds — turn completion (1 hour)
  // Largest turn timeout accepted anywhere (setTimeout's 32-bit ceiling, in
  // seconds). The CLI flag, `config timeout`, and the peer's `timeout:`
  // header all validate against this one number.
  maxTimeoutSeconds: 2_147_483,
  requestTimeout: 30_000, // milliseconds — individual protocol requests (30s)
  // Broker idle timeout (ms) before a detached broker self-exits. Overridable
  // via CODEX_COLLAB_BROKER_IDLE_TIMEOUT_MS so tests can make brokers exit in
  // seconds instead of lingering for 30 min and orphaning across test runs.
  get defaultBrokerIdleTimeout(): number {
    const raw = process.env.CODEX_COLLAB_BROKER_IDLE_TIMEOUT_MS;
    if (raw !== undefined) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return 30 * 60 * 1000; // 30 min in ms
  },
  // How long a freshly spawned broker gets to bind its socket before the
  // caller gives up and connects directly. Generous on purpose: falling back
  // early saves the caller nothing, because a direct connection pays the same
  // app-server startup cost — it only adds a SECOND concurrent startup, and
  // concurrent startups are what collide on codex's shared sqlite state. The
  // wait is cut short anyway when the broker process exits, so this deadline
  // is only ever paid by a broker that is genuinely still coming up.
  // Overridable via CODEX_COLLAB_BROKER_READY_TIMEOUT_MS for tests.
  get brokerReadyTimeout(): number {
    const raw = process.env.CODEX_COLLAB_BROKER_READY_TIMEOUT_MS;
    if (raw !== undefined) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return 30_000; // 30s in ms
  },

  // Stages of connectDirect's close(). Named here rather than inlined so the
  // shutdown path's cost is legible; nothing's correctness depends on them.
  appServerStdinExitWait: 5_000,   // stdin EOF → SIGTERM
  appServerTermExitWait: 3_000,    // SIGTERM → SIGKILL
  /** Reap bound for the broker's startup guard, which kills the app-server
   *  by PID rather than through close(). */
  appServerReapTimeout: 3_000,

  // Limits
  maxRunsPerWorkspace: 50,

  // Service identity
  serviceName: "codex-collab" as const,

  // Data paths — lazy via getters so the home directory is validated at point of use, not import time.
  // Lazily created by getWorkspacePaths() on first access.
  get dataDir() { return join(getHome(), ".codex-collab"); },

  /** @deprecated Will be removed when threads module is refactored to use per-workspace state. */
  /** @deprecated Will be removed when events module is refactored to use per-workspace state. */
  get logsDir() { return join(this.dataDir, "logs"); },
  /** @deprecated Will be removed when approvals module is refactored to use per-workspace state. */
  get approvalsDir() { return join(this.dataDir, "approvals"); },
  /** @deprecated Will be removed when turns module is refactored to use per-workspace state. */
  get killSignalsDir() { return join(this.dataDir, "kill-signals"); },
  /** @deprecated Will be removed when cli module is refactored to use per-workspace state. */
  get pidsDir() { return join(this.dataDir, "pids"); },

  get configFile() { return join(this.dataDir, "config.json"); },

  // Display
  threadsListLimit: 20,

  // Client identity (sent during initialize handshake)
  clientName: "codex-collab",
  clientVersion: pkg.version,
};

Object.freeze(config);

export type ReasoningEffort = (typeof config.reasoningEfforts)[number];
export type SandboxMode = (typeof config.sandboxModes)[number];

/** Wire shape of a sandbox mode: thread/start's `sandbox` accepts the
 *  kebab-case string, turn/start's `sandboxPolicy` override wants this. */
export function sandboxPolicyFor(mode: SandboxMode): { type: string } {
  switch (mode) {
    case "read-only": return { type: "readOnly" };
    case "workspace-write": return { type: "workspaceWrite" };
    case "danger-full-access": return { type: "dangerFullAccess" };
  }
}

/** The mode a `sandboxPolicy` (or a kebab-case string) names; undefined
 *  for a shape this build does not know, so protocol drift is never read
 *  as one of the three modes. */
export function sandboxModeOf(policy: unknown): SandboxMode | undefined {
  if (typeof policy === "string") {
    return (config.sandboxModes as readonly string[]).includes(policy) ? policy as SandboxMode : undefined;
  }
  switch ((policy as { type?: unknown } | null)?.type) {
    case "readOnly": return "read-only";
    case "workspaceWrite": return "workspace-write";
    case "dangerFullAccess": return "danger-full-access";
    default: return undefined;
  }
}
export type ApprovalPolicy = (typeof config.approvalPolicies)[number];
export type ApprovalMode = (typeof config.approvalModes)[number];

// ─── Pure utility functions ─────────────────────────────────────────────────

/** Validate that an ID contains only safe characters for file paths. */
export function validateId(id: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error(`Invalid ID: "${id}"`);
  }
  return id;
}

// The workspace root for a given cwd is constant for a process's lifetime, but
// a single command resolves it several times (resolveStateDir, workspaceDirName,
// and the migration cwd-scope filter all call this on every invocation). Cache
// by cwd so the `git` subprocess spawns at most once per cwd instead of 2-3×.
const workspaceDirCache = new Map<string, string>();

/** The root of the repository `cwd` is in, as git would name it, without
 *  asking git: the nearest folder up that holds a `.git` (a file in a
 *  worktree or submodule), on the same filesystem. Null outside a repository,
 *  and where the environment tells git to look elsewhere. Of a repository
 *  whose own settings do, only git knows, so it is asked first. */
export function findRepositoryRoot(cwd: string): string | null {
  if (["GIT_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES"].some((name) => process.env[name])) return null;
  let dir: string;
  let device: number;
  try {
    dir = realpathSync.native(cwd);
    device = statSync(dir).dev;
  } catch {
    return null;
  }
  for (;;) {
    try {
      const git = join(dir, ".git");
      if (statSync(git).isFile() || existsSync(join(git, "HEAD"))) {
        return process.platform === "win32" ? dir.replaceAll("\\", "/") : dir;
      }
    } catch { /* none here */ }
    const parent = dirname(dir);
    if (parent === dir) return null;
    try { if (statSync(parent).dev !== device) return null; } catch { return null; }
    dir = parent;
  }
}

/**
 * Find workspace root by running `git rev-parse --show-toplevel`, or, when
 * git does not answer in time, by looking for the repository ourselves.
 * If not in a git repo, returns the resolved (realpath) cwd.
 * Memoized per cwd — the result is stable within a process.
 */
export function resolveWorkspaceDir(cwd: string): string {
  const cached = workspaceDirCache.get(cwd);
  if (cached !== undefined) return cached;
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf-8",
    timeout: answerTimeout(5000),
    windowsHide: true,
  });
  let wsRoot = result.status === 0 && result.stdout ? result.stdout.trim()
    : ranOutOfTime(result.error) ? findRepositoryRoot(cwd)
    : null;
  if (!wsRoot) {
    // Canonicalize like git does (it returns the physical path) so state-dir
    // hashing is stable across symlinked cwds — e.g. macOS's /var → /private/var.
    const resolved = resolve(cwd);
    try {
      wsRoot = realpathSync(resolved);
    } catch {
      wsRoot = resolved;
    }
  }
  workspaceDirCache.set(cwd, wsRoot);
  return wsRoot;
}

/**
 * `{slug}-{hash}` key identifying a workspace:
 *
 * - slug: sanitized lowercase basename of the workspace root
 * - hash: first 16 chars of SHA-256 of the canonical (realpath) path
 *
 * Shared by the state dir and the ask-channel mailbox so any process that
 * knows the workspace can derive both.
 */
export function workspaceKey(cwd: string): string {
  const wsRoot = resolveWorkspaceDir(cwd);
  let canonical: string;
  try {
    canonical = realpathSync(wsRoot);
  } catch {
    canonical = resolve(wsRoot);
  }
  const slug = basename(canonical).replace(/[^a-zA-Z0-9_-]/g, "_").toLowerCase();
  return `${slug}-${workspaceHash(cwd)}`;
}

/** Stable identity of a workspace, independent of its display name: the
 *  hash half of `workspaceKey`. Derived from the canonical workspace ROOT,
 *  so every cwd inside one checkout agrees and two checkouts sharing a
 *  directory name do not. Exported because the peer address needs the same
 *  identity the state dir uses. */
export function workspaceHash(cwd: string): string {
  const wsRoot = resolveWorkspaceDir(cwd);
  let canonical: string;
  try {
    canonical = realpathSync(wsRoot);
  } catch {
    canonical = resolve(wsRoot);
  }
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/**
 * Compute per-workspace state directory:
 * `~/.codex-collab/workspaces/{slug}-{hash}/`
 */
export function resolveStateDir(cwd: string): string {
  return join(getHome(), ".codex-collab", "workspaces", workspaceKey(cwd));
}

/** Root under which every workspace's ask-channel mailbox lives. Temp space,
 *  not ~/.codex-collab: the mailbox writer (`codex-collab ask`) runs INSIDE
 *  Codex's sandbox, where the home state dir is not writable but the temp
 *  dir is (verified: the sandbox propagates TMPDIR verbatim and permits
 *  writes under it). The uid suffix keeps the root private on multi-user
 *  hosts where the temp dir is shared. */
export function mailboxRoot(): string {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "u";
  return join(tmpdir(), `codex-collab-${uid}`);
}

/** Ask-channel question mailbox for a workspace:
 *  `{tmp}/codex-collab-{uid}/{slug}-{hash}/questions/` */
export function resolveMailboxDir(cwd: string): string {
  return join(mailboxRoot(), workspaceKey(cwd), "questions");
}

/**
 * Resolve model aliases (see MODEL_ALIASES).
 * Passes through unknown names. Returns undefined for undefined input.
 */
export function resolveModel(model: string | undefined): string | undefined {
  if (model === undefined) return undefined;
  return MODEL_ALIASES[model] ?? model;
}

/**
 * Validate reasoning effort against known levels.
 * Throws on invalid. Returns undefined for undefined input.
 */
export function validateEffort(effort: string | undefined): ReasoningEffort | undefined {
  if (effort === undefined) return undefined;
  if (!(VALID_EFFORTS as readonly string[]).includes(effort)) {
    throw new Error(
      `Invalid effort level "${effort}". Valid levels: ${VALID_EFFORTS.join(", ")}`,
    );
  }
  return effort as ReasoningEffort;
}

// ─── Template metadata ─────────────────────────────────────────────────────

export interface TemplateMeta {
  name: string;
  description: string;
  sandbox?: string;
}

/**
 * Parse YAML frontmatter from a template string.
 * Returns the metadata fields and the body (content after frontmatter).
 */
export function parseTemplateFrontmatter(raw: string): { meta: TemplateMeta; body: string } {
  // Normalize CRLF to LF so Windows-edited templates parse correctly
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") {
    return { meta: { name: "", description: "" }, body: normalized };
  }
  const endIdx = lines.indexOf("---", 1);
  if (endIdx === -1) {
    return { meta: { name: "", description: "" }, body: normalized };
  }

  const meta: Record<string, string> = {};
  for (let i = 1; i < endIdx; i++) {
    const match = lines[i].match(/^(\w+)\s*:\s*(.+)$/);
    if (match) meta[match[1]] = match[2].trim();
  }

  const body = lines.slice(endIdx + 1).join("\n").replace(/^\n+/, "");
  return {
    meta: {
      name: meta.name ?? "",
      description: meta.description ?? "",
      sandbox: meta.sandbox,
    },
    body,
  };
}

/**
 * Read a `.md` template file and return its body (frontmatter stripped).
 * Checks user templates dir first (`~/.codex-collab/templates/`),
 * then falls back to built-in templates (relative to this file).
 *
 * The optional `promptsDir` parameter overrides both (used in tests).
 */
export function loadTemplate(name: string, promptsDir?: string): string {
  const raw = loadTemplateRaw(name, promptsDir);
  return parseTemplateFrontmatter(raw).body;
}

/**
 * Load a template and return both its parsed metadata and body.
 */
export function loadTemplateWithMeta(name: string, promptsDir?: string): { meta: TemplateMeta; body: string } {
  return parseTemplateFrontmatter(loadTemplateRaw(name, promptsDir));
}

/** Load the raw template content (including frontmatter). */
function loadTemplateRaw(name: string, promptsDir?: string): string {
  if (name.includes("/") || name.includes("\\") || name.includes("..")) {
    throw new Error(`Invalid template name: "${name}"`);
  }

  if (promptsDir) {
    const filePath = join(promptsDir, `${name}.md`);
    if (!existsSync(filePath)) {
      throw new Error(`Template not found: ${filePath}`);
    }
    return readFileSync(filePath, "utf-8");
  }

  // Check user templates first, then built-in
  const userPath = join(config.dataDir, "templates", `${name}.md`);
  if (existsSync(userPath)) {
    return readFileSync(userPath, "utf-8");
  }

  const builtinPath = join(import.meta.dir, "prompts", `${name}.md`);
  if (existsSync(builtinPath)) {
    return readFileSync(builtinPath, "utf-8");
  }

  throw new Error(`Template "${name}" not found. Place a ${name}.md file in ~/.codex-collab/templates/ or check available built-in templates.`);
}

/**
 * List all available templates from user and built-in directories.
 * User templates override built-in templates with the same name.
 */
export function listTemplates(): TemplateMeta[] {
  const templates = new Map<string, TemplateMeta>();

  // Built-in templates
  const builtinDir = join(import.meta.dir, "prompts");
  if (existsSync(builtinDir)) {
    for (const file of readdirSync(builtinDir).filter(f => f.endsWith(".md"))) {
      const name = file.replace(/\.md$/, "");
      const raw = readFileSync(join(builtinDir, file), "utf-8");
      const { meta } = parseTemplateFrontmatter(raw);
      templates.set(name, { ...meta, name });
    }
  }

  // User templates (override built-in)
  const userDir = join(config.dataDir, "templates");
  if (existsSync(userDir)) {
    for (const file of readdirSync(userDir).filter(f => f.endsWith(".md"))) {
      const name = file.replace(/\.md$/, "");
      const raw = readFileSync(join(userDir, file), "utf-8");
      const { meta } = parseTemplateFrontmatter(raw);
      templates.set(name, { ...meta, name });
    }
  }

  return [...templates.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Replace `{{VAR}}` placeholders in a template string.
 * Unknown variables are left as-is.
 */
export function interpolateTemplate(
  template: string,
  vars: Record<string, string>,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    return key in vars ? vars[key] : match;
  });
}
