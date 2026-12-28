// src/claude-channel.ts — one address per Codex thread, and its mailbox
//
// A Codex thread that messages Claude Code gets one address for as long as
// it has somebody to talk to: codex(<thread>-<workspace>). Claude sends to it
// whenever it has something for the thread — the reply to a message, or an
// update of its own later — and every message is written to the thread's
// mailbox on disk before anything else, so nothing is lost while Codex is
// not running. A task (claude-tasks.ts) is Codex's receipt for one message
// it sent: its reply is the first message the session it went to sends back
// after delivery, read from the mailbox. Nothing has to be tagged, and one
// reply that answers two messages answers both.
//
// The addresses are held by one detached process per workspace, the channel
// host (`channel-host`, private; commands/channel.ts). It keeps a thread's
// address while a Claude session the thread has talked to is running, and
// exits once it holds none; the next task starts it again, under the same
// names, with the same mailboxes. Each address is a socket of the host's and
// an entry in Claude Code's session registry under a tiny process of its own
// (the registry has one entry per pid) whose stdin is a pipe from the host:
// it cannot outlive the host.
//
// Mailbox files are written to a temporary name and linked into place, so a
// reader never sees half a message and two messages never share a name. All
// of it is readable inside Codex's sandbox, and written only outside it.

import { spawn } from "node:child_process";
import { closeSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import { randomBytes } from "node:crypto";
import { bunOptions } from "./bun-options";
import { config, mailboxRoot, workspaceHash } from "./config";
import { verifyMailboxDir } from "./questions";
import { acquireLockAsync, acquireLockSync } from "./lock";
import { spawnEnv } from "./claude-sessions";
import { isCodexCollabSocket, procIdentity, entryProcStart, sessionsDir, workspaceSuffix, type ProcIdentity } from "./claude-registry";
import { isCollabPipe, localAddress } from "./local-ipc";
import { replaceFileSync } from "./atomic-replace";

/** A Codex thread id as Codex hands it to its shell: a UUID. Every path built
 *  from one goes through this, since an id comes from the environment. */
export function isThreadId(id: unknown): id is string {
  return typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
}

/** The part of a thread id an address shows: its last eight hex digits. A
 *  Codex thread id is a UUIDv7, whose first eight digits are a clock that
 *  moves every 65 seconds — two threads started a minute apart would share
 *  them — while its last are random. */
export function threadTag(threadId: string): string {
  return threadId.replace(/-/g, "").slice(-8);
}

/** The thread's address in Claude Code's registry, which is also its name
 *  there: the thread, and the workspace (the same suffix as the broker's
 *  front door and thread peers, so every address from one checkout is
 *  recognizably from it). */
export function channelName(cwd: string, threadId: string): string {
  return `codex(${threadTag(threadId)}-${workspaceSuffix(cwd)})`;
}

/** The socket behind a thread's address. Under the temp root, where every
 *  codex-collab process recognizes it as ours (`isCodexCollabSocket`), and
 *  short enough for a unix socket path wherever the home directory is. */
export function channelSocketPath(cwd: string, threadId: string): string {
  return localAddress(mailboxRoot(), `thread-${threadTag(threadId)}-${workspaceHash(cwd).slice(0, 8)}`, cwd);
}

function addressFile(stateDir: string, threadId: string): string {
  return join(threadDir(stateDir, threadId), "address.json");
}

/** What the host keeps about a thread's address between its runs: the
 *  socket it has used, and when it was last in use. */
interface AddressRecord {
  socketPath?: string;
  lastActiveAt?: number;
}

function readAddress(stateDir: string, threadId: string): AddressRecord {
  try {
    const a = JSON.parse(readFileSync(addressFile(stateDir, threadId), "utf-8"));
    return a && typeof a === "object" ? a as AddressRecord : {};
  } catch {
    return {};
  }
}

function writeAddress(stateDir: string, threadId: string, record: AddressRecord): void {
  const file = addressFile(stateDir, threadId);
  mkdirSync(threadDir(stateDir, threadId), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record) + "\n", { mode: 0o600 });
  replaceFileSync(tmp, file);
}

/** The socket a thread's address has used, as its host recorded it. */
export function recordedSocketPath(stateDir: string, threadId: string): string | null {
  const { socketPath } = readAddress(stateDir, threadId);
  if (typeof socketPath !== "string") return null;
  return (process.platform === "win32" ? isCollabPipe(socketPath, `thread-${threadTag(threadId)}-`) : isAbsolute(socketPath) && socketPath.endsWith(".sock"))
    ? socketPath : null;
}

