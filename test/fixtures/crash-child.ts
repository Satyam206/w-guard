// Child process for crash.kill.test.ts. Runs one guard() call and then waits inside fn so that the
// parent can SIGKILL this process at a known point: after the "provider" recorded a refund, or
// before it did. Usage: node --experimental-strip-types crash-child.ts <key> <after_provider|before_provider>
import pg from "pg";
import { guard } from "../../src/lite.ts";

const [key, point] = process.argv.slice(2) as [string, "after_provider" | "before_provider"];
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });

await guard({
  pool,
  key,
  payload: { key },
  leaseMs: 300,
  fn: async () => {
    if (point === "after_provider") {
      // The fake provider is a table, so its state survives this process dying.
      await pool.query("INSERT INTO write_guard_test_provider (approval_id) VALUES ($1)", [key]);
      process.stdout.write("PROVIDER_DONE\n");
    } else {
      process.stdout.write("BEFORE_PROVIDER\n");
    }
    await new Promise((r) => setTimeout(r, 60_000)); // the parent kills this process here
    return { unreachable: true };
  },
});
