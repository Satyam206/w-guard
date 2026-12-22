import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { Message, ModelReply } from "../src/agent.ts";
import { admitEvent } from "../src/events.ts";
import { enqueue } from "../src/inbox.ts";
import { purgeOld } from "../src/retention.ts";
import { getOrder, issueRefund } from "../src/tools.ts";
import { createWorker, deadLetters } from "../src/worker.ts";
import { closeAll, setup, shutdown } from "./helpers.ts";

afterEach(closeAll);
afterAll(shutdown);

const call = (id: string, name: string, input: unknown) => ({ id, name, input });
const steps = (): ModelReply[] => [
  { toolCalls: [call("g", "get_order", { order_id: "o1" })] },
  { toolCalls: [call("r", "issue_refund", { order_id: "o1", amount: 5000, expected_version: 2 })] },
  { toolCalls: [call("c", "send_confirmation", { order_id: "o1", message: "Refunded." })] },
  { text: "done", toolCalls: [] },
];

// A scripted model that throws on its first `failures` calls, then plays the happy script.
function flaky(failures: number) {
  const model = {
    calls: 0,
    attempts: 0,
    script: steps(),
    pos: 0,
    async next(m: Message[]): Promise<ModelReply> {
      model.calls++;
      if (m.length === 1) {
        // first call of a fresh run
        model.attempts++;
        model.pos = 0;
        if (model.attempts <= failures) throw new Error("llm down");
      }
      return model.script[model.pos++]!;
    },
  };
  return model;
}

async function make(failures = 0, opts: { maxAttempts?: number; backoffMs?: number; onDead?: never } = {}) {
  const s = await setup();
  const model = flaky(failures);
  const dead: Array<{ eventId: string; attempts: number; error: string }> = [];
  const worker = createWorker({
    deps: { db: s.db, guard: s.guard, model, tools: [issueRefund, s.sendConfirmation], now: s.clock.now },
    maxAttempts: opts.maxAttempts ?? 5,
    backoffMs: opts.backoffMs ?? 30_000,
    onDead: async (d) => void dead.push(d),
  });
  const send = (eventId: string) =>
    enqueue(s.db, { eventId, source: "webhook", task: "Refund order o1 in full." }, s.clock.now());
  return { s, model, worker, dead, send };
}

describe("worker", () => {
  it("processes an inbox event once and ignores it afterwards", async () => {
    const { s, worker, send } = await make();
    expect(await send("e1")).toBe(true);
    expect(await worker.tick()).toEqual({ processed: 1, failed: 0, dead: 0 });
    expect((await getOrder(s.db, { order_id: "o1" }))?.status).toBe("refunded");
    expect(await worker.tick()).toEqual({ processed: 0, failed: 0, dead: 0 });
  });

  it("enqueue is atomic: a duplicate event id is rejected", async () => {
    const { s, send } = await make();
    expect(await send("e1")).toBe(true);
    expect(await send("e1")).toBe(false);
    expect((await s.db.query(`SELECT 1 FROM inbox`)).rows).toHaveLength(1);
  });

  it("a failed event is retried only after the backoff, then succeeds", async () => {
    const { s, model, worker, send } = await make(1);
    await send("e1");
    expect(await worker.tick()).toEqual({ processed: 0, failed: 1, dead: 0 });
    expect(await worker.tick()).toEqual({ processed: 0, failed: 0, dead: 0 }); // still backing off

    s.clock.advance(31_000);
    expect(await worker.tick()).toEqual({ processed: 1, failed: 0, dead: 0 });
    expect((await getOrder(s.db, { order_id: "o1" }))?.status).toBe("refunded");
    expect(model.attempts).toBe(2);
    expect(s.sent).toHaveLength(1);
  });

  it("gives up after maxAttempts: alerts once, stops retrying, lists the dead letter", async () => {
    const { s, worker, dead, send } = await make(99, { maxAttempts: 3, backoffMs: 0 });
    await send("e1");
    await worker.tick();
    await worker.tick();
    expect(dead).toHaveLength(0);
    expect(await worker.tick()).toEqual({ processed: 0, failed: 1, dead: 1 });
    expect(dead).toEqual([{ eventId: "e1", attempts: 3, error: "llm down" }]);

    expect(await worker.tick()).toEqual({ processed: 0, failed: 0, dead: 0 }); // parked
    const letters = await deadLetters(s.db, s.clock.now(), 3);
    expect(letters.map((l) => [l.event_id, l.attempts, l.error])).toEqual([["e1", 3, "Error: llm down"]]);
    expect((await getOrder(s.db, { order_id: "o1" }))?.status).toBe("paid");
  });

  it("two workers on the same event: exactly one runs it", async () => {
    const s = await setup();
    const model = flaky(0);
    const deps = { db: s.db, guard: s.guard, model, tools: [issueRefund, s.sendConfirmation], now: s.clock.now };
    const w1 = createWorker({ deps });
    const w2 = createWorker({ deps });
    await enqueue(s.db, { eventId: "e1", source: "webhook", task: "Refund order o1 in full." }, s.clock.now());

    const [a, b] = await Promise.all([w1.tick(), w2.tick()]);
    expect(a.processed + b.processed).toBe(1);
    expect(model.attempts).toBe(1);
    expect(s.sent).toHaveLength(1);
  });

  it("an event whose worker died is picked up again after the lease", async () => {
    const { s, model, worker, send } = await make();
    await send("e1");
    await admitEvent(s.db, { eventId: "e1", source: "webhook" }, s.clock.now()); // claimed, then the worker died
    expect((await worker.tick()).processed).toBe(0); // lease still valid
    s.clock.advance(6 * 60_000);
    expect((await worker.tick()).processed).toBe(1);
    expect(model.attempts).toBe(1);
  });

  it("a purged event is not resurrected from the inbox", async () => {
    const { s, model, worker, send } = await make();
    await send("e1");
    await worker.tick();
    s.clock.advance(40 * 86_400_000);
    await purgeOld(s.db, s.clock.now(), 30 * 86_400_000);
    expect((await s.db.query(`SELECT 1 FROM inbox`)).rows).toHaveLength(0);
    expect((await worker.tick()).processed).toBe(0);
    expect(model.attempts).toBe(1);
  });

  it("start() polls in the background and stop() waits for the tick in flight", async () => {
    const { s, worker, send } = await make();
    await send("e1");
    const polling = worker.start(10);
    for (let i = 0; i < 200; i++) {
      const row = (await s.db.query(`SELECT status FROM events WHERE event_id = 'e1'`)).rows[0] as
        | { status: string }
        | undefined;
      if (row?.status === "done") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await polling.stop();
    expect((await getOrder(s.db, { order_id: "o1" }))?.status).toBe("refunded");
  });
});
