import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { ThreadGoal } from "../../src/types";

assert.equal(process.env.COLLAB_FIXTURE_KEY, "fixture-invalid-key");
assert.equal(process.argv[2], "app-server");

const cwd = process.cwd();
const send = (message: object) => console.log(JSON.stringify(message));
const notify = (method: string, params: object) => send({ method, params });
const threads = new Set<string>();
const approvals = new Map<string, { threadId: string; turnId: string }>();
const goals = new Map<string, ThreadGoal>();
const continuations = new Set<string>();
const turns = new Map<string, string>();
const approvalTimeoutTurns = new Set<string>();

function describeThread(id: string) {
  return {
    thread: { id, cwd, createdAt: 1, updatedAt: 1, status: { type: "idle" }, turns: [] },
    cwd, model: "gpt-5.4", sandbox: "read-only", approvalPolicy: "on-request",
  };
}

function complete(threadId: string, turnId: string, text: string, status = "completed") {
  if (text) notify("item/agentMessage/delta", { threadId, turnId, itemId: randomUUID(), delta: text });
  turns.delete(threadId);
  notify("turn/completed", { threadId, turn: { id: turnId, status, error: null, items: [] } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.id === undefined) continue;
  const reply = (result: object) => send({ id: msg.id, result });
  const fail = (code: number, message: string) => send({ id: msg.id, error: { code, message } });
  const { threadId, turnId } = msg.params ?? {};
  switch (msg.method) {
    case undefined: {
      const pending = approvals.get(msg.id);
      if (!pending) break;
      approvals.delete(msg.id);
      if (turns.has(pending.threadId)) complete(pending.threadId, pending.turnId, `Fixture decision: ${msg.result?.decision}`);
      break;
    }
    case "initialize":
      reply({ userAgent: "collab-protocol-fixture/1" });
      break;
    case "thread/start": {
      const id = randomUUID();
      threads.add(id);
      reply(describeThread(id));
      break;
    }
    case "thread/resume":
      if (threads.has(threadId)) reply(describeThread(threadId));
      else fail(-32600, "Thread not found");
      break;
    case "thread/memoryMode/set":
    case "thread/name/set":
    case "thread/unsubscribe":
      reply({});
      break;
    case "thread/goal/get": {
      const goal = goals.get(threadId);
      reply({ goal: goal ?? null });
      if (goal && continuations.delete(threadId)) {
        const continuation = randomUUID();
        turns.set(threadId, continuation);
        notify("turn/started", { threadId, turn: { id: continuation, status: "inProgress", items: [] } });
        goal.status = "budgetLimited";
        goal.tokensUsed = goal.tokenBudget ?? 0;
        notify("thread/goal/updated", { threadId, turnId: continuation, goal });
        complete(threadId, continuation, "Fixture goal continuation");
      }
      break;
    }
    case "thread/goal/clear":
      reply({ cleared: goals.delete(threadId) });
      break;
    case "thread/goal/set": {
      const goal: ThreadGoal = {
        threadId, objective: msg.params.objective, status: "active",
        tokenBudget: msg.params.tokenBudget, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1,
      };
      if (msg.params.status === "paused") {
        const existing = goals.get(threadId);
        assert(existing);
        existing.status = "paused";
        reply({ goal: existing });
        break;
      }
      const active = turns.get(threadId);
      assert(active, "Goal setup must follow turn/start");
      goals.set(threadId, goal);
      reply({ goal });
      notify("thread/goal/updated", { threadId, turnId: active, goal });
      complete(threadId, active, "Fixture first goal turn");
      continuations.add(threadId);
      break;
    }
    case "turn/start": {
      const prompt = msg.params.input[0].text as string;
      if (prompt === "FIXTURE_RPC_ERROR") {
        fail(-32000, "Fixture turn/start rejected");
        break;
      }
      const active = randomUUID();
      turns.set(threadId, active);
      const turn = { id: active, status: "inProgress", error: null, items: [] };
      reply({ turn });
      notify("turn/started", { threadId, turn });
      if (prompt.startsWith("FIXTURE_RPC_APPROVAL")) {
        if (prompt === "FIXTURE_RPC_APPROVAL_TIMEOUT") approvalTimeoutTurns.add(active);
        const id = randomUUID();
        approvals.set(id, { threadId, turnId: active });
        send({ id, method: "item/commandExecution/requestApproval", params: {
          threadId, turnId: active, itemId: randomUUID(), command: "echo fixture", cwd,
        } });
      } else if (prompt === "FIXTURE_RPC_GUARDIAN") {
        notify("item/autoApprovalReview/completed", {
          threadId, turnId: active, reviewId: "fixture-review", decisionSource: "agent",
          review: { status: "denied", riskLevel: "low", userAuthorization: "unknown", rationale: "Fixture denial" },
          action: { type: "command", source: "unifiedExec", command: "echo fixture", cwd },
        });
        complete(threadId, active, "Fixture Guardian denial");
      }
      break;
    }
    case "turn/interrupt":
      reply({});
      complete(threadId, turnId, "", "interrupted");
      if (approvalTimeoutTurns.delete(turnId)) await Bun.sleep(1500);
      break;
    case "thread/approveGuardianDeniedAction":
      assert.equal(msg.params.event.id, "fixture-review");
      reply({});
      break;
    default:
      fail(-32601, `Method not found: ${msg.method}`);
  }
}
