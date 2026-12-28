// Runnable demo of src/lite.ts against a fake payment provider. No network, no API keys.
//
//   DATABASE_URL=postgres://user:pass@localhost:5432/scratch npm run demo
//
// It only touches the write_guard_actions table (rows it creates are deleted at the end).
// Use a scratch database anyway. Exit code is 1 if any check below fails.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { ensureSchema, guard, GuardError, listInDoubt, resolve } from "../src/lite.ts";

if (!process.env.DATABASE_URL) {
  console.error("Set DATABASE_URL to a scratch Postgres database, e.g.\n  DATABASE_URL=postgres://postgres:pw@localhost:5432/postgres npm run demo");
  process.exit(1);
}

// ---- a fake provider -------------------------------------------------------------------------
type Refund = { id: string; approvalId: string; amountCents: number };
const provider = {
  refunds: [] as Refund[],
  lag: false, // when true, lookups cannot see refunds yet (read-after-write lag)
  async refund(approvalId: string, amountCents: number, opts: { thenTimeout?: boolean; delayMs?: number } = {}): Promise<Refund> {
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    const r = { id: `re_${provider.refunds.length + 1}`, approvalId, amountCents };
    provider.refunds.push(r); // the money moves here
    if (opts.thenTimeout) throw Object.assign(new Error("request timed out"), { code: "ETIMEDOUT" }); // but we never hear back
    return r;
  },
  async find(approvalId: string): Promise<Refund | undefined> {
    return provider.lag ? undefined : provider.refunds.find((r) => r.approvalId === approvalId);
  },
};

// ---- tiny output helpers ---------------------------------------------------------------------
let failures = 0;
const check = (label: string, ok: boolean) => {
  if (!ok) failures++;
  console.log(`   ${ok ? "PASS" : "FAIL"}  ${label}`);
};
const section = (title: string) => console.log(`\n${title}`);
const outcome = (p: Promise<{ status: string }>) =>
  p.then(
    (r) => r.status,
    (e: unknown) => (e instanceof GuardError ? e.code : `error: ${(e as Error).message}`),
  );

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const run = randomUUID().slice(0, 8); // keeps this run's keys apart from anything else in the table
const reset = () => (provider.refunds.length = 0);

