// Crash-and-retry simulation: a worker crashes while refunding, then the job is retried.
//
//   DATABASE_URL=postgres://user:pass@localhost:5432/scratch npm run crash-retry
//
// Two crash points, each run against the approaches a developer might actually choose, with a fake
// provider that counts real executions:
//   1. crash AFTER the provider processed the refund, BEFORE the result was saved
//   2. crash BEFORE the provider was called at all
// Approaches: no protection; the provider's own idempotency key; two basic custom-database
// dedupes (record after success, claim first); and src/lite.ts guard() without and with reconcile.
//
// What this is: a reproducible demonstration of one failure mode, including the cases where
// guard() is NOT the best answer. What it is not: proof that a whole system is safe. The crash is
// simulated inside one process (for guard(): the database write that would record the result
// never completes, or fn never returns, and the call is abandoned, as if the process were killed).
// test/crash.kill.test.ts kills a real child process. The custom-database approaches use an
// in-memory Map/Set as a stand-in for a dedupe table: a real table survives a crash just as the
// Map does here, because only the worker "dies".
// Only writes write_guard_actions rows (removed at the end). Use a scratch database.
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { Pool } from "pg";
import { ensureSchema, guard, GuardError, listInDoubt } from "../src/lite.ts";

if (!process.env.DATABASE_URL) {
  console.error("Set DATABASE_URL to a scratch Postgres database, e.g.\n  DATABASE_URL=postgres://postgres:pw@localhost:5432/postgres npm run crash-retry");
  process.exit(1);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Refund = { id: string; approvalId: string; amountCents: number };
const makeProvider = (honorsIdempotencyKey = false) => {
  const refunds: Refund[] = [];
  const byKey = new Map<string, Refund>();
  return {
    refunds,
    async refund(approvalId: string, amountCents: number, idempotencyKey?: string): Promise<Refund> {
      if (honorsIdempotencyKey && idempotencyKey && byKey.has(idempotencyKey)) return byKey.get(idempotencyKey)!;
      const r = { id: `re_${refunds.length + 1}`, approvalId, amountCents };
      refunds.push(r); // the money moves here
      if (idempotencyKey) byKey.set(idempotencyKey, r);
      return r;
    },
    async find(approvalId: string): Promise<Refund | undefined> {
      return refunds.find((r) => r.approvalId === approvalId);
    },
  };
};

class Crash extends Error {} // "the worker process died"

type CrashPoint = "after_provider" | "before_provider";

interface Row {
  label: string;
  attempts: number;
  executions: number;
  refundedTwice: boolean;
  outcome: string;
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const run = randomUUID().slice(0, 8);

// Retry runner for the approaches that are plain code: attempt 1 crashes at the chosen point,
// attempt 2 is the retry. `job` returns a description if it finishes.
async function retryPlain(job: (crash: CrashPoint | null) => Promise<string>, point: CrashPoint) {
  let attempts = 0;
  let outcome = "";
  for (let i = 0; i < 3 && !outcome; i++) {
    attempts++;
    try {
      outcome = await job(i === 0 ? point : null);
    } catch (e) {
      if (!(e instanceof Crash)) throw e; // a crashed job is simply retried
    }
  }
  return { attempts, outcome };
}

const row = (label: string, provider: { refunds: Refund[] }, r: { attempts: number; outcome: string }): Row => ({
  label,
  attempts: r.attempts,
  executions: provider.refunds.length,
  refundedTwice: provider.refunds.length > 1,
  outcome: r.outcome,
});

// A. No protection: call the provider, crash, retry the job.
async function noProtection(point: CrashPoint): Promise<Row> {
  const provider = makeProvider();
  const id = `appr-${run}-a-${point}`;
  const r = await retryPlain(async (crash) => {
    if (crash === "before_provider") throw new Crash();
    await provider.refund(id, 2000);
    if (crash === "after_provider") throw new Crash(); // dies before the result is saved
    return "saved";
  }, point);
  return row("No protection", provider, r);
}

// D. The provider's own idempotency key: send the same key on every attempt.
async function providerKey(point: CrashPoint): Promise<Row> {
  const provider = makeProvider(true);
  const id = `appr-${run}-d-${point}`;
  const r = await retryPlain(async (crash) => {
    if (crash === "before_provider") throw new Crash();
    await provider.refund(id, 2000, `refund:${id}`);
    if (crash === "after_provider") throw new Crash();
    return "saved";
  }, point);
  return row("Provider idempotency key", provider, r);
}

// E. Custom DB dedupe, "record after success": skip if a done-row exists, call, then insert the row.
async function recordAfterSuccess(point: CrashPoint): Promise<Row> {
  const provider = makeProvider();
  const id = `appr-${run}-e-${point}`;
  const done = new Map<string, Refund>(); // stand-in for a dedupe table
  const r = await retryPlain(async (crash) => {
    if (done.has(id)) return "skipped, already done";
    if (crash === "before_provider") throw new Crash();
    const refund = await provider.refund(id, 2000);
    if (crash === "after_provider") throw new Crash(); // dies before the done-row is written
    done.set(id, refund);
    return "saved";
  }, point);
  return row("Custom DB: record after success", provider, r);
}

// F. Custom DB dedupe, "claim first": insert a started-row, call the provider, mark it done.
async function claimFirst(point: CrashPoint): Promise<Row> {
  const provider = makeProvider();
  const id = `appr-${run}-f-${point}`;
  const claimed = new Set<string>(); // stand-in for a dedupe table
  const r = await retryPlain(async (crash) => {
    if (claimed.has(id)) return "skipped; nobody knows if it was refunded";
    claimed.add(id);
    if (crash === "before_provider") throw new Crash(); // dies after claiming, before calling
    await provider.refund(id, 2000);
    if (crash === "after_provider") throw new Crash();
    return "saved";
  }, point);
  return row("Custom DB: claim first", provider, r);
}

// B / C. Through guard(). after_provider: the query that records the result never completes.
// before_provider: fn never returns, as if the process died before calling the provider.
async function withGuard(withReconcile: boolean, point: CrashPoint): Promise<Row> {
  const provider = makeProvider();
  const approvalId = `appr-${run}-${withReconcile ? "c" : "b"}-${point}`;
  const key = `refund:${approvalId}`;
  let crashPending = true;
  const crashPool = {
    query: (text: string, params?: unknown[]) => {
      const recordsResult = /lease_owner = \$2/.test(text) && /status = 'completed'/.test(text);
      if (point === "after_provider" && crashPending && recordsResult) {
        crashPending = false;
        return new Promise(() => {}); // never settles: the process is gone
      }
      return pool.query(text, params);
    },
  } as unknown as Pool;

  const job = (p: Pool, diesBeforeCall: boolean) =>
    guard({
      pool: p,
      key,
      payload: { refundApprovalId: approvalId, amountCents: 2000 },
      leaseMs: 400, // short so the demo does not wait 30 s for the dead worker's lease to lapse
      fn: () => (diesBeforeCall ? new Promise<Refund>(() => {}) : provider.refund(approvalId, 2000)),
      reconcile: withReconcile
        ? async () => {
            const r = await provider.find(approvalId);
            return r ? { found: true as const, result: r } : { found: false as const };
          }
        : undefined,
    });

  let attempts = 1;
  if (point === "after_provider") {
    void job(crashPool, false); // attempt 1: calls the provider, then "crashes" and is abandoned
    while (crashPending) await sleep(25);
  } else {
    void job(pool, true); // attempt 1: claims the key, then "crashes" before calling the provider
    while ((await pool.query("SELECT 1 FROM write_guard_actions WHERE key = $1", [key])).rowCount === 0) await sleep(25);
  }

  attempts++; // attempt 2: the retry. While the dead worker's lease is live the guard says in_progress.
  let outcome = "";
  for (let i = 0; i < 60 && !outcome; i++) {
    try {
      outcome = (await job(pool, false)).status;
    } catch (e) {
      if (e instanceof GuardError && e.code === "in_progress") await sleep(150);
      else if (e instanceof GuardError) outcome = e.code;
      else throw e;
    }
  }
  const open = (await listInDoubt(pool)).some((r) => r.key === key);
  return row(withReconcile ? "guard() + reconcile" : "guard(), no reconcile", provider, {
    attempts,
    outcome: open ? `${outcome} (held for an operator)` : outcome,
  });
}

function printTable(title: string, rows: Row[]) {
  const cols: [string, (r: Row) => string][] = [
    ["Approach", (r) => r.label],
    ["Attempts", (r) => String(r.attempts)],
    ["Executions", (r) => String(r.executions)],
    ["Refunded twice", (r) => (r.refundedTwice ? "Yes" : "No")],
    ["Result after the retry", (r) => r.outcome],
  ];
  const widths = cols.map(([h, f]) => Math.max(h.length, ...rows.map((r) => f(r).length)));
  const line = (cells: string[]) => "  " + cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join("   ").trimEnd();
  console.log(`\n${title}\n`);
  console.log(line(cols.map(([h]) => h)));
  for (const r of rows) console.log(line(cols.map(([, f]) => f(r))));
}

let failed = false;
try {
  await ensureSchema(pool);

  const after = [
    await noProtection("after_provider"),
    await providerKey("after_provider"),
    await recordAfterSuccess("after_provider"),
    await claimFirst("after_provider"),
    await withGuard(false, "after_provider"),
    await withGuard(true, "after_provider"),
  ];
  const before = [
    await noProtection("before_provider"),
    await providerKey("before_provider"),
    await recordAfterSuccess("before_provider"),
    await claimFirst("before_provider"),
    await withGuard(false, "before_provider"),
    await withGuard(true, "before_provider"),
  ];

  printTable("1. Crash AFTER the provider processed the refund, before the result was saved. The job is retried.", after);
  printTable("2. Crash BEFORE the provider was called. The job is retried.", before);

  console.log(`
Measured in this run, against a fake provider. Executions = times the provider really processed a refund.
  1. Without protection, or with "record after success", the retry cannot tell the first call worked and
     refunds again. "Claim first" avoids the duplicate, but only by skipping: it cannot say whether the
     refund happened. A provider idempotency key avoids it (while the provider still honors the key). guard() avoids it and keeps the
     unknown outcome visible: in_doubt until an operator or your reconcile lookup settles it.
  2. The provider's key and plain retries deliver the refund. "Claim first" silently loses it.
     guard() also does not refund here: it cannot tell a crash before the call from one after it, so it
     holds the key in doubt (reconcile finds nothing, and "not found" is not proof it never ran).
     That is the price of never re-running an unknown outcome automatically.
  Takeaways: if your provider supports idempotency keys, use them; they won here. guard() is for when it
  does not, when the key window may have expired, for side effects that are not payments, and when you
  want a local record plus a way to settle unknown outcomes. It does not know what the provider did,
  and it is not exactly-once. Using both (guard + the provider's key) is the strongest setup.
`);

  const pat = (r: Row, exec: number, outcomeStart: string) => r.executions === exec && r.outcome.startsWith(outcomeStart);
  const [a1, d1, e1, f1, b1, c1] = after;
  const [a2, d2, e2, f2, b2, c2] = before;
  const checks: [string, boolean | undefined][] = [
    ["1A refunds twice", a1 && a1.executions === 2 && a1.refundedTwice],
    ["1D provider key: one execution", d1 && d1.executions === 1 && d1.outcome === "saved"],
    ["1E record-after-success refunds twice", e1 && e1.executions === 2 && e1.refundedTwice],
    ["1F claim-first: one execution, skipped", f1 && pat(f1, 1, "skipped")],
    ["1B guard: one execution, in_doubt", b1 && pat(b1, 1, "in_doubt")],
    ["1C guard+reconcile: one execution, reconciled", c1 && pat(c1, 1, "reconciled")],
    ["2A plain retry delivers", a2 && pat(a2, 1, "saved")],
    ["2D provider key delivers", d2 && pat(d2, 1, "saved")],
    ["2E record-after-success delivers", e2 && pat(e2, 1, "saved")],
    ["2F claim-first silently loses it", f2 && pat(f2, 0, "skipped")],
    ["2B guard holds it in doubt", b2 && pat(b2, 0, "in_doubt")],
    ["2C guard+reconcile holds it in doubt", c2 && pat(c2, 0, "in_doubt")],
  ];
  const bad = checks.filter(([, ok]) => !ok).map(([n]) => n);
  failed = bad.length > 0;
  console.log(failed ? `CHECK FAILED: ${bad.join("; ")}` : `Checks passed (${checks.length}): results match the expected pattern.`);
} finally {
  await pool.query("DELETE FROM write_guard_actions WHERE key LIKE $1", [`%${run}%`]).catch(() => {});
  await pool.end().catch(() => {});
}
process.exit(failed ? 1 : 0);
