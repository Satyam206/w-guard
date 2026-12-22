import { afterAll, afterEach, describe, expect, it } from "vitest";
import { getOrder, issueRefund } from "../src/tools.ts";
import { E, REFUND, closeAll, setup, shutdown } from "./helpers.ts";

afterEach(closeAll);
afterAll(shutdown);

const part = (amount: number, expected_version: number) => ({ order_id: "o1", amount, expected_version });

describe("partial refunds", () => {
  it("two partials add up; the order is 'refunded' only when the total reaches the amount", async () => {
    const { db, guard } = await setup();
    const a = await guard.write(E, issueRefund, part(2000, 2));
    expect(a.status).toBe("succeeded");
    expect(a.output).toEqual({ order_id: "o1", refunded: 2000, total_refunded: 2000, new_version: 3 });
    let order = await getOrder(db, { order_id: "o1" });
    expect(order).toMatchObject({ status: "paid", refunded: 2000, version: 3 });

    const b = await guard.write(E, issueRefund, part(3000, 3));
    expect(b.output).toEqual({ order_id: "o1", refunded: 3000, total_refunded: 5000, new_version: 4 });
    order = await getOrder(db, { order_id: "o1" });
    expect(order).toMatchObject({ status: "refunded", refunded: 5000, version: 4 });
  });

  it("over-refunding is blocked and escalated, nothing changes", async () => {
    const { db, guard, escalated } = await setup();
    const r = await guard.write(E, issueRefund, part(6000, 2));
    expect(r.status).toBe("blocked");
    expect(r.reason).toBe("exceeds_refundable");
    expect(escalated).toHaveLength(1);
    expect(await getOrder(db, { order_id: "o1" })).toMatchObject({ status: "paid", refunded: 0, version: 2 });
  });

  it("a refund larger than what is still refundable is blocked", async () => {
    const { db, guard } = await setup();
    await guard.write(E, issueRefund, part(2000, 2));
    const r = await guard.write(E, issueRefund, part(4000, 3)); // only 3000 left
    expect(r.status).toBe("blocked");
    expect(r.reason).toBe("exceeds_refundable");
    expect((await getOrder(db, { order_id: "o1" }))?.refunded).toBe(2000);
  });

  it("a retry of the same partial refund replays; it does not refund twice", async () => {
    const { db, guard } = await setup();
    await guard.write(E, issueRefund, part(2000, 2));
    const again = await guard.write(E, issueRefund, part(2000, 2));
    expect(again.status).toBe("succeeded");
    expect(again.replayed).toBe(true);
    expect((await getOrder(db, { order_id: "o1" }))?.refunded).toBe(2000);
  });

  it("two runs racing with the same version: one partial refund lands, the other is stale-blocked", async () => {
    const { db, guard } = await setup();
    const [a, b] = await Promise.all([
      guard.write({ eventId: "eA" }, issueRefund, part(2000, 2)),
      guard.write({ eventId: "eB" }, issueRefund, part(2000, 2)),
    ]);
    expect([a.status, b.status].sort()).toEqual(["blocked", "succeeded"]);
    expect((await getOrder(db, { order_id: "o1" }))?.refunded).toBe(2000);
  });

  it("a fully refunded order cannot be refunded again", async () => {
    const { db, guard } = await setup();
    await guard.write(E, issueRefund, REFUND);
    const r = await guard.write(E, issueRefund, { order_id: "o1", amount: 100, expected_version: 3 });
    expect(r.status).toBe("blocked");
    expect(r.reason).toBe("not_refundable");
    expect((await getOrder(db, { order_id: "o1" }))?.refunded).toBe(5000);
  });
});
