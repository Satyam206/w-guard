// Crash-and-retry simulation: the worker crashes AFTER the payment provider processed a refund but
// BEFORE it saved the result, then the job is retried.
//
//   DATABASE_URL=postgres://user:pass@localhost:5432/scratch npm run crash-retry
//
// Three runs of the same scenario, against a fake provider that counts real executions:
//   A. no protection
//   B. src/lite.ts guard(), no reconcile
//   C. src/lite.ts guard(), with a reconcile lookup
//
// What this is: a reproducible demonstration of one failure mode. What it is not: proof that a
// whole system is safe. The crash is simulated inside one process: the database write that would
// record the result never completes, and the call is abandoned, as if the process had been killed.
// The fake provider has NO idempotency of its own, so you see what the guard alone does.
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
const makeProvider = () => {
  const refunds: Refund[] = [];
  return {
    refunds,
    async refund(approvalId: string, amountCents: number): Promise<Refund> {
      const r = { id: `re_${refunds.length + 1}`, approvalId, amountCents };
      refunds.push(r); // the money moves here, every time this is called
      return r;
    },
    async find(approvalId: string): Promise<Refund | undefined> {
      return refunds.find((r) => r.approvalId === approvalId);
    },
  };
};

class Crash extends Error {} // "the worker process died"

interface Row {
  label: string;
  attempts: number;
  executions: number;
  refundedTwice: boolean;
  outcome: string;
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
const run = randomUUID().slice(0, 8);

// A. No protection: call the provider, crash before saving, retry the job.
async function withoutProtection(): Promise<Row> {
  const provider = makeProvider();
  const approvalId = `appr-${run}-a`;
  const saved: Refund[] = [];
  let attempts = 0;
  const job = async (crashAfterProvider: boolean) => {
    attempts++;
    const refund = await provider.refund(approvalId, 2000);
    if (crashAfterProvider) throw new Crash(); // dies before the result is saved
    saved.push(refund);
  };
  for (let i = 0; i < 3; i++) {
    try {
      await job(i === 0);
      break;
    } catch (e) {
      if (!(e instanceof Crash)) throw e; // a crashed job is simply retried
    }
  }
  return {
    label: "A. No protection",
    attempts,
    executions: provider.refunds.length,
    refundedTwice: provider.refunds.length > 1,
    outcome: saved.length ? "saved" : "lost",
  };
}

// B / C. Same scenario through guard(). The crash is injected where it hurts: after fn returned
// (money moved) and before guard() can record the result. That query never completes.
async function withGuard(withReconcile: boolean): Promise<Row> {
  const provider = makeProvider();
  const approvalId = `appr-${run}-${withReconcile ? "c" : "b"}`;
  const key = `refund:${approvalId}`;
  let crashPending = true;
  const crashPool = {
    query: (text: string, params?: unknown[]) => {
      const recordsResult = /lease_owner = \$2/.test(text) && /status = 'completed'/.test(text);
      if (crashPending && recordsResult) {
        crashPending = false;
        return new Promise(() => {}); // never settles: the process is gone
      }
      return pool.query(text, params);
    },
  } as unknown as Pool;

  const job = (p: Pool) =>
    guard({
      pool: p,
      key,
      payload: { refundApprovalId: approvalId, amountCents: 2000 },
      leaseMs: 400, // short so the demo does not wait 30 s for the dead worker's lease to lapse
      fn: () => provider.refund(approvalId, 2000),
      reconcile: withReconcile
        ? async () => {
            const r = await provider.find(approvalId);
            return r ? { found: true as const, result: r } : { found: false as const };
          }
        : undefined,
    });

  let attempts = 1;
  void job(crashPool); // attempt 1: runs the provider call, then "crashes" and is abandoned
  while (crashPending) await sleep(25);

  attempts++; // attempt 2: the retry. While the dead worker's lease is live the guard says in_progress.
  let outcome = "";
  for (let i = 0; i < 60 && !outcome; i++) {
    try {
      outcome = (await job(pool)).status;
    } catch (e) {
      if (e instanceof GuardError && e.code === "in_progress") await sleep(150);
      else if (e instanceof GuardError) outcome = e.code;
      else throw e;
    }
  }
  const open = (await listInDoubt(pool)).some((r) => r.key === key);
  return {
    label: withReconcile ? "C. guard() + reconcile" : "B. guard(), no reconcile",
    attempts,
    executions: provider.refunds.length,
    refundedTwice: provider.refunds.length > 1,
    outcome: open ? `${outcome} (held for an operator)` : outcome,
  };
}

let failed = false;
try {
  await ensureSchema(pool);
  const rowA = await withoutProtection();
  const rowB = await withGuard(false);
  const rowC = await withGuard(true);
  const rows = [rowA, rowB, rowC];

  const metrics: [string, (r: Row) => string][] = [
    ["Job attempts", (r) => String(r.attempts)],
    ["External executions", (r) => String(r.executions)],
    ["Customer refunded twice", (r) => (r.refundedTwice ? "Yes" : "No")],
    ["Result after the retry", (r) => r.outcome],
  ];
  const w0 = Math.max(...metrics.map(([m]) => m.length));
  const widths = rows.map((r) => Math.max(r.label.length, ...metrics.map(([, f]) => f(r).length)));
  const line = (cells: string[]) => "  " + cells.map((c, i) => c.padEnd(i === 0 ? w0 : (widths[i - 1] ?? 0))).join("   ");
  console.log("\nWorker crashes after the provider processed the refund, before saving the result. The job is retried.\n");
  console.log(line(["", ...rows.map((r) => r.label)]));
  for (const [m, f] of metrics) console.log(line([m, ...rows.map(f)]));
  console.log("\nMeasured in this run, against a fake provider with no idempotency of its own.");
  console.log("  A: the retry cannot tell the first call worked, so it refunds again.");
  console.log("  B: the retry is blocked. The outcome is UNKNOWN and still needs a human to check the provider.");
  console.log("  C: the retry is blocked, and the reconcile lookup you supply finds the refund and settles it.");
  console.log("The guard does not know what the provider did. It refuses to guess, and reconcile (or a person) establishes the answer.\n");

  const expected = [
    rowA.executions === 2 && rowA.refundedTwice,
    rowB.executions === 1 && rowB.outcome.startsWith("in_doubt"),
    rowC.executions === 1 && rowC.outcome === "reconciled",
  ];
  failed = !expected.every(Boolean);
  console.log(failed ? "CHECK FAILED: results differ from the expected pattern." : "Checks passed: A refunded twice; B and C executed once.");
} finally {
  await pool.query("DELETE FROM write_guard_actions WHERE key LIKE $1", [`%${run}%`]).catch(() => {});
  await pool.end().catch(() => {});
}
process.exit(failed ? 1 : 0);
