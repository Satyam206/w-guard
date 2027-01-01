import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GuardError,
  SCHEMA_SQL,
  canonicalJson,
  defaultClassifyError,
  ensureSchema,
  guard,
  listInDoubt,
  resolve,
} from "../src/lite.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const httpError = (status: number, message = `http ${status}`) => Object.assign(new Error(message), { status });
const caught = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return undefined;
};

describe("canonicalJson (fingerprint input)", () => {
  it("ignores key order and undefined, normalizes dates, keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: undefined } })).toBe(canonicalJson({ a: { d: [1, 2] }, b: 1 }));
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }));
    expect(canonicalJson({ at: new Date(0) })).toBe('{"at":"1970-01-01T00:00:00.000Z"}');
    expect(canonicalJson([undefined])).toBe("[null]");
  });

  it("refuses values JSON would silently mangle", () => {
    for (const bad of [undefined, 10n, () => 1, Symbol("x"), NaN, Infinity, new Map(), new Set(), { a: 10n }]) {
      expect(() => canonicalJson(bad)).toThrow();
    }
  });
});

describe("defaultClassifyError", () => {
  it("is conservative: only certain outcomes are terminal or not_executed", () => {
    const status = (n: number) => defaultClassifyError({ status: n });
    expect([400, 401, 402, 403, 404, 422].map(status)).toEqual(Array(6).fill("terminal"));
    expect(status(429)).toBe("not_executed");
    expect([408, 409, 500, 502, 503, 504].map(status)).toEqual(Array(6).fill("in_doubt"));
    expect(defaultClassifyError({ response: { status: 422 } })).toBe("terminal");
    expect(defaultClassifyError({ statusCode: 402 })).toBe("terminal");
    expect(defaultClassifyError({ code: "ECONNREFUSED" })).toBe("not_executed");
    expect(defaultClassifyError({ cause: { code: "ENOTFOUND" } })).toBe("not_executed");
    expect(defaultClassifyError({ code: "ECONNRESET" })).toBe("in_doubt");
    expect(defaultClassifyError({ code: "ETIMEDOUT" })).toBe("in_doubt");
    expect(defaultClassifyError(new Error("socket hang up"))).toBe("in_doubt");
    expect(defaultClassifyError(null)).toBe("in_doubt");
    expect(defaultClassifyError("boom")).toBe("in_doubt");
  });
});

