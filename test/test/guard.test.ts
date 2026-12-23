import { afterAll, afterEach, describe, expect, it } from "vitest";
import { admitEvent, completeEvent, runOnce } from "../src/events.ts";
import type { WriteTool } from "../src/guard.ts";
import { getOrder, issueRefund } from "../src/tools.ts";
import { E, REFUND, closeAll, setup, shutdown } from "./helpers.ts";

afterEach(closeAll);
afterAll(shutdown);

describe("door dedupe", () => {
  it("rejects in-flight and completed duplicates", async () => {
    const { db, clock } = await setup();
    const ev = { eventId: "e1", source: "webhook" };
    expect((await admitEvent(db, ev, clock.now())).admitted).toBe(true);
    expect(await admitEvent(db, ev, clock.now())).toEqual({
      admitted: false,
      reason: "duplicate_in_flight",
      result: null,
    });
    await completeEvent(db, "e1", "done", { ok: 1 }, clock.now());
    expect(await admitEvent(db, ev, clock.now())).toEqual({
      admitted: false,
      reason: "duplicate_done",
      result: { ok: 1 },
    });
  });

  it("lets exactly one retry reclaim a crashed worker's event after the lease", async () => {
    const { db, clock } = await setup();
    const ev = { eventId: "e2", source: "webhook" };
    await admitEvent(db, ev, clock.now());
    clock.advance(6 * 60_000);
    expect((await admitEvent(db, ev, clock.now())).admitted).toBe(true);
    expect((await admitEvent(db, ev, clock.now())).admitted).toBe(false);
  });

  it("runOnce runs the agent a single time per event id", async () => {
    const { db, clock } = await setup();
    let runs = 0;
    const ev = { eventId: "e3", source: "webhook" };
    const a = await runOnce(db, ev, clock.now, async () => ++runs);
    const b = await runOnce(db, ev, clock.now, async () => ++runs);
    expect(a.ran).toBe(true);
    expect(b.ran).toBe(false);
    expect(runs).toBe(1);
  });
});

describe("idempotency gate", () => {
  it("post-commit timeout: retry returns the saved receipt, no second refund", async () => {
    const { db, guard } = await setup();
    const r1 = await guard.write(E, issueRefund, REFUND);
    expect(r1.status).toBe("succeeded");
    expect(r1.replayed).toBe(false);
    expect(r1.output).toEqual({ order_id: "o1", refunded: 5000, total_refunded: 5000, new_version: 3 });

    const r2 = await guard.write(E, issueRefund, REFUND); // caller never saw r1
    expect(r2.status).toBe("succeeded");
    expect(r2.replayed).toBe(true);
    expect(r2.output).toEqual(r1.output);

    const order = await getOrder(db, { order_id: "o1" });
    expect(order?.version).toBe(3);
    expect(order?.status).toBe("refunded");
  });

  it("concurrent identical calls (even with reordered keys) execute once", async () => {
    const { db, guard } = await setup();
    const calls = [REFUND, REFUND, { expected_version: 2, amount: 5000, order_id: "o1" }, REFUND];
    const receipts = await Promise.all(calls.map((c) => guard.write(E, issueRefund, c)));
    expect(receipts.filter((r) => !r.replayed)).toHaveLength(1);
    expect((await getOrder(db, { order_id: "o1" }))?.version).toBe(3);
  });

  it("same key with different input is blocked as key reuse", async () => {
    const { db, guard } = await setup();
    await guard.write(E, issueRefund, REFUND, { idempotencyKey: "k1" });
    const r = await guard.write(E, issueRefund, { ...REFUND, amount: 4000 }, { idempotencyKey: "k1" });
    expect(r.status).toBe("blocked");
    expect(r.reason).toBe("idempotency_key_reuse");
    expect((await getOrder(db, { order_id: "o1" }))?.version).toBe(3);
  });
});

