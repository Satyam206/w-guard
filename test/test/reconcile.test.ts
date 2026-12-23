import { afterAll, afterEach, describe, expect, it } from "vitest";
import { getOrder, issueRefund, makeSendConfirmation } from "../src/tools.ts";
import { E, REFUND, closeAll, setup, shutdown } from "./helpers.ts";

afterEach(closeAll);
afterAll(shutdown);

const msg = { order_id: "o1", message: "Refunded." };

// A confirmation tool whose send always times out, with a controllable provider lookup.
async function timedOut(check: () => Promise<boolean | undefined>) {
  const s = await setup();
  let sends = 0;
  const tool = makeSendConfirmation(async () => {
    sends++;
    throw new Error("timeout");
  }, check);
  await s.guard.write(E, issueRefund, REFUND);
  const first = await s.guard.write(E, tool, msg);
  expect(first.status).toBe("in_doubt");
  return { s, tool, sends: () => sends };
}

describe("reconcile in-doubt calls", () => {
  it("provider says it was sent: receipt settles as succeeded, nothing re-sent", async () => {
    const { s, tool, sends } = await timedOut(async () => true);
    expect((await s.guard.inDoubt()).map((r) => r.tool)).toEqual(["send_confirmation"]);

    const results = await s.guard.reconcile([issueRefund, tool]);
    expect(results.map((r) => r.outcome)).toEqual(["succeeded"]);

    const again = await s.guard.write(E, tool, msg);
    expect(again.status).toBe("succeeded");
    expect(again.reason).toBe("reconciled");
    expect(again.replayed).toBe(true);
    expect(sends()).toBe(1);
    expect(await s.guard.inDoubt()).toHaveLength(0);
  });

  it("provider says it was not sent: settles as blocked, still never re-executed", async () => {
    const { s, tool, sends } = await timedOut(async () => false);
    await s.guard.reconcile([tool]);
    const again = await s.guard.write(E, tool, msg);
    expect(again.status).toBe("blocked");
    expect(again.reason).toBe("reconciled_not_executed");
    expect(sends()).toBe(1);
  });

  it("provider cannot tell, or throws: stays in doubt for a human", async () => {
    const unsure = await timedOut(async () => undefined);
    expect((await unsure.s.guard.reconcile([unsure.tool])).map((r) => r.outcome)).toEqual(["unknown"]);
    expect(await unsure.s.guard.inDoubt()).toHaveLength(1);
    await closeAll();

    const broken = await timedOut(async () => {
      throw new Error("provider down");
    });
    expect((await broken.s.guard.reconcile([broken.tool])).map((r) => r.outcome)).toEqual(["unknown"]);
    expect((await broken.s.guard.write(E, broken.tool, msg)).status).toBe("in_doubt");
  });

  it("tools without a reconcile hook are skipped, not guessed", async () => {
    const { s, tool } = await timedOut(async () => true);
    expect((await s.guard.reconcile([issueRefund])).map((r) => r.outcome)).toEqual(["skipped"]);
    expect((await s.guard.write(E, tool, msg)).status).toBe("in_doubt");
  });

  it("a worker that died before committing a refund: provably untouched order is settled not_executed", async () => {
    const s = await setup();
    // Simulate the crash: claim row written, transaction never ran.
    await s.db.query(
      `INSERT INTO tool_executions (idempotency_key, event_id, tool, subject, input_hash, input_json, status, created_at)
       VALUES ('k-crash', 'e1', 'issue_refund', 'o1', 'x', $1, 'started', $2)`,
      [JSON.stringify(REFUND), s.clock.now()],
    );
    expect(await s.guard.inDoubt()).toHaveLength(0); // still within the in-progress window
    expect(await s.guard.reconcile([issueRefund])).toEqual([]);

    s.clock.advance(2 * 60_000);
    expect(await s.guard.inDoubt()).toHaveLength(1);
    const results = await s.guard.reconcile([issueRefund]);
    expect(results.map((r) => r.outcome)).toEqual(["not_executed"]);
    expect((await getOrder(s.db, { order_id: "o1" }))?.status).toBe("paid");
  });

  it("a stale claim on an order that has since changed is left for a human", async () => {
    const s = await setup();
    await s.db.query(
      `INSERT INTO tool_executions (idempotency_key, event_id, tool, subject, input_hash, input_json, status, created_at)
       VALUES ('k-crash', 'e1', 'issue_refund', 'o1', 'x', $1, 'started', $2)`,
      [JSON.stringify(REFUND), s.clock.now()],
    );
    await s.db.query(`UPDATE orders SET version = version + 1 WHERE id = 'o1'`);
    s.clock.advance(2 * 60_000);
    expect((await s.guard.reconcile([issueRefund])).map((r) => r.outcome)).toEqual(["unknown"]);
    expect((await s.guard.inDoubt()).map((r) => r.reason)).toEqual(["stale_in_progress"]);
  });
});
