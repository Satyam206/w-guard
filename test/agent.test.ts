import { afterAll, afterEach, describe, expect, it } from "vitest";
import { handleEvent, runAgent, type Message, type Model, type ModelReply } from "../src/agent.ts";
import { getOrder, issueRefund } from "../src/tools.ts";
import { E, closeAll, setup, shutdown } from "./helpers.ts";

afterEach(closeAll);
afterAll(shutdown);

// A scripted stand-in for the LLM. Each step is a fixed reply or a function of the transcript.
type Step = ModelReply | ((messages: Message[]) => ModelReply | Promise<ModelReply>);
function scripted(steps: Step[]) {
  let i = 0;
  const model = {
    calls: 0,
    async next(messages: Message[]): Promise<ModelReply> {
      model.calls++;
      const step = steps[i++];
      if (!step) throw new Error("script exhausted");
      return typeof step === "function" ? step(messages) : step;
    },
  };
  return model;
}

const toolResults = (ms: Message[]) => ms.flatMap((m) => (m.role === "tool" ? [JSON.parse(m.content)] : []));
const lastResult = (ms: Message[]) => toolResults(ms).at(-1);
const call = (id: string, name: string, input: unknown) => ({ id, name, input });
const getOrderCall = call("g", "get_order", { order_id: "o1" });
const refundFrom = (m: Message[]): ModelReply => {
  const o = lastResult(m);
  return {
    toolCalls: [call("r", "issue_refund", { order_id: "o1", amount: o.amount, expected_version: o.version })],
  };
};
const confirmCall = call("c", "send_confirmation", { order_id: "o1", message: "Your refund is on its way." });

describe("agent loop", () => {
  it("happy path: read, refund, confirm, finish", async () => {
    const s = await setup();
    const model = scripted([
      { toolCalls: [getOrderCall] },
      refundFrom,
      { toolCalls: [confirmCall] },
      { text: "Refund issued and customer notified.", toolCalls: [] },
    ]);
    const res = await runAgent({ db: s.db, guard: s.guard, model, tools: [issueRefund, s.sendConfirmation] }, E, "Refund o1");
    expect(res.outcome).toEqual({ status: "completed", text: "Refund issued and customer notified." });
    expect((await getOrder(s.db, { order_id: "o1" }))?.status).toBe("refunded");
    expect(s.sent).toHaveLength(1);
    expect(s.escalated).toHaveLength(0);
  });

  it("duplicate webhook: the model is never called for the second delivery", async () => {
    const s = await setup();
    const model = scripted([{ text: "ok", toolCalls: [] }]);
    const deps = { db: s.db, guard: s.guard, model, tools: [issueRefund, s.sendConfirmation], now: s.clock.now };
    const event = { eventId: "wh-1", source: "webhook", task: "Refund o1" };
    const a = await handleEvent(deps, event);
    const b = await handleEvent(deps, event);
    expect(a.ran).toBe(true);
    expect(b.ran).toBe(false);
    expect(model.calls).toBe(1);
  });

  it("the model repeating a refund call is replayed, not executed twice", async () => {
    const s = await setup();
    const same = call("r", "issue_refund", { order_id: "o1", amount: 5000, expected_version: 2 });
    const model = scripted([
      { toolCalls: [getOrderCall] },
      { toolCalls: [same] },
      { toolCalls: [{ ...same, id: "r2" }] },
      { text: "done", toolCalls: [] },
    ]);
    const res = await runAgent({ db: s.db, guard: s.guard, model, tools: [issueRefund, s.sendConfirmation] }, E, "Refund o1");
    expect(res.outcome.status).toBe("completed");
    expect(toolResults(res.messages)[2].status).toBe("succeeded");
    expect((await getOrder(s.db, { order_id: "o1" }))?.version).toBe(3);
    expect(await s.guard.journal("e1")).toHaveLength(1);
  });

  it("order changes after the model read it: write blocked, run escalated, nothing refunded", async () => {
    const s = await setup();
    const model = scripted([
      { toolCalls: [getOrderCall] },
      async (m) => {
        await s.db.query(`UPDATE orders SET version = version + 1 WHERE id = 'o1'`); // someone else writes
        return refundFrom(m);
      },
      { toolCalls: [confirmCall] },
    ]);
    const res = await runAgent({ db: s.db, guard: s.guard, model, tools: [issueRefund, s.sendConfirmation] }, E, "Refund o1");
    expect(res.outcome.status === "escalated" ? res.outcome.receipt.reason : null).toBe("stale_version");
    const order = await getOrder(s.db, { order_id: "o1" });
    expect(order?.status).toBe("paid");
    expect(order?.version).toBe(3);
    expect(s.escalated).toHaveLength(1);
    expect(s.sent).toHaveLength(0);
    expect(model.calls).toBe(2);
  });

  it("confirmation attempted before the refund: blocked, escalated, nothing sent", async () => {
    const s = await setup();
    const model = scripted([{ toolCalls: [confirmCall] }]);
    const res = await runAgent({ db: s.db, guard: s.guard, model, tools: [issueRefund, s.sendConfirmation] }, E, "Refund o1");
    expect(res.outcome.status === "escalated" ? res.outcome.receipt.reason : null).toBe("requires_issue_refund");
    expect(s.sent).toHaveLength(0);
    expect(s.escalated).toHaveLength(1);
  });

  it("confirmation API times out: run ends escalated with the receipt in_doubt", async () => {
    const s = await setup(async () => {
      throw new Error("timeout");
    });
    const model = scripted([{ toolCalls: [getOrderCall] }, refundFrom, { toolCalls: [confirmCall] }]);
    const res = await runAgent({ db: s.db, guard: s.guard, model, tools: [issueRefund, s.sendConfirmation] }, E, "Refund o1");
    expect(res.outcome.status === "escalated" ? res.outcome.receipt.status : null).toBe("in_doubt");
    expect((await getOrder(s.db, { order_id: "o1" }))?.status).toBe("refunded");
    expect(s.escalated).toHaveLength(1);
  });

  it("unknown tool and malformed arguments go back to the model without paging a human", async () => {
    const s = await setup();
    const model = scripted([
      { toolCalls: [call("x", "delete_order", { order_id: "o1" })] },
      { toolCalls: [call("y", "issue_refund", { order_id: "o1", amount: "5000", expected_version: 2 })] },
      { toolCalls: [call("z", "issue_refund", { order_id: "o1", amount: 5000, expected_version: 2 })] },
      { text: "done", toolCalls: [] },
    ]);
    const res = await runAgent({ db: s.db, guard: s.guard, model, tools: [issueRefund, s.sendConfirmation] }, E, "Refund o1");
    expect(res.outcome.status).toBe("completed");
    const results = toolResults(res.messages);
    expect(results[0]).toEqual({ error: "unknown_tool:delete_order" });
    expect(results[1].error).toBe("invalid_input");
    expect(results[2].status).toBe("succeeded");
    expect(s.escalated).toHaveLength(0);
    expect(await s.guard.journal("e1")).toHaveLength(1); // the bad call never reached the ledger
  });

  it("a model that never finishes is cut off at max steps", async () => {
    const s = await setup();
    const model: Model = { next: async () => ({ toolCalls: [getOrderCall] }) };
    const res = await runAgent({ db: s.db, guard: s.guard, model, tools: [issueRefund], maxSteps: 3 }, E, "Refund o1");
    expect(res.outcome).toEqual({ status: "max_steps" });
  });
});
