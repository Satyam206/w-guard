import { afterAll, afterEach, describe, expect, it } from "vitest";
import { runAgent, type Message, type Model } from "../src/agent.ts";
import { createGuard } from "../src/guard.ts";
import { enqueue } from "../src/inbox.ts";
import { issueRefund, makeEscalateToHuman, makeSendConfirmation, orderEscalation } from "../src/tools.ts";
import { createWorker } from "../src/worker.ts";
import { E, REFUND, closeAll, setup, shutdown } from "./helpers.ts";

afterEach(closeAll);
afterAll(shutdown);

const call = (id: string, name: string, input: unknown) => ({ id, name, input });
const hang = () => new Promise<never>(() => {}); // never settles

describe("model and run deadlines", () => {
  it("a hung model call is cut off, its signal aborted, and the run fails", async () => {
    const s = await setup();
    let seen: AbortSignal | undefined;
    const model: Model = {
      next: (_m: Message[], o) => {
        seen = o?.signal;
        return hang();
      },
    };
    let error = "";
    try {
      await runAgent({ db: s.db, guard: s.guard, model, tools: [issueRefund], modelTimeoutMs: 20 }, E, "Refund o1");
    } catch (e) {
      error = String(e);
    }
    expect(error).toContain("model_timeout_20ms");
    expect(seen?.aborted).toBe(true);
  });

  it("the worker treats a hung model as a failed attempt and retries later", async () => {
    const s = await setup();
    const model: Model = { next: () => hang() };
    const worker = createWorker({
      deps: { db: s.db, guard: s.guard, model, tools: [issueRefund], now: s.clock.now, modelTimeoutMs: 20 },
    });
    await enqueue(s.db, { eventId: "e1", source: "webhook", task: "Refund o1" }, s.clock.now());
    expect(await worker.tick()).toEqual({ processed: 0, failed: 1, dead: 0 });
    const row = (await s.db.query(`SELECT status, result_json FROM events WHERE event_id = 'e1'`)).rows[0] as {
      status: string;
      result_json: string;
    };
    expect(row.status).toBe("failed");
    expect(row.result_json).toContain("model_timeout");
  });

  it("a run that exceeds maxRunMs stops between steps as timed_out", async () => {
    const s = await setup();
    let clock = 0;
    const model: Model = {
      next: async () => {
        clock += 100_000; // each model call "takes" 100 s of wall time
        return { toolCalls: [call("g", "get_order", { order_id: "o1" })] };
      },
    };
    const res = await runAgent(
      { db: s.db, guard: s.guard, model, tools: [issueRefund], maxRunMs: 150_000, nowMs: () => clock },
      E,
      "Refund o1",
    );
    expect(res.outcome).toEqual({ status: "timed_out" });
    expect(res.messages.filter((m) => m.role === "assistant")).toHaveLength(2); // 0 s and 100 s pass; 200 s stops it
  });
});

describe("tool deadlines", () => {
  async function withHangingSend(check: () => Promise<boolean | undefined>) {
    const s = await setup();
    const signals: AbortSignal[] = [];
    const tool = makeSendConfirmation((_o, _m, signal) => {
      if (signal) signals.push(signal);
      return hang();
    }, check);
    const escalated: string[] = [];
    const guard = createGuard({
      db: s.db,
      now: s.clock.now,
      toolTimeoutMs: 20,
      escalation: orderEscalation(makeEscalateToHuman(async (_o, reason) => void escalated.push(reason))),
    });
    await guard.write(E, issueRefund, REFUND);
    return { s, tool, guard, signals, escalated };
  }
  const msg = { order_id: "o1", message: "Refunded." };

  it("a hung provider call becomes in_doubt, is aborted and escalated", async () => {
    const { tool, guard, signals, escalated } = await withHangingSend(async () => undefined);
    const r = await guard.write(E, tool, msg);
    expect(r.status).toBe("in_doubt");
    expect(r.reason).toContain("send_confirmation_timeout_20ms");
    expect(signals[0]?.aborted).toBe(true);
    expect(escalated).toHaveLength(1);

    const again = await guard.write(E, tool, msg); // a retry never re-sends
    expect(again.replayed).toBe(true);
    expect(signals).toHaveLength(1);
  });

  it("a timed-out call that really went through is settled by reconcile", async () => {
    const { tool, guard } = await withHangingSend(async () => true);
    expect((await guard.write(E, tool, msg)).status).toBe("in_doubt");
    expect((await guard.reconcile([tool])).map((x) => x.outcome)).toEqual(["succeeded"]);
    const settled = await guard.write(E, tool, msg);
    expect(settled.status).toBe("succeeded");
    expect(settled.reason).toBe("reconciled");
  });

  it("refuses a tool timeout that is not below the in-progress window", async () => {
    const s = await setup();
    let error = "";
    try {
      createGuard({ db: s.db, inProgressTtlMs: 10_000, toolTimeoutMs: 10_000 });
    } catch (e) {
      error = String(e);
    }
    expect(error).toContain("toolTimeoutMs must be smaller");
  });
});
