import { afterAll, afterEach, describe, expect, it } from "vitest";
import { getOrder, makeIssueRefund } from "../src/tools.ts";
import { E, closeAll, setup, shutdown } from "./helpers.ts";

afterEach(closeAll);
afterAll(shutdown);

const part = (order_id: string, amount: number, expected_version: number) => ({ order_id, amount, expected_version });
const budget = async (s: Awaited<ReturnType<typeof setup>>) =>
  (await s.db.query(`SELECT day, total FROM refund_budget ORDER BY day`)).rows as Array<{ day: string; total: number | string }>;

describe("per-refund limit", () => {
  it("a refund over the cap is blocked and escalated; one at the cap goes through", async () => {
    const s = await setup();
    const refund = makeIssueRefund({ maxAmount: 3000, now: s.clock.now });

    const big = await s.guard.write(E, refund, part("o1", 5000, 2));
    expect(big.status).toBe("blocked");
    expect(big.reason).toBe("exceeds_refund_limit");
    expect(s.escalated).toHaveLength(1);
    expect(await getOrder(s.db, { order_id: "o1" })).toMatchObject({ status: "paid", refunded: 0, version: 2 });
    expect(await budget(s)).toHaveLength(0);

    const ok = await s.guard.write(E, refund, part("o1", 3000, 2));
    expect(ok.status).toBe("succeeded");
    expect((await getOrder(s.db, { order_id: "o1" }))?.refunded).toBe(3000);
  });
});

describe("daily limit", () => {
  it("blocks the refund that would pass the cap, rolls it back, and resets the next UTC day", async () => {
    const s = await setup();
    const refund = makeIssueRefund({ dailyLimit: 4000, now: s.clock.now });

    expect((await s.guard.write(E, refund, part("o1", 3000, 2))).status).toBe("succeeded");
    const over = await s.guard.write(E, refund, part("o1", 2000, 3)); // 3000 + 2000 > 4000
    expect(over.status).toBe("blocked");
    expect(over.reason).toBe("daily_limit_reached");
    expect(await getOrder(s.db, { order_id: "o1" })).toMatchObject({ refunded: 3000, version: 3 }); // nothing leaked
    expect((await budget(s)).map((r) => Number(r.total))).toEqual([3000]);
    expect(s.escalated).toHaveLength(1);

    s.clock.advance(86_400_000); // next UTC day: a fresh event is allowed
    const next = await s.guard.write({ eventId: "e2" }, refund, part("o1", 2000, 3));
    expect(next.status).toBe("succeeded");
    expect((await budget(s)).map((r) => [r.day, Number(r.total)])).toEqual([
      ["2026-12-21", 3000],
      ["2026-12-22", 2000],
    ]);
  });

  it("the cap covers all orders together, and exactly reaching it is allowed", async () => {
    const s = await setup();
    await s.db.query(`INSERT INTO orders (id, amount, status, version) VALUES ('o2', 5000, 'paid', 2)`);
    const refund = makeIssueRefund({ dailyLimit: 5000, now: s.clock.now });

    expect((await s.guard.write(E, refund, part("o1", 3000, 2))).status).toBe("succeeded");
    expect((await s.guard.write(E, refund, part("o2", 3000, 2))).reason).toBe("daily_limit_reached");
    expect((await s.guard.write(E, refund, part("o2", 2000, 2))).status).toBe("succeeded"); // 5000 = cap
    expect((await budget(s)).map((r) => Number(r.total))).toEqual([5000]);
  });

  it("two refunds racing for the last of the budget: exactly one wins", async () => {
    const s = await setup();
    await s.db.query(`INSERT INTO orders (id, amount, status, version) VALUES ('o2', 5000, 'paid', 2)`);
    const refund = makeIssueRefund({ dailyLimit: 4000, now: s.clock.now });

    const [a, b] = await Promise.all([
      s.guard.write({ eventId: "eA" }, refund, part("o1", 3000, 2)),
      s.guard.write({ eventId: "eB" }, refund, part("o2", 3000, 2)),
    ]);
    expect([a.status, b.status].sort()).toEqual(["blocked", "succeeded"]);
    expect((await budget(s)).map((r) => Number(r.total))).toEqual([3000]);
  });

  it("without a daily limit the total is still tracked, never enforced", async () => {
    const s = await setup();
    const refund = makeIssueRefund({ now: s.clock.now });
    await s.guard.write(E, refund, part("o1", 2000, 2));
    await s.guard.write(E, refund, part("o1", 3000, 3));
    expect((await budget(s)).map((r) => Number(r.total))).toEqual([5000]);
  });
});