try {
  await ensureSchema(pool);

  // 1 -----------------------------------------------------------------------------------------
  section("1. The same refund submitted twice (retry, double click, redelivered webhook)");
  reset();
  const approval1 = `appr-${run}-1`;
  const refundOnce = () =>
    guard({
      pool,
      key: `refund:${approval1}`,
      payload: { refundApprovalId: approval1, orderId: "o1", amountCents: 2000 },
      fn: () => provider.refund(approval1, 2000),
    });
  const first = await outcome(refundOnce());
  const second = await outcome(refundOnce());
  console.log(`   first call: ${first}, second call: ${second}`);
  check("provider moved money once", provider.refunds.length === 1);

  // 2 -----------------------------------------------------------------------------------------
  section("2. Ten callers at the same instant");
  reset();
  const approval2 = `appr-${run}-2`;
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      outcome(
        guard({
          pool,
          key: `refund:${approval2}`,
          payload: { refundApprovalId: approval2, orderId: "o2", amountCents: 5000 },
          fn: () => provider.refund(approval2, 5000, { delayMs: 200 }),
        }),
      ),
    ),
  );
  const tally = results.reduce<Record<string, number>>((t, s) => ((t[s] = (t[s] ?? 0) + 1), t), {});
  console.log(`   outcomes: ${JSON.stringify(tally)}`);
  check("provider moved money once", provider.refunds.length === 1);
  check("exactly one caller executed it", tally.executed === 1);

  // 3 -----------------------------------------------------------------------------------------
  section("3. Two separate $20 partial refunds on the same order, a week apart");
  reset();
  const [a, b] = [`appr-${run}-3a`, `appr-${run}-3b`];
  const byApproval = (id: string) =>
    guard({ pool, key: `refund:${id}`, payload: { refundApprovalId: id, orderId: "o3", amountCents: 2000 }, fn: () => provider.refund(id, 2000) });
  console.log(`   key = refund:\${refundApprovalId}  ->  ${await outcome(byApproval(a))}, ${await outcome(byApproval(b))}`);
  check("both refunds were sent", provider.refunds.length === 2);

  reset();
  const byOrderAndAmount = (id: string) =>
    guard({ pool, key: `refund:o3-${run}:2000`, payload: { orderId: "o3", amountCents: 2000 }, fn: () => provider.refund(id, 2000) });
  console.log(`   key = refund:\${orderId}:\${amount}  ->  ${await outcome(byOrderAndAmount(a))}, ${await outcome(byOrderAndAmount(b))}   (what NOT to do)`);
  check("with the order+amount key the second real refund was swallowed", provider.refunds.length === 1);

  // 4 -----------------------------------------------------------------------------------------
  section("4. The provider processed the refund but the response timed out");
  reset();
  const approval4 = `appr-${run}-4`;
  let calls4 = 0;
  const timedOut = () =>
    guard({
      pool,
      key: `refund:${approval4}`,
      payload: { refundApprovalId: approval4, orderId: "o4", amountCents: 3000 },
      fn: () => (calls4++, provider.refund(approval4, 3000, { thenTimeout: true })),
      reconcile: async () => {
        const r = await provider.find(approval4);
        return r ? { found: true as const, result: r } : { found: false as const };
      },
    });
  const t1 = await outcome(timedOut());
  const t2 = await outcome(timedOut());
  console.log(`   first call: ${t1} (fn threw a timeout, reconcile found the refund), retry: ${t2}`);
  check("fn ran once, not again after the timeout", calls4 === 1);
  check("provider moved money once", provider.refunds.length === 1);

  // 5 -----------------------------------------------------------------------------------------
  section("5. Timeout, and the provider's lookup cannot see the refund yet (lag)");
  reset();
  provider.lag = true;
  const approval5 = `appr-${run}-5`;
  let calls5 = 0;
  let lookups5 = 0;
  const lagging = () =>
    guard({
      pool,
      key: `refund:${approval5}`,
      payload: { refundApprovalId: approval5, orderId: "o5", amountCents: 4000 },
      fn: () => (calls5++, provider.refund(approval5, 4000, { thenTimeout: true })),
      reconcile: async () => {
        lookups5++;
        const r = await provider.find(approval5);
        return r ? { found: true as const, result: r } : { found: false as const };
      },
      reconcileCooldownMs: 60_000,
    });
  const lagResults = [await outcome(lagging()), await outcome(lagging()), await outcome(lagging())];
  console.log(`   three calls: ${lagResults.join(", ")}`);
  check("found:false did not make it retry (fn ran once, provider has one refund)", calls5 === 1 && provider.refunds.length === 1);
  check("the cooldown stopped repeat polling (1 lookup for 3 calls)", lookups5 === 1);
  const open = (await listInDoubt(pool)).filter((r) => r.key === `refund:${approval5}`);
  console.log(`   listInDoubt: ${open.map((r) => `${r.key} (${r.status})`).join(", ") || "(none)"}`);
  check("the key is waiting for an operator", open.length === 1);

  provider.lag = false; // the operator checks the provider's dashboard and finds the refund
  const found = await provider.find(approval5);
  const settled = await resolve(pool, `refund:${approval5}`, { status: "completed", result: found });
  console.log(`   operator: resolve(completed) -> ${settled}; next call: ${await outcome(lagging())}`);
  check("after resolve, the key replays and fn still ran once", calls5 === 1);
} finally {
  await pool.query("DELETE FROM write_guard_actions WHERE key LIKE $1", [`%${run}%`]).catch(() => {});
  await pool.end();
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
