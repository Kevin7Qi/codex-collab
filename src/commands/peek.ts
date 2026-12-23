// src/commands/peek.ts — peek command and pure formatting helpers.

import type { Turn, ThreadItem, Thread, UserMessageItem, AgentMessageItem } from "../types";

import { sanitizeForTerminal } from "../questions";
import { isOversizedReply } from "../rpc";

import {
  die,
  parseOptions,
  validateIdOrDie,
  resolveThreadIdAllowRaw,
  withClient,
  getWorkspacePaths,
} from "./shared";
import { dirHint } from "./task-outcome";

const DEFAULT_PEEK_LIMIT = 2;

const MESSAGE_TYPES = new Set(["userMessage", "agentMessage"]);

/** Items asked for at a time, while they fit in a reply. */
const PAGE_SIZE = 100;

export interface PeekSelection {
  items: ThreadItem[];
  totalItems: number;
  truncated: boolean;
}

/**
 * Flatten turns into a chronological item stream, optionally filter to message
 * types only, then take the last `limit` items.
 *
 * If the latest turn is incomplete (still running, interrupted, or failed
 * before the agent could reply), scope to that turn alone — otherwise the
 * default slice would backfill the previous turn's agent reply, making it
 * appear as a response to the current user prompt.
 */
export function selectPeekItems(
  turns: Turn[],
  limit: number,
  full: boolean,
): PeekSelection {
  const latestTurn = turns[turns.length - 1];
  const latestIncomplete = latestTurn !== undefined && latestTurn.status !== "completed";
  const sourceTurns = latestIncomplete ? [latestTurn] : turns;
  const allItems: ThreadItem[] = sourceTurns.flatMap((t) => t.items);
  const eligible = full ? allItems : allItems.filter((i) => MESSAGE_TYPES.has(i.type));
  const items = eligible.slice(-limit);
  return {
    items,
    totalItems: eligible.length,
    truncated: items.length < eligible.length,
  };
}

type Request = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/** An item without the data of an image Codex generated: megabytes of base64
 *  that say nothing here. The file it was saved to is named in `savedPath`. */
function withoutImageData(item: ThreadItem): ThreadItem {
  if (item.type !== "imageGeneration" || !("result" in item)) return item;
  const { result: _data, ...rest } = item;
  return rest as ThreadItem;
}

interface Peek {
  selection: PeekSelection;
  /** Whether the latest turn of those shown is still running. */
  running: boolean;
}

/** What `selectPeekItems` picks from the whole thread, from a listing of its
 *  items, newest first. The whole thread can be larger than a reply may be:
 *  its generated images are in it. A Codex that can leave images out does
 *  (`deferImages`, 0.180); for one that ignores that, a page too large is
 *  asked for again in smaller pieces. */