/** Record the socket a thread's address uses. For the host alone. */
export function recordSocketPath(stateDir: string, threadId: string, socketPath: string): void {
  writeAddress(stateDir, threadId, { ...readAddress(stateDir, threadId), socketPath });
}

/** Record when the thread's address was last in use. For the host alone. */
export function recordActivity(stateDir: string, threadId: string, at: number = Date.now()): void {
  writeAddress(stateDir, threadId, { ...readAddress(stateDir, threadId), lastActiveAt: at });
}

/** When the thread's address was last in use, as far as what is on disk
 *  tells: its host's record, or the latest message to it. 0 for never. */
export function lastActivityOf(stateDir: string, threadId: string): number {
  const recorded = readAddress(stateDir, threadId).lastActiveAt;
  const ids = messageIdsSince(stateDir, threadId);
  const latest = ids.length > 0 ? Number(ids[ids.length - 1].slice(0, 13)) : 0;
  return Math.max(typeof recorded === "number" && Number.isFinite(recorded) ? recorded : 0, latest);
}

/** How long an address stays open with nothing passing through it, by
 *  default: a day. `config address-idle` sets it, in seconds, or `off`. */
export const DEFAULT_ADDRESS_IDLE_SEC = 24 * 3600;

/** The idle limit in milliseconds as the user set it, or null for none. */
export function addressIdleMs(setting: unknown): number | null {
  if (setting === "off") return null;
  const n = Number(setting);
  return setting !== undefined && Number.isInteger(n) && n > 0 ? n * 1000 : DEFAULT_ADDRESS_IDLE_SEC * 1000;
}

/** The socket for a thread's address: the one it has used before, for as
 *  long as its folder is still privately ours, so that the `uds:` address
 *  Claude has been shown — which is where Claude Code sends a reply — stays
 *  the thread's whatever the environment of the host that opens it now.
 *  (The temp root follows TMPDIR, which differs between processes.) A folder
 *  that went, as temp space does on a restart, is made again; one that is no
 *  longer private is not used. Else the path this host would choose. */
export function threadSocketPath(stateDir: string, cwd: string, threadId: string): string {
  const recorded = recordedSocketPath(stateDir, threadId);
  if (recorded) {
    if (process.platform === "win32") return recorded;
    try {
      mkdirSync(dirname(recorded), { recursive: true, mode: 0o700 });
      verifyMailboxDir(dirname(recorded));
      return recorded;
    } catch { /* not ours to use any more */ }
  }
  return channelSocketPath(cwd, threadId);
}

/** Where the host takes requests. A client finds it through the host's
 *  state file, never by working the path out: the temp root follows TMPDIR,
 *  which differs between the processes that may ask. */
export function hostControlPath(cwd: string): string {
  return localAddress(mailboxRoot(), `channels-${workspaceHash(cwd).slice(0, 12)}`, cwd);
}

export function channelsDir(stateDir: string): string {
  return join(stateDir, "channels");
}

function threadDir(stateDir: string, threadId: string): string {
  if (!isThreadId(threadId)) throw new Error(`Not a Codex thread id: ${threadId}`);
  return join(channelsDir(stateDir), threadId);
}

export function inboxDir(stateDir: string, threadId: string): string {
  return join(threadDir(stateDir, threadId), "inbox");
}

// ─── The mailbox ─────────────────────────────────────────────────────────────

/** One message to the thread, as the host received it. `id` sorts by
 *  arrival: the time in milliseconds, then a random part. */
export interface ChannelMessage {
  id: string;
  at: string;
  fromName: string;
  /** The socket the sender said replies go to: who sent it. */
  replyPath: string;
  text: string;
  /** For a notice of codex-collab's own (`writeNotice`), the task it is
   *  about. A message Claude sends never has one. */
  about?: string;
}

/** The name a notice of codex-collab's own goes under. */
export const NOTICE_FROM = "codex-collab";

/** Whether a message is a notice of codex-collab's own about a task. */
export function isNotice(m: ChannelMessage): boolean {
  return typeof m.about === "string";
}

/** Tell the thread what became of one of its tasks that no reply will tell
 *  it of: kept with the messages, it reaches Codex the ways they do. Written
 *  only by a task's receiver: the channel host writes a message only as
 *  Claude sent it, and never one with `about`. */