describe("stale-state check", () => {
  it("blocks a stale expected_version, escalates once, replay does not re-escalate", async () => {
    const { db, guard, escalated } = await setup();
    const stale = { ...REFUND, expected_version: 1 };
    const r1 = await guard.write(E, issueRefund, stale);
    expect(r1.status).toBe("blocked");
    expect(r1.reason).toBe("stale_version");
    const r2 = await guard.write(E, issueRefund, stale);
    expect(r2.replayed).toBe(true);
    expect(escalated).toHaveLength(1);

    const order = await getOrder(db, { order_id: "o1" });
    expect(order?.status).toBe("paid");
    expect(order?.version).toBe(2);

    const journal = await guard.journal("e1");
    expect(journal.map((x) => `${x.tool}:${x.status}`).sort()).toEqual([
      "escalate_to_human:succeeded",
      "issue_refund:blocked",
    ]);
  });

  it("optimistic lock catches a writer that slips in after the precheck", async () => {
    const { db, guard } = await setup();
    const blind: WriteTool = { ...issueRefund, precheck: async () => null };
    const r = await guard.write(E, blind, { ...REFUND, expected_version: 1 });
    expect(r.status).toBe("blocked");
    expect(r.reason).toBe("stale_version");
    expect((await getOrder(db, { order_id: "o1" }))?.status).toBe("paid");
  });
});

describe("ordering and ambiguity", () => {
  it("send_confirmation is blocked until the refund succeeded, then sends once", async () => {
    const { guard, sent, sendConfirmation } = await setup();
    const msg = { order_id: "o1", message: "Refunded, thanks." };
    const early = await guard.write(E, sendConfirmation, msg);
    expect(early.status).toBe("blocked");
    expect(early.reason).toBe("requires_issue_refund");
    expect(sent).toHaveLength(0);

    await guard.write(E, issueRefund, REFUND);
    expect((await guard.write(E, sendConfirmation, msg)).status).toBe("succeeded");
    await guard.write(E, sendConfirmation, msg);
    expect(sent).toHaveLength(1);
  });

  it("ambiguous external timeout becomes in_doubt, escalates, and is never re-executed", async () => {
    let calls = 0;
    const { guard, escalated, sendConfirmation } = await setup(async () => {
      calls++;
      throw new Error("timeout");
    });
    await guard.write(E, issueRefund, REFUND);
    const msg = { order_id: "o1", message: "Refunded." };
    const r1 = await guard.write(E, sendConfirmation, msg);
    expect(r1.status).toBe("in_doubt");
    expect(r1.reason).toMatch(/timeout/);
    const r2 = await guard.write(E, sendConfirmation, msg);
    expect(r2.status).toBe("in_doubt");
    expect(r2.replayed).toBe(true);
    expect(calls).toBe(1);
    expect(escalated).toHaveLength(1);
  });

  it("in-flight duplicate is in_progress; past the TTL it is in_doubt; a late success wins", async () => {
    let release = () => {};
    let calls = 0;
    const { guard, clock, sendConfirmation } = await setup(() => {
      calls++;
      return new Promise<void>((res) => (release = res));
    });
    await guard.write(E, issueRefund, REFUND);
    const msg = { order_id: "o1", message: "Refunded." };

    const first = guard.write(E, sendConfirmation, msg); // hangs in the external call
    await new Promise((r) => setTimeout(r, 20));
    expect((await guard.write(E, sendConfirmation, msg)).status).toBe("in_progress");

    clock.advance(2 * 60_000);
    const stuck = await guard.write(E, sendConfirmation, msg);
    expect(stuck.status).toBe("in_doubt");
    expect(stuck.reason).toBe("stale_in_progress");

    release();
    expect((await first).status).toBe("succeeded");
    expect(calls).toBe(1);
    const final = await guard.write(E, sendConfirmation, msg);
    expect(final.status).toBe("succeeded");
    expect(final.replayed).toBe(true);
  });

  it("invalid input is journaled as blocked and escalated", async () => {
    const { guard, escalated } = await setup();
    const r = await guard.write(E, issueRefund, { order_id: "o1", amount: -5, expected_version: 2 });
    expect(r.status).toBe("blocked");
    expect(r.reason).toBe("invalid_input");
    expect(escalated).toHaveLength(1);
    expect(await guard.journal("e1")).toHaveLength(2);
  });
});
