import { DatabaseSync } from "node:sqlite";
import type { Db } from "./db.ts";

// Zero-setup local adapter. One connection, so every query and transaction is
// serialized: good for logic tests, NOT a substitute for real Postgres when
// testing true concurrent writers.
export function createSqliteDb(path = ":memory:"): Db & { close(): void } {
  const sqlite = new DatabaseSync(path);
  let queue: Promise<unknown> = Promise.resolve();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(() => fn());
    queue = run.catch(() => {});
    return run;
  };

  const run = (sql: string, params: unknown[] = []) => {
    const stmt = sqlite.prepare(sql.replace(/\$(\d+)/g, "?$1"));
    const args = params as never[];
    if (/^\s*select\b/i.test(sql) || /\breturning\b/i.test(sql)) {
      const rows = stmt.all(...args) as never[];
      return { rows, rowCount: rows.length };
    }
    const info = stmt.run(...args);
    return { rows: [], rowCount: Number(info.changes) };
  };

  // Handle used inside a transaction: bypasses the queue (the tx already holds it).
  const inTx: Db = {
    query: async (sql, params) => run(sql, params) as never,
    exec: async (sql) => sqlite.exec(sql),
    tx: (fn) => fn(inTx),
  };

  return {
    query: (sql, params) => serialize(async () => run(sql, params) as never),
    exec: (sql) => serialize(async () => sqlite.exec(sql)),
    tx: (fn) =>
      serialize(async () => {
        sqlite.exec("BEGIN IMMEDIATE");
        try {
          const out = await fn(inTx);
          sqlite.exec("COMMIT");
          return out;
        } catch (err) {
          sqlite.exec("ROLLBACK");
          throw err;
        }
      }),
    close: () => sqlite.close(),
  };
}
