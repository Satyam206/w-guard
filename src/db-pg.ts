import type { Pool } from "pg";
import type { Db } from "./db.ts";

interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

// PostgreSQL adapter. Default READ COMMITTED is what the optimistic-lock
// UPDATE ... WHERE version = $n relies on: a concurrent writer blocks on the
// row lock, then re-evaluates the WHERE clause against the committed row.
export function createPgDb(pool: Pool): Db {
  const bind = (c: Queryable, tx: Db["tx"]): Db => ({
    query: async (sql, params) => {
      const r = await c.query(sql, params);
      return { rows: r.rows, rowCount: r.rowCount ?? 0 };
    },
    exec: async (sql) => {
      await c.query(sql);
    },
    tx,
  });

  return bind(pool, async (fn) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const handle: Db = bind(client, (inner) => inner(handle));
      const out = await fn(handle);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
}