export function writeNotice(stateDir: string, threadId: string, taskId: string, text: string, now: number = Date.now()): ChannelMessage {
  return writeMessage(stateDir, threadId, { fromName: NOTICE_FROM, replyPath: "", text, about: taskId }, now);
}

/** The thread's notices about a task, oldest first. */
export function noticesAbout(stateDir: string, threadId: string, taskId: string): ChannelMessage[] {
  return messagesSince(stateDir, threadId).filter((m) => m.about === taskId);
}

const MESSAGE_FILE = /^(\d{13})-[0-9a-f]{8}\.json$/;

/** The last id this process gave a message: the millisecond, and a count
 *  within it. */
let lastIdMs = 0;
let idSeq = 0;

/** A message id: the millisecond, then a count within it and two random
 *  bytes. Two messages one process writes in one millisecond — an answer and
 *  its postscript — keep the order they came in, which is the order a reply
 *  is found by; the random bytes keep two writers apart. */
function nextMessageId(now: number): string {
  const ms = Math.floor(now);
  if (ms === lastIdMs) idSeq = (idSeq + 1) & 0xffff;
  else { lastIdMs = ms; idSeq = 0; }
  return `${String(ms).padStart(13, "0")}-${idSeq.toString(16).padStart(4, "0")}${randomBytes(2).toString("hex")}`;
}

