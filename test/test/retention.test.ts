import { afterAll, afterEach, describe, expect, it } from "vitest";
import { admitEvent, completeEvent } from "../src/events.ts";
import { purgeOld } from "../src/retention.ts";
import { issueRefund, makeSendConfirmation } from "../src/tools.ts";
import { REFUND, closeAll, setup, shutdown } from "./helpers.ts";

afterEach(closeAll);
afterAll(shutdown);

const DAY = 86_400_000;
const count = async (s: Awaited<ReturnType<typeof setup>>, table: string) =>
  Number(((await s.db.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0] as { n: number | string }).n);

// Runs a finished event end to end: door -> guarded refund -> marked done.
async function finishedRun(s: Awaited<ReturnType<typeof setup>>, eventId: string, orderId: string) {
  await admitEvent(s.db, { eventId, source: "webhook" }, s.clock.now());
  await s.guard.write({ eventId }, issueRefund, { ...REFUND, order_id: orderId });
  await completeEvent(s.db, eventId, "done", { ok: true }, s.clock.now());
}

describe("retention", () => {
  it("purges old finished runs, receipts and events together; keeps recent ones", async () => {
    const s = await setup();
    await s.db.query(`INSERT INTO orders (id, amount, status, version) VALUES ('o2', 5000, 'paid', 2)`);
    await finishedRun(s, "old", "o1");
    s.clock.advance(40 * DAY);
    await finishedRun(s, "recent", "o2");

    const r = await purgeOld(s.db, s.clock.now(), 30 * DAY);
    expect(r).toEqual({ executions: 1, events: 1 });
    expect(await count(s, "events")).toBe(1);
    expect(await count(s, "tool_executions")).toBe(1);
    expect((await s.guard.journal("recent")).length).toBe(1);
    expect((await s.guard.journal("old")).length).toBe(0);
  });

  it("keeps an old run that still has an unresolved in-doubt receipt", async () => {
    const s = await setup(async () => {
      throw new Error("timeout");
    });
    await admitEvent(s.db, { eventId: "e1", source: "webhook" }, s.clock.now());
    await s.guard.write({ eventId: "e1" }, issueRefund, REFUND);
    await s.guard.write({ eventId: "e1" }, s.sendConfirmation, { order_id: "o1", message: "Refunded." });
    await completeEvent(s.db, "e1", "done", { ok: true }, s.clock.now());

    s.clock.advance(60 * DAY);
    expect(await purgeOld(s.db, s.clock.now(), 30 * DAY)).toEqual({ executions: 0, events: 0 });
    expect(await count(s, "events")).toBe(1);
    expect((await s.guard.inDoubt()).length).toBe(1);
  });

  it("keeps old events that are still processing", async () => {
    const s = await setup();
    await admitEvent(s.db, { eventId: "stuck", source: "webhook" }, s.clock.now());
    s.clock.advance(60 * DAY);
    expect(await purgeOld(s.db, s.clock.now(), 30 * DAY)).toEqual({ executions: 0, events: 0 });
    expect(await count(s, "events")).toBe(1);
  });
});

// makeSendConfirmation is imported so a future change to its signature breaks this file loudly
void makeSendConfirmation;
