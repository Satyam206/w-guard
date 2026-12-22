import type { Db } from "./db.ts";
import { runOnce } from "./events.ts";
import { withTimeout } from "./timeout.ts";
import type { Guard, Receipt, WriteTool } from "./guard.ts";
import { getOrder } from "./tools.ts";

// Provider-neutral shapes. A real LLM adapter maps these to its own API.
export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}
export type Message =
  | { role: "user"; content: string }
  | { role: "assistant"; text?: string; toolCalls: ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };
export interface ModelReply {
  text?: string;
  toolCalls: ToolCall[];
}
export interface Model {
  // `signal` aborts when the call exceeds its deadline; pass it to your HTTP client to cancel the request.
  next(messages: Message[], opts?: { signal?: AbortSignal }): Promise<ModelReply>;
}

export type AgentOutcome =
  | { status: "completed"; text: string }
  | { status: "escalated"; receipt: Receipt } // a write was blocked or in doubt; the guard already paged a human
  | { status: "in_progress"; receipt: Receipt } // another worker holds this write
  | { status: "max_steps" }
  | { status: "timed_out" }; // the run exceeded maxRunMs between steps; nothing is left half-done

export interface AgentDeps {
  db: Db;
  guard: Guard;
  model: Model;
  tools: WriteTool[]; // writes exposed to the LLM; get_order is built in; escalation is guard-only
  maxSteps?: number;
  modelTimeoutMs?: number; // deadline per model call (default 60 s)
  maxRunMs?: number; // deadline for the whole run, checked between steps (default 120 s)
  nowMs?: () => number; // injectable clock for maxRunMs (default Date.now)
}

// Policy (plain code, no LLM judgement): the first write that is not 'succeeded' ends the run.
// The model never improvises around a block, a stale record or an ambiguous timeout.
// Malformed arguments are the one exception: they have no side effects, so the model gets
// the error back and may fix them without paging a human.
export async function runAgent(
  deps: AgentDeps,
  ctx: { eventId: string },
  task: string,
): Promise<{ outcome: AgentOutcome; messages: Message[] }> {
  const writes = new Map(deps.tools.map((t) => [t.name, t]));
  const maxSteps = deps.maxSteps ?? 12;
  const modelTimeoutMs = deps.modelTimeoutMs ?? 60_000;
  const maxRunMs = deps.maxRunMs ?? 120_000;
  const nowMs = deps.nowMs ?? Date.now;
  const startedAt = nowMs();
  const messages: Message[] = [{ role: "user", content: task }];

  async function runCall(call: ToolCall): Promise<{ content: unknown; stop?: AgentOutcome }> {
    if (call.name === "get_order") {
      try {
        const order = await getOrder(deps.db, call.input);
        return { content: order ?? { error: "order_not_found" } };
      } catch (err) {
        return { content: { error: "invalid_input", detail: errorText(err) } };
      }
    }

    const tool = writes.get(call.name);
    if (!tool) return { content: { error: `unknown_tool:${call.name}` } };

    const parsed = tool.input.safeParse(call.input);
    if (!parsed.success) return { content: { error: "invalid_input", detail: errorText(parsed.error) } };

    const receipt = await deps.guard.write(ctx, tool, call.input);
    const content = { status: receipt.status, reason: receipt.reason, output: receipt.output };
    if (receipt.status === "succeeded") return { content };
    const status = receipt.status === "in_progress" ? "in_progress" : "escalated";
    return { content, stop: { status, receipt } };
  }

  for (let step = 0; step < maxSteps; step++) {
    if (nowMs() - startedAt > maxRunMs) return { outcome: { status: "timed_out" }, messages };
    const reply = await withTimeout(modelTimeoutMs, "model", (signal) => deps.model.next(messages, { signal }));
    messages.push({ role: "assistant", text: reply.text, toolCalls: reply.toolCalls });
    if (reply.toolCalls.length === 0) {
      return { outcome: { status: "completed", text: reply.text ?? "" }, messages };
    }
    for (const call of reply.toolCalls) {
      const result = await runCall(call);
      messages.push({ role: "tool", toolCallId: call.id, content: JSON.stringify(result.content) });
      if (result.stop) return { outcome: result.stop, messages };
    }
  }
  return { outcome: { status: "max_steps" }, messages };
}

// Door + agent: the LLM only wakes up for the first delivery of an event.
// 'in_progress' throws on purpose: the event is marked failed, so the webhook provider's
// retry can reclaim it later and find the write resolved (or in_doubt and escalated).
export async function handleEvent(
  deps: AgentDeps & { now: () => string },
  event: { eventId: string; source: string; task: string },
) {
  return runOnce(deps.db, event, deps.now, async () => {
    const { outcome } = await runAgent(deps, { eventId: event.eventId }, event.task);
    if (outcome.status === "in_progress") throw new Error("write_in_progress");
    if (outcome.status === "timed_out") throw new Error("run_timeout"); // retried by the worker; writes replay safely
    return outcome;
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
