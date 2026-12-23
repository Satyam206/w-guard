import { readFileSync } from "node:fs";
import type { Db } from "../src/db.ts";
import { createPgDb } from "../src/db-pg.ts";
import { createSqliteDb } from "../src/db-sqlite.ts";
import { createGuard } from "../src/guard.ts";
import { makeEscalateToHuman, makeSendConfirmation, orderEscalation } from "../src/tools.ts";

const schema = readFileSync(new URL("../src/schema.sql", import.meta.url), "utf8");
const upgrade = readFileSync(new URL("../src/schema.pg-upgrade.sql", import.meta.url), "utf8");

export const REFUND = { order_id: "o1", amount: 5000, expected_version: 2 };
export const E = { eventId: "e1" };

const SEED = `INSERT INTO orders (id, amount, status, version) VALUES ('o1', 5000, 'paid', 2)`;

// Controllable clock so lease/TTL behaviour is deterministic.
export function makeClock(start = "2026-12-21T00:00:00Z") {
  let t = Date.parse(start);
  return { now: () => new Date(t).toISOString(), advance: (ms: number) => void (t += ms) };
}

// Postgres (when TEST_DATABASE_URL is set): ONE pool and ONE schema setup per test file,
// then a single wipe-and-seed round trip per test. SQLite: a fresh in-memory db per test.
let pg: { db: Db; end: () => Promise<void> } | undefined;
async function pgDb(url: string): Promise<Db> {
  if (!pg) {
    const { Pool } = (await import("pg")).default;
    const pool = new Pool({ connectionString: url, max: 10 });
    const db = createPgDb(pool);
    await db.exec(schema);
    await db.exec(upgrade); // brings a database left by an older version up to date
    pg = { db, end: () => pool.end() };
  }
  return pg.db;
}

const sqliteClosers: Array<() => void> = [];
export async function closeAll() {
  for (const c of sqliteClosers.splice(0)) c();
}
export async function shutdown() {
  await closeAll();
  await pg?.end();
  pg = undefined;
}

// One paid order (o1, 5000, version 2) plus a wired-up guard.
export async function setup(send?: (orderId: string, message: string) => Promise<void>) {
  const url = process.env.TEST_DATABASE_URL;
  let db: Db;
  if (url) {
    db = await pgDb(url);
    await db.exec(
      `DELETE FROM tool_executions; DELETE FROM events; DELETE FROM inbox; DELETE FROM refund_budget; DELETE FROM orders; ${SEED};`,
    );
  } else {
    const sqlite = createSqliteDb();
    sqliteClosers.push(() => sqlite.close());
    await sqlite.exec(schema);
    await sqlite.query(SEED);
    db = sqlite;
  }

  const clock = makeClock();
  const sent: string[] = [];
  const escalated: string[] = [];
  const sendConfirmation = makeSendConfirmation(send ?? (async (o) => void sent.push(o)));
  const escalateTool = makeEscalateToHuman(async (_o, reason) => void escalated.push(reason));
  const guard = createGuard({
    db,
    now: clock.now,
    inProgressTtlMs: 60_000,
    escalation: orderEscalation(escalateTool),
  });
  return { db, guard, clock, sent, escalated, sendConfirmation };
}
