// Print the evidence trail.
//   npm run journal -- evt-1        one run: what executed, what was blocked, and why
//   npm run journal -- --in-doubt   every call that may or may not have happened
//   npm run journal -- --dead       events the worker gave up on (MAX_ATTEMPTS, default 5)
import pg from "pg";
import { createPgDb } from "../src/db-pg.ts";
import { createGuard } from "../src/guard.ts";
import { deadLetters } from "../src/worker.ts";

const arg = process.argv[2];
if (!arg) throw new Error("usage: npm run journal -- <event_id> | --in-doubt | --dead");
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const pool = new pg.Pool({ connectionString: url });
const db = createPgDb(pool);
if (arg === "--dead") {
  console.table(await deadLetters(db, new Date().toISOString(), Number(process.env.MAX_ATTEMPTS ?? 5)));
} else {
  const guard = createGuard({ db });
  const receipts = arg === "--in-doubt" ? await guard.inDoubt() : await guard.journal(arg);
  console.table(
    receipts.map((r) => ({
      tool: r.tool,
      subject: r.subject,
      status: r.status,
      reason: r.reason,
      key: r.idempotency_key,
    })),
  );
}
await pool.end();