async function listPeekItems(request: Request, threadId: string, limit: number, full: boolean): Promise<Peek> {
  const latestTurns = async (limit: number) =>
    (await request("thread/turns/list", { threadId, limit, itemsView: "notLoaded" }) as { data: Turn[] }).data;
  const [latest] = await latestTurns(1);
  const items: ThreadItem[] = [];
  let totalItems = 0;
  if (!latest) return { selection: { items, totalItems, truncated: false }, running: false };
  const scope = latest.status === "completed" ? {} : { turnId: latest.id };
  // The thread is shown as it was with `latest`. A turn begun since then is in
  // the first page or not at all, and its prompt would read as following
  // `latest`'s reply.
  let begunSince: Set<string> | undefined;
  let size = PAGE_SIZE;
  for (let cursor: string | null = null; ;) {
    let page: { data: Array<{ turnId: string; item: ThreadItem }>; nextCursor?: string | null };
    try {
      page = await request("thread/items/list", { threadId, ...scope, cursor, limit: size, sortDirection: "desc", deferImages: true }) as typeof page;
    } catch (e) {
      if (!isOversizedReply(e) || size === 1) throw e;
      size = Math.max(1, Math.floor(size / 4));
      continue;
    }
    if (!begunSince) {
      const ids = (await latestTurns(PAGE_SIZE)).map((t) => t.id);
      begunSince = new Set(ids.slice(0, Math.max(0, ids.indexOf(latest.id))));
    }
    for (const { turnId, item } of page.data) {
      if (begunSince.has(turnId) || (!full && !MESSAGE_TYPES.has(item.type))) continue;
      totalItems++;
      if (items.length < limit) items.push(withoutImageData(item));
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
    size = Math.min(PAGE_SIZE, size * 2);
  }
  return { selection: { items: items.reverse(), totalItems, truncated: items.length < totalItems }, running: latest.status === "inProgress" };
}

/** The thread, without its turns, and the items to show of it. A Codex that
 *  cannot list items is asked for the whole thread. */
export async function readPeek(request: Request, threadId: string, limit: number, full: boolean): Promise<Peek & { thread: Thread }> {
  const { thread } = await request("thread/read", { threadId, includeTurns: false }) as { thread: Thread };
  try {
    return { thread, ...await listPeekItems(request, threadId, limit, full) };
  } catch (e) {
    // One item over the limit: the whole thread is over it too.
    if (isOversizedReply(e)) throw e;
    const whole = await request("thread/read", { threadId, includeTurns: true }) as { thread: Thread };
    const turns = whole.thread.turns ?? [];
    const selection = selectPeekItems(turns, limit, full);
    return { thread, selection: { ...selection, items: selection.items.map(withoutImageData) }, running: turns.at(-1)?.status === "inProgress" };
  }
}

interface PeekSimpleItem {
  type: string;
  id: string;
  text: string;
}

export interface PeekJsonOutput {
  shortId: string | null;
  threadId: string;
  name: string | null;
  cwd: string;
  items: PeekSimpleItem[] | ThreadItem[];
  totalItemsInThread: number;
  truncated: boolean;
}

function userText(item: UserMessageItem): string {
  return item.content
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("");
}

export function formatPeekJson(
  thread: Thread,
  shortId: string | null,
  items: ThreadItem[],
  totalItems: number,
  truncated: boolean,
  full: boolean,
): PeekJsonOutput {
  const renderedItems: PeekSimpleItem[] | ThreadItem[] = full
    ? items
    : items.map((i) => {
        if (i.type === "userMessage") {
          return { type: "userMessage", id: i.id, text: userText(i as UserMessageItem) };
        }
        if (i.type === "agentMessage") {
          return { type: "agentMessage", id: i.id, text: (i as AgentMessageItem).text };
        }
        return { type: i.type, id: i.id, text: "" };
      });

  return {
    shortId,
    threadId: thread.id,
    name: thread.name ?? null,
    cwd: thread.cwd,
    items: renderedItems,
    totalItemsInThread: totalItems,
    truncated,
  };
}

export function formatPeekHuman(
  thread: Thread,
  shortId: string | null,
  items: ThreadItem[],
  totalItems: number,
  truncated: boolean,
  full: boolean,
): string {
  const lines: string[] = [];
  for (const item of items) {
    switch (item.type) {
      case "userMessage":
        lines.push(`User: ${userText(item as UserMessageItem)}`);
        break;
      case "agentMessage":
        lines.push(`Codex: ${(item as AgentMessageItem).text}`);
        break;
      case "reasoning":
        lines.push(`[reasoning]: ${(item as any).summary?.join(" ") ?? ""}`);
        break;
      case "commandExecution":
        lines.push(`[command]: ${(item as any).command ?? ""}`);
        break;
      case "fileChange": {
        const changes = (item as any).changes ?? [];
        for (const c of changes) {
          lines.push(`[fileChange] ${c.path} (${c.kind?.type ?? "?"})`);
        }
        break;
      }
      case "imageGeneration":
        lines.push(`[image]: ${(item as any).savedPath ?? (item as any).status ?? ""}`);
        break;
      default:
        lines.push(`[${item.type}]`);
    }
  }
  if (truncated) {
    const flagHint = full ? "--limit" : "--limit or --full";
    lines.push("");
    lines.push(`(showing ${items.length} of ${totalItems} items — use ${flagHint} for more)`);
  }
  void shortId;
  void thread;
  // The human view renders server-side conversation content (messages,
  // command lines) straight to a terminal — strip escape sequences at the
  // boundary. --json output stays verbatim for programmatic consumers.
  return sanitizeForTerminal(lines.join("\n"));
}

export async function handlePeek(args: string[]): Promise<void> {
  const { positional, options } = parseOptions(args);
  const id = positional[0];
  if (!id) die(`Usage: codex-collab peek <id> [--limit N] [--full] [--json]\nIDs: codex-collab threads${dirHint(options)}`);
  validateIdOrDie(id);

  const ws = getWorkspacePaths(options.dir);

  // Try local index first; if not found, treat the input as a raw thread ID
  // and let the server validate it. Surface ambiguous-prefix errors immediately
  // — only "Thread not found" should fall through to the server.
  const { threadId, shortId } = resolveThreadIdAllowRaw(ws.stateDir, id);

  const limit = options.explicit.has("limit") ? options.limit : DEFAULT_PEEK_LIMIT;

  // Fetch the thread inside withClient; do all rendering / die() calls outside
  // so withClient's finally can close the broker socket cleanly.
  let thread: Thread;
  let selection: PeekSelection;
  let running: boolean;
  try {
    ({ thread, selection, running } = await withClient(
      (client) => readPeek((m, p) => client.request(m, p), threadId, limit, options.full), options.dir));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    die(`Could not read thread "${id}": ${msg}`);
  }

  if (options.json) {
    const out = formatPeekJson(
      thread,
      shortId,
      selection.items,
      selection.totalItems,
      selection.truncated,
      options.full,
    );
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  const out = formatPeekHuman(
    thread,
    shortId,
    selection.items,
    selection.totalItems,
    selection.truncated,
    options.full,
  );
  const header = `Thread: ${shortId ?? threadId}${thread.name ? ` (${thread.name})` : ""}`;
  console.log(header);
  console.log(out);

  // Note in-progress threads where the last item is a user prompt with no agent reply yet.
  const lastItem = selection.items[selection.items.length - 1];
  if (running && thread.status?.type === "active" && lastItem?.type === "userMessage") {
    console.log("");
    console.log("(thread is currently active — no agent reply yet for the last user message)");
  }
}
