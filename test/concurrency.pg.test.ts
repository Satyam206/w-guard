import { afterAll, afterEach, describe, expect, it } from "vitest";
import { admitEvent } from "../src/events.ts";
import { getOrder, issueRefund } from "../src/tools.ts";
import { E, REFUND, closeAll, setup, shutdown } from "./helpers.ts";

// Real concurrent writers need a real server. SQLite serializes everything, so
// these only run when TEST_DATABASE_URL points at a disposable Postgres:
//   TEST_DATABASE_URL=postgres://user:pass@localhost:5432/guard_test npm test
afterEach(closeAll);
afterAll(shutdown);

describe.skipIf(!process.env.TEST_DATABASE_URL)("real Postgres concurrency", () => {
  it("20 concurrent deliveries of one event: exactly one is admitted", async () => {
    const { db, clock } = await setup();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => admitEvent(db, { eventId: "e1", source: "webhook" }, clock.now())),
    );
    expect(results.filter((r) => r.admitted)).toHaveLength(1);
  });

  it("20 concurrent identical refunds: one executes, nobody double-refunds", async () => {
    const { db, guard } = await setup();
    const receipts = await Promise.all(
      Array.from({ length: 20 }, () => guard.write(E, issueRefund, REFUND)),
    );
    expect(receipts.filter((r) => !r.replayed)).toHaveLength(1);
    // Losers see either the saved receipt or "in_progress" while the winner is still committing.
    expect(receipts.every((r) => r.status === "succeeded" || r.status === "in_progress")).toBe(true);
    expect((await getOrder(db, { order_id: "o1" }))?.version).toBe(3);
  });

  it("two runs race on one order with different events: one refunds, the other is stale-blocked", async () => {
    const { db, guard } = await setup();
    const [a, b] = await Promise.all([
      guard.write({ eventId: "eA" }, issueRefund, REFUND),
      guard.write({ eventId: "eB" }, issueRefund, REFUND),
    ]);
    expect([a.status, b.status].sort()).toEqual(["blocked", "succeeded"]);
    expect([a.reason, b.reason].filter(Boolean)).toEqual(["stale_version"]);
    const order = await getOrder(db, { order_id: "o1" });
    expect(order?.version).toBe(3);
    expect(order?.status).toBe("refunded");
  });
});