// Needs a disposable Postgres:  TEST_DATABASE_URL=postgres://... npm test
describe.skipIf(!process.env.TEST_DATABASE_URL)("guard() on Postgres", () => {
  let pool: Pool;
  const fresh = () => `k-${randomUUID()}`;
  const spy = <T>(result: T, ms = 0) => {
    const s = { calls: 0, fn: async () => (s.calls++, ms ? await sleep(ms) : undefined, result) };
    return s;
  };

  beforeAll(async () => {
    const { Pool: PgPool } = (await import("pg")).default;
    pool = new PgPool({ connectionString: process.env.TEST_DATABASE_URL, max: 10 });
    await ensureSchema(pool);
  });
  afterAll(async () => {
    await pool.end();
  });

  it("ensureSchema is idempotent, safe to run concurrently, and matches sql/001_write_guard.sql", async () => {
    await Promise.all(Array.from({ length: 8 }, () => ensureSchema(pool)));
    await ensureSchema(pool);
    expect(readFileSync(new URL("../sql/001_write_guard.sql", import.meta.url), "utf8")).toBe(SCHEMA_SQL);
    const cols = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'write_guard_actions' ORDER BY column_name`,
    );
    expect(cols.rows.map((r: { column_name: string }) => r.column_name)).toEqual([
      "created_at",
      "error_text",
      "key",
      "lease_expires_at",
      "lease_owner",
      "payload_hash",
      "response_json",
      "status",
      "updated_at",
    ]);
  });

  it("runs fn once; the replay returns the same JSON-normalized result without calling fn", async () => {
    const key = fresh();
    const s = spy({ id: "re_1", at: new Date(0) });
    const first = await guard({ pool, key, payload: { amount: 5 }, fn: s.fn });
    expect(first).toEqual({ status: "executed", result: { id: "re_1", at: "1970-01-01T00:00:00.000Z" } });
    const again = await guard({ pool, key, payload: { amount: 5 }, fn: s.fn });
    expect(again).toEqual({ status: "replayed", result: first.result });
    expect(s.calls).toBe(1);
  });

  it("same key with a different payload is refused; key order does not matter", async () => {
    const key = fresh();
    const s = spy({ ok: true });
    await guard({ pool, key, payload: { a: 1, b: 2 }, fn: s.fn });
    expect((await guard({ pool, key, payload: { b: 2, a: 1 }, fn: s.fn })).status).toBe("replayed");
    const err = await caught(guard({ pool, key, payload: { a: 1, b: 3 }, fn: s.fn }));
    expect(err instanceof GuardError && err.code).toBe("payload_mismatch");
    expect(s.calls).toBe(1);
  });

  it("20 concurrent callers: fn runs once, nobody gets a second execution", async () => {
    const key = fresh();
    const s = spy({ id: 1 }, 300);
    const outcomes = await Promise.all(
      Array.from({ length: 20 }, () => guard({ pool, key, payload: {}, fn: s.fn, leaseMs: 10_000 }).catch((e) => e as GuardError)),
    );
    expect(s.calls).toBe(1);
    const ok = outcomes.flatMap((o) => (o instanceof GuardError ? [] : [o]));
    const failed = outcomes.flatMap((o) => (o instanceof GuardError ? [o] : []));
    expect(ok.filter((o) => o.status === "executed")).toHaveLength(1);
    expect(failed.every((e) => e.code === "in_progress")).toBe(true);
    expect((await guard({ pool, key, payload: {}, fn: s.fn })).status).toBe("replayed");
    expect(s.calls).toBe(1);
  });

  it("a terminal failure (4xx) rethrows the original error and replays as terminal_failure", async () => {
    const key = fresh();
    let calls = 0;
    const original = httpError(402, "card declined");
    const fn = async () => {
      calls++;
      throw original;
    };
    expect(await caught(guard({ pool, key, payload: {}, fn }))).toBe(original);
    const replay = await caught(guard({ pool, key, payload: {}, fn }));
    expect(replay instanceof GuardError && replay.code).toBe("terminal_failure");
    expect((replay as GuardError).message).toContain("card declined");
    expect(calls).toBe(1);
  });

  it("429 (rejected before processing) releases the key so a retry may run", async () => {
    const key = fresh();
    let calls = 0;
    const fn = async () => {
      if (++calls === 1) throw httpError(429);
      return { ok: true };
    };
    expect((await caught(guard({ pool, key, payload: {}, fn }))) as { status: number }).toMatchObject({ status: 429 });
    expect(await guard({ pool, key, payload: {}, fn })).toEqual({ status: "executed", result: { ok: true } });
    expect(calls).toBe(2);
  });

  it("an ambiguous failure parks the key; later calls do not re-run fn; resolve() settles it", async () => {
    const key = fresh();
    let calls = 0;
    const fn = async () => {
      calls++;
      throw new Error("socket hang up");
    };
    const first = await caught(guard({ pool, key, payload: {}, fn }));
    expect(first instanceof GuardError && first.code).toBe("in_doubt");
    expect(((first as GuardError).cause as Error).message).toBe("socket hang up");
    const second = await caught(guard({ pool, key, payload: {}, fn }));
    expect(second instanceof GuardError && second.code).toBe("in_doubt");
    expect(calls).toBe(1);
    expect((await listInDoubt(pool)).map((r) => r.key)).toContain(key);

    expect(await resolve(pool, key, { status: "completed", result: { id: 9 } })).toBe(true);
    expect(await guard({ pool, key, payload: {}, fn })).toEqual({ status: "replayed", result: { id: 9 } });
    expect(await resolve(pool, key, { status: "not_executed" })).toBe(false); // no longer open
    expect((await listInDoubt(pool)).map((r) => r.key)).not.toContain(key);
  });

  it("resolve(not_executed) clears the key so the action can run", async () => {
    const key = fresh();
    let calls = 0;
    const fn = async () => {
      if (++calls === 1) throw new Error("timeout");
      return { ok: calls };
    };
    expect(await caught(guard({ pool, key, payload: {}, fn }))).toBeInstanceOf(GuardError);
    expect(await resolve(pool, key, { status: "not_executed" })).toBe(true);
    expect(await guard({ pool, key, payload: {}, fn })).toEqual({ status: "executed", result: { ok: 2 } });
  });

  it("reconcile right after an ambiguous failure: found => 'reconciled', recorded, never re-run", async () => {
    const key = fresh();
    let calls = 0;
    const fn = async () => {
      calls++;
      throw new Error("timeout");
    };
    const reconcile = async () => ({ found: true as const, result: { id: 5 } });
    expect(await guard({ pool, key, payload: {}, fn, reconcile })).toEqual({ status: "reconciled", result: { id: 5 } });
    expect(await guard({ pool, key, payload: {}, fn })).toEqual({ status: "replayed", result: { id: 5 } });
    expect(calls).toBe(1);
  });

  it("reconcile that finds nothing, or fails, leaves the key in doubt and fn is never re-run", async () => {
    for (const reconcile of [
      async () => ({ found: false as const }),
      async (): Promise<{ found: false }> => {
        throw new Error("provider down");
      },
    ]) {
      const key = fresh();
      let calls = 0;
      const fn = async () => {
        calls++;
        throw new Error("timeout");
      };
      for (let i = 0; i < 2; i++) {
        const err = await caught(guard({ pool, key, payload: {}, fn, reconcile }));
        expect(err instanceof GuardError && err.code).toBe("in_doubt");
      }
      expect(calls).toBe(1);
      expect((await listInDoubt(pool)).map((r) => r.key)).toContain(key);
    }
  });

  it("a live lease is in_progress and fn is not run again", async () => {
    const key = fresh();
    let calls = 0;
    void guard({ pool, key, payload: {}, leaseMs: 30_000, fn: () => (calls++, new Promise<never>(() => {})) });
    let early: unknown;
    for (let i = 0; i < 50 && calls === 0; i++) await sleep(50); // wait for the owner to start
    early = await caught(guard({ pool, key, payload: {}, fn: async () => (calls++, 1) }));
    expect(early instanceof GuardError && early.code).toBe("in_progress");
    expect(calls).toBe(1);
  });

  it("a crashed owner (lease lapsed) becomes in_doubt, never re-run; reconcile can then settle it", async () => {
    const key = fresh();
    let calls = 0;
    void guard({ pool, key, payload: {}, leaseMs: 300, fn: () => (calls++, new Promise<never>(() => {})) }); // hangs: "crash"
    // Poll instead of fixed sleeps: wait until the lease has lapsed, however slow the database is.
    let late: unknown;
    for (let i = 0; i < 50; i++) {
      await sleep(100);
      late = await caught(guard({ pool, key, payload: {}, fn: async () => (calls++, 1) }));
      if (!(late instanceof GuardError && late.code === "in_progress")) break;
    }
    expect(late instanceof GuardError && late.code).toBe("in_doubt");
    expect((await listInDoubt(pool)).map((r) => r.key)).toContain(key);
    const settled = await guard({
      pool,
      key,
      payload: {},
      fn: async (): Promise<unknown> => (calls++, 1),
      reconcile: async () => ({ found: true as const, result: { id: 7 } }),
    });
    expect(settled).toEqual({ status: "reconciled", result: { id: 7 } });
    expect(calls).toBe(1);
  });

  it("a slow owner whose row was parked still records its real result when it finishes", async () => {
    const key = fresh();
    // Gate-controlled instead of timing-controlled: fn only finishes once we release it, so a slow
    // database or a slow first connection cannot let the owner finish before the other call looks.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const fn = async () => (calls++, await gate, { id: 3 });
    const slow = guard({ pool, key, payload: {}, leaseMs: 300, fn });
    let other: unknown;
    for (let i = 0; i < 50; i++) {
      await sleep(100); // wait until the lease has lapsed; in_progress until then
      other = await caught(guard({ pool, key, payload: {}, fn }));
      if (!(other instanceof GuardError && other.code === "in_progress")) break;
    }
    expect(other instanceof GuardError && other.code).toBe("in_doubt");
    release();
    expect(await slow).toEqual({ status: "executed", result: { id: 3 } });
    expect(await guard({ pool, key, payload: {}, fn })).toEqual({ status: "replayed", result: { id: 3 } });
    expect(calls).toBe(1);
  });

  it("fn succeeded but recording failed: not_recorded carries the result; the key is never re-run", async () => {
    const key = fresh();
    let queries = 0;
    const flaky = {
      query: (...args: Parameters<Pool["query"]>) =>
        ++queries === 2 ? Promise.reject(new Error("db down")) : (pool.query as (...a: unknown[]) => Promise<unknown>)(...args),
    } as unknown as Pool; // query 1 = claim, query 2 = recording the result
    let calls = 0;
    const fn = async () => (calls++, { id: 11 });

    const err = await caught(guard({ pool: flaky, key, payload: {}, leaseMs: 300, fn }));
    expect(err instanceof GuardError && err.code).toBe("not_recorded");
    expect((err as GuardError).result).toEqual({ id: 11 });

    await sleep(500);
    const next = await caught(guard({ pool, key, payload: {}, fn }));
    expect(next instanceof GuardError && next.code).toBe("in_doubt");
    expect(calls).toBe(1);
  });

  it("resolve(not_executed) also clears a terminal failure (e.g. a 401 before credentials were fixed); completed keys are never cleared", async () => {
    const key = fresh();
    let calls = 0;
    const rejected = async () => (calls++, Promise.reject(Object.assign(new Error("invalid api key"), { status: 401 })));
    await caught(guard({ pool, key, payload: {}, fn: rejected }));
    const sticky = await caught(guard({ pool, key, payload: {}, fn: async () => (calls++, 1) }));
    expect(sticky instanceof GuardError && sticky.code).toBe("terminal_failure"); // default behaviour unchanged
    expect(await resolve(pool, key, { status: "completed", result: { id: 1 } })).toBe(false); // not for terminal rows
    expect(await resolve(pool, key, { status: "not_executed" })).toBe(true); // the operator fixed the credentials
    expect((await guard({ pool, key, payload: {}, fn: async () => (calls++, { ok: 1 }) })).status).toBe("executed");
    expect(calls).toBe(2);

    // A completed key is not open: the escape hatch must not delete it.
    expect(await resolve(pool, key, { status: "not_executed" })).toBe(false);
    expect((await guard({ pool, key, payload: {}, fn: async () => (calls++, { ok: 2 }) })).status).toBe("replayed");
    expect(calls).toBe(2);
  });

  it("classifyError override: treating 401/403 as not_executed releases the key so a retry can run", async () => {
    const key = fresh();
    let calls = 0;
    const classifyError = (e: unknown) => {
      const st = (e as { status?: number }).status;
      return st === 401 || st === 403 ? ("not_executed" as const) : defaultClassifyError(e);
    };
    const first = await caught(
      guard({ pool, key, payload: {}, classifyError, fn: async () => (calls++, Promise.reject(Object.assign(new Error("expired"), { status: 401 }))) }),
    );
    expect((first as { status?: number }).status).toBe(401); // original error rethrown
    expect((await guard({ pool, key, payload: {}, classifyError, fn: async () => (calls++, { ok: 1 }) })).status).toBe("executed");
    expect(calls).toBe(2);
  });

  it("blank keys never reach the database", async () => {
    let calls = 0;
    const before = (await pool.query("SELECT count(*)::int AS n FROM write_guard_actions")).rows[0].n;
    for (const blank of ["", "   "]) {
      await caught(guard({ pool, key: blank, payload: {}, fn: async () => (calls++, 1) }));
    }
    expect(calls).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM write_guard_actions")).rows[0].n).toBe(before);
  });

  it("keys: approval-scoped keys keep two same-size partial refunds apart; order+amount keys collide", async () => {
    const order = `ord-${randomUUID()}`;
    const sent: string[] = [];
    const refund = (approvalId: string, amount: number) =>
      guard({
        pool,
        key: `refund:${approvalId}`,
        payload: { approvalId, order, amount },
        fn: async () => (sent.push(approvalId), { refunded: amount }),
      });
    // Two separate $20 refunds on one order, each with its own approval id: both are sent.
    const a1 = `appr-${randomUUID()}`;
    const a2 = `appr-${randomUUID()}`;
    expect((await refund(a1, 2000)).status).toBe("executed");
    expect((await refund(a2, 2000)).status).toBe("executed");
    expect(sent).toEqual([a1, a2]);
    // A retry of the first approval is a replay, not a third refund.
    expect((await refund(a1, 2000)).status).toBe("replayed");
    expect(sent).toHaveLength(2);
    // The same approval cannot be reused for a different amount.
    const bad = await caught(refund(a1, 3000));
    expect(bad instanceof GuardError && bad.code).toBe("payload_mismatch");

    // The anti-pattern, for contrast: with an `order:amount` key the second real refund is swallowed.
    const legacy = (n: number) =>
      guard({ pool, key: `refund:${order}:2000`, payload: { order, amount: 2000 }, fn: async () => (sent.push(`legacy${n}`), { n }) });
    expect((await legacy(1)).status).toBe("executed");
    expect((await legacy(2)).status).toBe("replayed"); // the week-later refund never happens
    expect(sent.filter((x) => x.startsWith("legacy"))).toEqual(["legacy1"]);
  });

  it("reconcileCooldownMs: an in-doubt key is not re-polled inside the cooldown; the first look always runs", async () => {
    const key = fresh();
    let fnCalls = 0;
    let lookups = 0;
    const call = () =>
      caught(
        guard({
          pool,
          key,
          payload: {},
          reconcileCooldownMs: 60_000,
          fn: async () => (fnCalls++, Promise.reject(new Error("timeout"))),
          reconcile: async () => (lookups++, { found: false as const }),
        }),
      );
    const codeOf = (e: unknown) => e instanceof GuardError && e.code;
    expect(await codeOf(await call())).toBe("in_doubt");
    expect(lookups).toBe(1); // immediate look after the ambiguous failure is not throttled
    for (let i = 0; i < 3; i++) expect(await codeOf(await call())).toBe("in_doubt");
    expect(lookups).toBe(1); // retries inside the cooldown do not touch the provider
    await pool.query("UPDATE write_guard_actions SET updated_at = NOW() - INTERVAL '1 hour' WHERE key = $1", [key]);
    expect(await codeOf(await call())).toBe("in_doubt");
    expect(lookups).toBe(2); // cooldown over: one more look
    expect(await codeOf(await call())).toBe("in_doubt");
    expect(lookups).toBe(2);
    expect(fnCalls).toBe(1); // never re-run, throttled or not
  });

  it("default (no cooldown) asks the provider on every call; a found result still settles a throttled key", async () => {
    const key = fresh();
    let lookups = 0;
    let found = false;
    const call = (cooldown?: number) =>
      caught(
        guard({
          pool,
          key,
          payload: {},
          reconcileCooldownMs: cooldown,
          fn: async () => Promise.reject(new Error("timeout")),
          reconcile: async () => (lookups++, found ? { found: true as const, result: { id: 9 } } : { found: false as const }),
        }),
      );
    await call();
    await call();
    await call();
    expect(lookups).toBe(3);
    // Throttled and inside the cooldown: skipped even though the provider now knows about it.
    await pool.query("UPDATE write_guard_actions SET updated_at = NOW() WHERE key = $1", [key]);
    found = true;
    const skipped = await call(60_000);
    expect(skipped instanceof GuardError && skipped.code).toBe("in_doubt");
    expect(lookups).toBe(3);
    await pool.query("UPDATE write_guard_actions SET updated_at = NOW() - INTERVAL '1 hour' WHERE key = $1", [key]);
    const settled = await guard({
      pool,
      key,
      payload: {},
      reconcileCooldownMs: 60_000,
      fn: async () => Promise.reject(new Error("never")),
      reconcile: async () => (lookups++, { found: true as const, result: { id: 9 } }),
    });
    expect(settled).toEqual({ status: "reconciled", result: { id: 9 } });
  });

  it("a crashed owner's first reconcile is not throttled by the cooldown", async () => {
    const key = fresh();
    let calls = 0;
    void guard({ pool, key, payload: {}, leaseMs: 200, fn: () => (calls++, new Promise<never>(() => {})) });
    let out: unknown;
    for (let i = 0; i < 50; i++) {
      await sleep(100);
      out = await guard({
        pool,
        key,
        payload: {},
        reconcileCooldownMs: 60_000,
        fn: async (): Promise<unknown> => (calls++, 1),
        reconcile: async () => ({ found: true as const, result: { id: 5 } }),
      }).catch((e: unknown) => e);
      if (!(out instanceof GuardError && out.code === "in_progress")) break;
    }
    expect(out).toEqual({ status: "reconciled", result: { id: 5 } });
    expect(calls).toBe(1);
  });

  it("resolve(): 'completed' makes later calls replay it; 'not_executed' deletes the record so fn runs again", async () => {
    const done = fresh();
    const reset = fresh();
    const boom = async () => Promise.reject(new Error("timeout"));
    await caught(guard({ pool, key: done, payload: {}, fn: boom }));
    await caught(guard({ pool, key: reset, payload: {}, fn: boom }));
    expect(await resolve(pool, done, { status: "completed", result: { id: 1 } })).toBe(true);
    expect(await resolve(pool, reset, { status: "not_executed" })).toBe(true);
    expect(await resolve(pool, done, { status: "not_executed" })).toBe(false); // settled keys are not "open"
    let calls = 0;
    expect(await guard({ pool, key: done, payload: {}, fn: async () => (calls++, { id: 2 }) })).toEqual({ status: "replayed", result: { id: 1 } });
    expect(calls).toBe(0);
    expect((await guard({ pool, key: reset, payload: {}, fn: async () => (calls++, { id: 3 }) })).status).toBe("executed");
    expect(calls).toBe(1); // the escape hatch really does allow a second execution
  });

  it("validates its inputs", async () => {
    for (const blank of ["", " ", "\t\n  "]) {
      expect(await caught(guard({ pool, key: blank, payload: {}, fn: async () => 1 }))).toBeInstanceOf(TypeError);
    }
    expect(await caught(guard({ pool, key: fresh(), payload: {}, fn: async () => 1, reconcileCooldownMs: -1 }))).toBeInstanceOf(TypeError);
    expect(await caught(guard({ pool, key: fresh(), payload: {}, fn: async () => 1, reconcileCooldownMs: 1.5 }))).toBeInstanceOf(TypeError);
    expect(await caught(guard({ pool, key: fresh(), payload: {}, fn: async () => 1, leaseMs: 0 }))).toBeInstanceOf(TypeError);
    expect(await caught(guard({ pool, key: fresh(), payload: undefined, fn: async () => 1 }))).toBeInstanceOf(TypeError);
  });
});