/** Store a message in the thread's mailbox and return it as stored. */
export function writeMessage(stateDir: string, threadId: string, fields: Omit<ChannelMessage, "id" | "at">, now: number = Date.now()): ChannelMessage {
  const dir = inboxDir(stateDir, threadId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (;;) {
    const id = nextMessageId(now);
    const msg: ChannelMessage = { id, at: new Date(now).toISOString(), ...fields };
    const tmp = join(dir, `.${id}.${process.pid}.tmp`);
    // The messages are the user's work: theirs alone to read.
    writeFileSync(tmp, JSON.stringify(msg) + "\n", { mode: 0o600 });
    try {
      // A link fails where a name is taken, which a rename would overwrite.
      linkSync(tmp, join(dir, `${id}.json`));
      return msg;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    } finally {
      try { unlinkSync(tmp); } catch { /* gone */ }
    }
  }
}

/** The ids of the thread's messages that arrived at or after `sinceMs`,
 *  oldest first. */
export function messageIdsSince(stateDir: string, threadId: string, sinceMs = 0): string[] {
  let files: string[];
  try {
    files = readdirSync(inboxDir(stateDir, threadId));
  } catch {
    return [];
  }
  const from = String(Math.max(0, Math.floor(sinceMs))).padStart(13, "0");
  return files
    .filter((f) => { const m = MESSAGE_FILE.exec(f); return !!m && m[1] >= from; })
    .map((f) => f.slice(0, -".json".length))
    .sort();
}

/** One message, or null when it is not there (or unreadable). */
export function readMessage(stateDir: string, threadId: string, id: string): ChannelMessage | null {
  if (!/^\d{13}-[0-9a-f]{8}$/.test(id)) return null;
  try {
    const m = JSON.parse(readFileSync(join(inboxDir(stateDir, threadId), `${id}.json`), "utf-8"));
    return m && typeof m.id === "string" && typeof m.text === "string" && typeof m.fromName === "string" && typeof m.replyPath === "string" && (m.about === undefined || typeof m.about === "string") ? m as ChannelMessage : null;
  } catch {
    return null;
  }
}

/** The thread's messages since `sinceMs`, oldest first. */
export function messagesSince(stateDir: string, threadId: string, sinceMs = 0): ChannelMessage[] {
  return messageIdsSince(stateDir, threadId, sinceMs)
    .map((id) => readMessage(stateDir, threadId, id))
    .filter((m): m is ChannelMessage => m !== null);
}

// ─── Handing messages to Codex ───────────────────────────────────────────────
//
// A message reaches Codex once, whichever route shows it first: a hook in one
// of the thread's turns (commands/hook.ts), or a command whose output had it.
// Each is claimed with a marker made only if absent, so two hooks that run
// at once — parallel tool calls — never both hand the same message over.

function deliveredDir(stateDir: string, threadId: string): string {
  return join(threadDir(stateDir, threadId), "delivered");
}

/** Claim a message for handing to Codex: true when this call claimed it,
 *  false when it was already claimed (or cannot be — a sandbox that keeps the
 *  state dir read-only — in which case it is somebody else's to hand over). */
export function claimDelivery(stateDir: string, threadId: string, id: string): boolean {
  if (!/^\d{13}-[0-9a-f]{8}$/.test(id)) return false;
  try {
    mkdirSync(deliveredDir(stateDir, threadId), { recursive: true, mode: 0o700 });
    closeSync(openSync(join(deliveredDir(stateDir, threadId), id), "wx", 0o600));
    return true;
  } catch {
    return false;
  }
}

/** Give a claim back: what was claimed never reached Codex after all. */
export function releaseDelivery(stateDir: string, threadId: string, id: string): void {
  if (!/^\d{13}-[0-9a-f]{8}$/.test(id)) return;
  try { unlinkSync(join(deliveredDir(stateDir, threadId), id)); } catch { /* not claimed */ }
}

export function isDelivered(stateDir: string, threadId: string, id: string): boolean {
  try {
    statSync(join(deliveredDir(stateDir, threadId), id));
    return true;
  } catch {
    return false;
  }
}

/** Claim every message every mailbox holds now, in every workspace: what
 *  the hooks, turned on, are not to hand over — it went out through `send`
 *  and `task`, or was there to be read. Returns how many were claimed. */
export function claimEveryMessage(root: string = join(config.dataDir, "workspaces")): number {
  let workspaces: string[];
  try {
    workspaces = readdirSync(root);
  } catch {
    return 0;
  }
  let claimed = 0;
  for (const w of workspaces) {
    const dir = join(root, w);
    let threads: string[] = [];
    try { threads = readdirSync(channelsDir(dir)).filter(isThreadId); } catch { /* no mailboxes */ }
    for (const threadId of threads) {
      for (const id of messageIdsSince(dir, threadId)) if (claimDelivery(dir, threadId, id)) claimed++;
    }
  }
  return claimed;
}

/** The state dirs holding a mailbox of this thread: one per workspace it
 *  sent from (`send -d` can name another), found by looking. */
export function threadStateDirs(threadId: string, root: string = join(config.dataDir, "workspaces")): string[] {
  if (!isThreadId(threadId)) return [];
  let workspaces: string[];
  try {
    workspaces = readdirSync(root);
  } catch {
    return [];
  }
  return workspaces
    .map((w) => join(root, w))
    .filter((dir) => { try { return statSync(join(channelsDir(dir), threadId)).isDirectory(); } catch { return false; } });
}

/** Watch the thread's mailbox for the first message since `sinceMs` that
 *  `accept` takes; every other message is shown to `onOther` once. One look
 *  every `pollMs`, a listing of a small directory; `lookNow()` makes one at
 *  once and returns what it found, for a caller about to decide that nothing
 *  came — a reply that landed since the last look is still the reply.
 *  `skip`: messages of that first millisecond that came before the watch,
 *  passed over without a word. */
export function watchInbox(
  stateDir: string,
  threadId: string,
  sinceMs: number,
  accept: (m: ChannelMessage) => boolean,
  opts: { pollMs?: number; onOther?: (m: ChannelMessage) => void; skip?: Iterable<string> } = {},
): { message: Promise<ChannelMessage>; lookNow(): ChannelMessage | null; stop(): void } {
  const pollMs = opts.pollMs ?? (Number(process.env.CODEX_COLLAB_INBOX_POLL_MS) || 1000);
  const seen = new Set<string>(opts.skip ?? []);
  let found: ChannelMessage | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const stop = () => { if (timer) clearInterval(timer); timer = null; };
  let resolveMessage!: (m: ChannelMessage) => void;
  const message = new Promise<ChannelMessage>((resolve) => { resolveMessage = resolve; });
  const lookNow = (): ChannelMessage | null => {
    if (found) return found;
    for (const id of messageIdsSince(stateDir, threadId, sinceMs)) {
      if (seen.has(id)) continue;
      const m = readMessage(stateDir, threadId, id);
      // Unreadable now is no verdict: looked at again next time.
      if (!m) continue;
      seen.add(id);
      if (accept(m)) {
        found = m;
        stop();
        resolveMessage(m);
        return m;
      }
      try { opts.onOther?.(m); } catch { /* a note, not the wait */ }
    }
    return null;
  };
  timer = setInterval(lookNow, pollMs);
  lookNow();
  return { message, lookNow, stop };
}

// ─── Who the thread talks to ─────────────────────────────────────────────────

/** A Claude Code session the thread has talked to: one it sent a message,
 *  or one that sent it one. While any of them runs, the address stays. */
export interface Contact {
  name: string;
  pid: number;
  sessionId: string | null;
  procStart: string | null;
  socketPath: string;
}

export function isContact(v: unknown): v is Contact {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  return typeof c.name === "string" && typeof c.pid === "number" && Number.isInteger(c.pid) && c.pid > 0
    && (c.sessionId === null || typeof c.sessionId === "string")
    && (c.procStart === null || typeof c.procStart === "string")
    && typeof c.socketPath === "string";
}

/** The same session, as far as two records of it tell: by its session id
 *  where both have one, which Claude Code keeps when it brings a background
 *  session back as a new process; else by its process. */
export function sameContact(a: Contact, b: Contact): boolean {
  return a.sessionId && b.sessionId ? a.sessionId === b.sessionId : a.pid === b.pid && a.procStart === b.procStart;
}

function contactsFile(stateDir: string, threadId: string): string {
  return join(threadDir(stateDir, threadId), "contacts.json");
}

/** The thread's contacts as last written, [] when none are. */
export function loadContacts(stateDir: string, threadId: string): Contact[] {
  try {
    const parsed = JSON.parse(readFileSync(contactsFile(stateDir, threadId), "utf-8"));
    return Array.isArray(parsed) ? parsed.filter(isContact) : [];
  } catch {
    return [];
  }
}

/** Write the thread's contacts. For the host alone, the file's one writer. */
export function saveContacts(stateDir: string, threadId: string, contacts: Contact[]): void {
  const file = contactsFile(stateDir, threadId);
  mkdirSync(threadDir(stateDir, threadId), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(contacts) + "\n", { mode: 0o600 });
  replaceFileSync(tmp, file);
}

/** Claude Code's registry entries, codex-collab's own left out: what a
 *  contact is looked for in. Read once per look, for every thread. */
export function claudeEntries(): Record<string, unknown>[] {
  let files: string[];
  try {
    files = readdirSync(sessionsDir());
  } catch {
    return [];
  }
  const entries: Record<string, unknown>[] = [];
  for (const file of files) {
    if (!/^\d+\.json$/.test(file)) continue;
    try {
      const e = JSON.parse(readFileSync(join(sessionsDir(), file), "utf-8"));
      if (!e || typeof e !== "object" || e.pid !== Number(file.slice(0, -".json".length))) continue;
      if (isCodexCollabSocket(e.messagingSocketPath)) continue;
      entries.push(e);
    } catch { /* being rewritten: the next look reads it */ }
  }
  return entries;
}

/** Whether a contact is running: an entry of its session id, or of its very
 *  process (Claude Code gives a session a new id on /clear), whose process is
 *  not verifiably gone. */
export function contactRunning(c: Contact, entries: Record<string, unknown>[], identify: typeof procIdentity = procIdentity): boolean {
  return entries.some((e) => {
    const same = (!!c.sessionId && e.sessionId === c.sessionId)
      || (e.pid === c.pid && (c.procStart === null || entryProcStart(e) === c.procStart));
    return same && identify(e) !== "dead";
  });
}

/** The contact behind a reply address: the registry entry whose socket it is. */
export function contactAt(replyPath: string, entries: Record<string, unknown>[]): Contact | null {
  const e = entries.find((x) => x.messagingSocketPath === replyPath);
  if (!e || typeof e.pid !== "number") return null;
  return {
    name: typeof e.name === "string" ? e.name : "a Claude Code session",
    pid: e.pid,
    sessionId: typeof e.sessionId === "string" ? e.sessionId : null,
    procStart: entryProcStart(e),
    socketPath: replyPath,
  };
}

// ─── Reaching the host ───────────────────────────────────────────────────────

/** What the running host wrote about itself once it was ready. */
export interface HostState {
  pid: number;
  procStart: string | null;
  pidDomain: string | null;
  control: string;
  startedAt: string;
}

export function hostStateFile(stateDir: string): string {
  return join(channelsDir(stateDir), "host.json");
}

export function readHostState(stateDir: string): HostState | null {
  try {
    const s = JSON.parse(readFileSync(hostStateFile(stateDir), "utf-8"));
    return s && typeof s.pid === "number" && typeof s.control === "string" ? s as HostState : null;
  } catch {
    return null;
  }
}

/** The workspace's addresses are one host's at a time: a host claims them
 *  before it opens anything, and lets go when it exits. Its state comes
 *  later, once it is ready, so the claim is what a host still getting ready
 *  is known by. */
export interface HostClaim {
  pid: number;
  procStart: string | null;
  pidDomain: string | null;
  startedAt: string;
}

export function hostClaimFile(stateDir: string): string {
  return join(channelsDir(stateDir), "host.claim");
}

export function readHostClaim(stateDir: string): HostClaim | null {
  try {
    const c = JSON.parse(readFileSync(hostClaimFile(stateDir), "utf-8"));
    return c && typeof c.pid === "number" ? c as HostClaim : null;
  } catch {
    return null;
  }
}

/** Whether the process a host's state or claim names is still that host. */
export function hostIdentity(host: { pid: number; procStart?: string | null; pidDomain?: string | null } | null, identify: typeof procIdentity = procIdentity): ProcIdentity {
  if (!host) return "dead";
  return identify({ pid: host.pid, ...(host.procStart ? { procStart: host.procStart } : {}), ...(host.pidDomain ? { pidDomain: host.pidDomain } : {}) });
}

/** Claim the workspace's addresses for `me`. Null once they are its; else
 *  the claim of the host that has them, which is running (or cannot be
 *  checked from here, and is left alone all the same). A claim whose host
 *  has gone is taken over. Under a lock of its own, so that of two hosts
 *  starting at once one sees the other's claim. */
export function claimHost(stateDir: string, me: HostClaim, identify: typeof procIdentity = procIdentity): HostClaim | null {
  const release = acquireLockSync(join(channelsDir(stateDir), "host.claim.lock"), { staleThresholdMs: 10_000 });
  try {
    const held = readHostClaim(stateDir);
    if (held && held.pid !== me.pid && hostIdentity(held, identify) !== "dead") return held;
    const tmp = `${hostClaimFile(stateDir)}.${me.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(me) + "\n", { mode: 0o600 });
    replaceFileSync(tmp, hostClaimFile(stateDir));
    return null;
  } finally {
    release();
  }
}

/** Let go of the workspace's addresses, if `pid` has them. */
export function releaseHostClaim(stateDir: string, pid: number): void {
  if (readHostClaim(stateDir)?.pid !== pid) return;
  try { unlinkSync(hostClaimFile(stateDir)); } catch { /* gone */ }
}

/** The host took a request, or could be reached with one, and said nothing in
 *  the time it had. */
class HostSilent extends Error {}

/** One request to the host: a line out, a line back. Rejects when nothing
 *  answers within `timeoutMs`. */
export function askHost(control: string, request: Record<string, unknown>, timeoutMs = 5000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let settled = false;
    const done = (err: Error | null, value?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(value!);
    };
    const sock = connect({ path: control }, () => sock.write(JSON.stringify(request) + "\n"));
    const timer = setTimeout(() => done(new HostSilent(`the channel host did not answer within ${timeoutMs / 1000}s`)), timeoutMs);
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buffer += chunk;
      const idx = buffer.indexOf("\n");
      if (idx === -1) {
        if (buffer.length > 64 * 1024) done(new Error("the channel host's answer was too long"));
        return;
      }
      try {
        const parsed = JSON.parse(buffer.slice(0, idx));
        if (parsed && typeof parsed === "object") done(null, parsed);
        else done(new Error("the channel host answered with something other than an object"));
      } catch (e) {
        done(e instanceof Error ? e : new Error(String(e)));
      }
    });
    sock.on("error", (e) => done(e));
    sock.on("close", () => done(new Error("the channel host closed the connection without answering")));
  });
}

/** Ask the workspace's channel host to wake the thread for what was just
 *  written to its mailbox (a notice: `writeNotice`). False when no host
 *  answered: the hooks still hand it over, at the thread's next turn. */
export async function wakeThroughHost(stateDir: string, threadId: string, timeoutMs = 3000): Promise<boolean> {
  const state = readHostState(stateDir);
  if (!state) return false;
  try {
    return (await askHost(state.control, { op: "wake", threadId }, timeoutMs)).ok === true;
  } catch {
    return false;
  }
}

/** The host refused a request it understood: asking again will not help. */
export class ChannelRefused extends Error {}

/** How long a client waits for a host it started to be ready. (The variable
 *  is a test seam.) */
const HOST_START_TIMEOUT_MS = Number(process.env.CODEX_COLLAB_CHANNEL_START_MS) || 15_000;

/** How long a running host may take to answer before it is replaced. One held
 *  up by a slow machine answers late, and its replacement would start on the
 *  same machine, from nothing. */
const HOST_ANSWER_TIMEOUT_MS = 12_000;
/** How long such a host is looked at once more before it goes: it may have
 *  come to while another task had the lock. */
const HOST_PROBE_MS = 1000;
/** How long a host that did not answer gets to end by itself. */
const HOST_STOP_GRACE_MS = 1000;
/** All that opening an address may take, a replacement included. Past it the
 *  task gets an address of its own, and there must be time left to deliver
 *  the message from there (RECEIVER_HANDSHAKE_TIMEOUT_MS, 30 s). */
const OPEN_TIMEOUT_MS = 24_000;

/** Open the thread's address, starting the workspace's host if none is
 *  running, and add `contact` to the sessions it talks to. Resolves with the
 *  address once Claude can send to it. `start` launches a host (detached);
 *  the default runs this CLI's `channel-host`. `answerMs` and `timeoutMs`
 *  are test seams. */
export async function openChannel(
  stateDir: string,
  cwd: string,
  threadId: string,
  contact: Contact,
  opts: { start?: (cwd: string, stateDir: string) => void; answerMs?: number; timeoutMs?: number } = {},
): Promise<{ name: string; socketPath: string }> {
  if (!isThreadId(threadId)) throw new ChannelRefused(`Not a Codex thread id: ${threadId}`);
  const answerMs = opts.answerMs ?? HOST_ANSWER_TIMEOUT_MS;
  const openBy = Date.now() + (opts.timeoutMs ?? OPEN_TIMEOUT_MS);
  const left = () => Math.max(0, openBy - Date.now());
  /** The host that had its time and said nothing. */
  let silent: HostState | null = null;
  const ask = async (timeoutMs = 5000): Promise<{ name: string; socketPath: string } | null> => {
    const state = readHostState(stateDir);
    if (!state || left() === 0) return null;
    const hadItsTime = state.pid === silent?.pid && state.startedAt === silent.startedAt;
    const waitMs = Math.min(hadItsTime ? HOST_PROBE_MS : timeoutMs, left());
    let answer: Record<string, unknown>;
    try {
      answer = await askHost(state.control, { op: "open", threadId, contact }, waitMs);
    } catch (e) {
      if (e instanceof HostSilent && waitMs >= answerMs) silent = state;
      return null;
    }
    if (answer.ok === true && typeof answer.name === "string" && typeof answer.socketPath === "string") {
      return { name: answer.name, socketPath: answer.socketPath };
    }
    throw new ChannelRefused(typeof answer.error === "string" ? answer.error : "the channel host refused to open the address");
  };
  const first = await ask(answerMs);
  if (first) return first;

  // One starter at a time: two tasks of one workspace starting a host each
  // would have two processes claim the same names.
  mkdirSync(channelsDir(stateDir), { recursive: true, mode: 0o700 });
  // An attempt at the lock takes 70 ms at most.
  const release = await acquireLockAsync(join(channelsDir(stateDir), "host.lock"), { staleThresholdMs: 30_000, maxAttempts: Math.ceil(left() / 70) + 1 });
  // Let go of on the way out too — a receiver that ends while it waits here
  // would leave the next one waiting out the lock's staleness — and once:
  // a second release could remove a lock another process holds by then.
  let held = true;
  const letGo = () => { if (held) { held = false; release(); } };
  process.once("exit", letGo);
  try {
    const again = await ask();
    if (again) return again;
    // A host still getting ready, which a task that went before it was
    // started: waited for as long as its starter would have.
    const starting = readHostClaim(stateDir);
    if (starting && hostIdentity(starting) === "live") {
      const deadline = Math.min(Date.parse(starting.startedAt) + HOST_START_TIMEOUT_MS, openBy);
      while (Date.now() < deadline) {
        await Bun.sleep(50);
        const opened = await ask();
        if (opened) return opened;
      }
    }
    if (left() === 0) throw new Error("the channel host did not answer in time");
    // A host that does not answer is stopped or stuck, and its addresses
    // reach nobody: it goes, so that a new one can take the names. That is
    // the one whose state is written, and one that claimed the addresses
    // and is still not ready. A pid that is no longer that host is left
    // alone, and one this process cannot check is not replaced: two hosts
    // would take each other's sockets.
    for (const stale of [readHostState(stateDir), readHostClaim(stateDir)]) {
      const identity = () => hostIdentity(stale);
      if (identity() === "unverifiable") throw new Error(`the channel host (pid ${stale!.pid}) does not answer, and cannot be checked from here`);
      if (identity() === "live") {
        try { process.kill(stale!.pid, "SIGTERM"); } catch { /* gone */ }
        const until = Date.now() + HOST_STOP_GRACE_MS;
        while (Date.now() < until && identity() === "live") await Bun.sleep(50);
        if (identity() === "live") { try { process.kill(stale!.pid, "SIGKILL"); } catch { /* gone */ } }
      }
    }
    try { unlinkSync(hostStateFile(stateDir)); } catch { /* none */ }
    (opts.start ?? startHost)(cwd, stateDir);
    const startedAt = Date.now();
    const deadline = Math.min(startedAt + HOST_START_TIMEOUT_MS, openBy);
    while (Date.now() < deadline) {
      await Bun.sleep(50);
      const opened = await ask();
      if (opened) return opened;
    }
    throw new Error(`the channel host did not start within ${Math.round((Date.now() - startedAt) / 1000)}s (its log: ${hostLogFile(stateDir)})`);
  } finally {
    process.off("exit", letGo);
    letGo();
  }
}

export function hostLogFile(stateDir: string): string {
  return join(channelsDir(stateDir), "host.log");
}

/** Start the workspace's host, detached: in its own process group, with no
 *  terminal, so that it outlives the task that started it, and with Codex's
 *  and Claude Code's markers dropped from its environment, since it is
 *  nobody's command. Its log is kept short: it starts afresh past 1 MB. */
export function startHost(cwd: string, stateDir: string, cli: string = process.argv[1]): void {
  const log = hostLogFile(stateDir);
  try { if (statSync(log).size > 1024 * 1024) unlinkSync(log); } catch { /* none yet */ }
  const fd = openSync(log, "a", 0o600);
  try {
    const child = spawn(process.execPath, [...bunOptions(), "run", cli, "channel-host", "--dir", cwd], {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: spawnEnv(),
      windowsHide: true,
    });
    child.unref();
  } finally {
    closeSync(fd);
  }
}

/** Remove what the thread mailboxes keep past `maxAgeMs`: old messages, and
 *  the folder of a thread with no messages left and nobody to talk to.
 *  Returns how many messages went. */
export function sweepChannels(stateDir: string, maxAgeMs: number, now: number = Date.now(), open: ReadonlySet<string> = new Set()): number {
  let threads: string[];
  try {
    threads = readdirSync(channelsDir(stateDir)).filter(isThreadId);
  } catch {
    return 0;
  }
  const cutoff = String(Math.max(0, now - maxAgeMs)).padStart(13, "0");
  let removed = 0;
  for (const threadId of threads) {
    const dir = inboxDir(stateDir, threadId);
    let files: string[] = [];
    try { files = readdirSync(dir); } catch { /* none */ }
    for (const f of files) {
      const m = MESSAGE_FILE.exec(f);
      // A temporary file left by a writer that died is old by its own clock.
      const old = m ? m[1] < cutoff : f.endsWith(".tmp") && isOlderThan(join(dir, f), maxAgeMs, now);
      if (!old) continue;
      try { unlinkSync(join(dir, f)); if (m) removed++; } catch { /* gone */ }
    }
    // A delivery marker is named after its message, and goes with it.
    const claims = deliveredDir(stateDir, threadId);
    let marks: string[] = [];
    try { marks = readdirSync(claims); } catch { /* none */ }
    for (const f of marks) {
      if (/^\d{13}-/.test(f) && f.slice(0, 13) < cutoff) { try { unlinkSync(join(claims, f)); } catch { /* gone */ } }
    }
    try { rmdirSync(claims); } catch { /* not empty, or none */ }
    if (open.has(threadId) || loadContacts(stateDir, threadId).length > 0) continue;
    // Nothing left in its mailbox, and nobody it talks to: the thread's
    // folder goes, its contacts and recorded socket with it — no session is
    // left that knows the address.
    try { rmdirSync(dir); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") continue; /* messages left */ }
    try { unlinkSync(contactsFile(stateDir, threadId)); } catch { /* none */ }
    try { unlinkSync(addressFile(stateDir, threadId)); } catch { /* none */ }
    try { rmdirSync(threadDir(stateDir, threadId)); } catch { /* not empty */ }
  }
  return removed;
}

function isOlderThan(path: string, ms: number, now: number): boolean {
  try {
    return now - statSync(path).mtimeMs > ms;
  } catch {
    return false;
  }
}
