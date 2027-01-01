// A real killed process, not a simulated one: a child process runs guard(), the parent SIGKILLs it
// inside fn, then retries the same key from the parent. The fake provider is a table, so what the
// child "did" survives its death. Needs a disposable Postgres:  TEST_DATABASE_URL=postgres://... npm test
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureSchema, guard, GuardError, listInDoubt, resolve } from "../src/lite.ts";

const childFile = fileURLToPath(new URL("./fixtures/crash-child.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!process.env.TEST_DATABASE_URL)("guard() with a real killed process", () => {
  let pool: Pool;
  const keys: string[] = [];
  const freshKey = () => {
    const k = `kill-${randomUUID()}`;
    keys.push(k);
    return k;
  };

  beforeAll(async () => {
    const { Pool: PgPool } = (await import("pg")).default;
    pool = new PgPool({ connectionString: process.env.TEST_DATABASE_URL, max: 5 });
    await ensureSchema(pool);
    await pool.query("CREATE TABLE IF NOT EXISTS write_guard_test_provider (id BIGSERIAL PRIMARY KEY, approval_id TEXT NOT NULL)");
  });

  afterAll(async () => {
    await pool.query("DELETE FROM write_guard_actions WHERE key = ANY($1)", [keys]).catch(() => {});
    await pool.query("DROP TABLE IF EXISTS write_guard_test_provider").catch(() => {});
    await pool.end();
  });

  const providerRows = async (approvalId: string) =>
    Number((await pool.query("SELECT count(*)::int AS n FROM write_guard_test_provider WHERE approval_id = $1", [approvalId])).rows[0].n);

  // Start the child, wait until it reports the chosen point, SIGKILL it, wait for it to be gone.
  async function killChildAt(key: string, point: "after_provider" | "before_provider") {
    const marker = point === "after_provider" ? "PROVIDER_DONE" : "BEFORE_PROVIDER";
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", childFile, key, point], {
      cwd: repoRoot,
      env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stderr.on("data", (d: unknown) => (err += String(d)));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => res({ code, signal })));
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => (child.kill("SIGKILL"), rej(new Error(`child never reached ${marker}. stderr: ${err}`))), 30_000);
      child.stdout.on("data", (d: unknown) => {
        out += String(d);
        if (out.includes(marker)) (clearTimeout(timer), res());
      });
      void exited.then(() => (clearTimeout(timer), rej(new Error(`child exited early. stderr: ${err}`))));
    });
    child.kill("SIGKILL");
    return exited;
  }

  // The retry a restarted worker would make: same key and payload. While the dead worker's lease
  // is live the guard says in_progress, so back off and try again.
  async function retry(key: string, counters: { fnCalls: number }, withReconcile: boolean) {
    for (let i = 0; i < 80; i++) {
      try {
        return await guard<unknown>({
          pool,
          key,
          payload: { key },
          leaseMs: 300,
          fn: async () => (counters.fnCalls++, { retried: true }),
          reconcile: withReconcile
            ? async () => {
                const n = await providerRows(key);
                return n > 0 ? { found: true as const, result: { refunded: n } } : { found: false as const };
              }
            : undefined,
        });
      } catch (e) {
        if (e instanceof GuardError && e.code === "in_progress") await sleep(100);
        else return e;
      }
    }
    throw new Error("retry never left in_progress");
  }

  it("killed after the provider acted: the retry is blocked (in_doubt), fn is not re-run, nothing is refunded twice", async () => {
    const key = freshKey();
    const exit = await killChildAt(key, "after_provider");
    expect(exit.signal !== null || exit.code !== 0).toBe(true); // it did not exit cleanly
    expect(await providerRows(key)).toBe(1);

    const counters = { fnCalls: 0 };
    const out = await retry(key, counters, false);
    expect(out instanceof GuardError && out.code).toBe("in_doubt");
    expect(counters.fnCalls).toBe(0);
    expect(await providerRows(key)).toBe(1);
    expect((await listInDoubt(pool)).map((r) => r.key)).toContain(key);
  });

  it("killed after the provider acted, with a reconcile lookup: the retry settles as reconciled and then replays", async () => {
    const key = freshKey();
    await killChildAt(key, "after_provider");
    const counters = { fnCalls: 0 };
    expect(await retry(key, counters, true)).toEqual({ status: "reconciled", result: { refunded: 1 } });
    expect(await retry(key, counters, true)).toEqual({ status: "replayed", result: { refunded: 1 } });
    expect(counters.fnCalls).toBe(0);
    expect(await providerRows(key)).toBe(1);
  });

  it("killed before the provider was called: held in doubt, and an operator's not_executed lets a retry run it once", async () => {
    const key = freshKey();
    await killChildAt(key, "before_provider");
    expect(await providerRows(key)).toBe(0);

    const counters = { fnCalls: 0 };
    const held = await retry(key, counters, true); // reconcile finds nothing, which is not proof
    expect(held instanceof GuardError && held.code).toBe("in_doubt");
    expect(counters.fnCalls).toBe(0);

    expect(await resolve(pool, key, { status: "not_executed" })).toBe(true); // operator checked the provider
    const again = await retry(key, counters, false);
    expect(again).toEqual({ status: "executed", result: { retried: true } });
    expect(counters.fnCalls).toBe(1);
  });
});
