// Standalone guard(): protect ONE irreversible call with one Postgres table.
// Dependencies: `pg` and node:crypto only. Nothing else in this repo is needed to use this file.
//
//   await ensureSchema(pool);                       // once, at startup
//   const { status, result } = await guard({
//     pool,
//     key: `refund:${orderId}:${amountCents}`,      // the business intent, not a random id
//     payload: { orderId, amountCents },            // fingerprinted; same key + other payload = error
//     fn: () => payments.refund(orderId, amountCents),
//     reconcile: async () => { ... },               // optional: ask the provider what really happened
//   });
//
// Guarantee: fn runs at most once per key, ever. A call whose outcome is unknown (timeout, crash,
// 5xx) is parked as 'in_doubt' and is never run again automatically.
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";

export const SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS write_guard_actions (
  key              TEXT PRIMARY KEY,
  payload_hash     TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed_terminal', 'in_doubt')),
  response_json    JSONB,
  error_text       TEXT,
  lease_owner      TEXT,
  lease_expires_at TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS write_guard_actions_status_lease_idx
  ON write_guard_actions (status, lease_expires_at);
`;

// Idempotent and safe when many processes start at once: the statements below are sent as one
// simple-protocol query (one implicit transaction), so the advisory lock serializes them.
// Plain CREATE ... IF NOT EXISTS can otherwise fail under concurrent startup.
export async function ensureSchema(pool: Pool): Promise<void> {
  await pool.query(`SELECT pg_advisory_xact_lock(7273471);\n${SCHEMA_SQL}`);
}

// ---- types ---------------------------------------------------------------------------------

export type ErrorClass =
  | "terminal" // definitely rejected, will not succeed as-is: recorded, replays throw the same failure
  | "not_executed" // definitely did not run and is safe to retry: the claim is released
  | "in_doubt"; // may or may not have run: parked, never re-run automatically

export interface GuardOptions<T> {
  pool: Pool;
  key: string; // deterministic business-intent key
  payload: unknown; // normalized args to fingerprint (must be JSON-like)
  fn: () => Promise<T>; // the side effect; its result must survive JSON
  // Optional read-back for in-doubt actions: found => the effect happened (result returned,
  // status 'reconciled'); not found => stays in doubt. NEVER re-runs fn.
  reconcile?: () => Promise<{ found: true; result: T } | { found: false }>;
  leaseMs?: number; // how long a running call is believed alive. default 30_000. Keep fn well under it.
  classifyError?: (err: unknown) => ErrorClass; // default: defaultClassifyError
}

export interface GuardResult<T> {
  status: "executed" | "replayed" | "reconciled";
  result: T; // always JSON-normalized, so 'executed' and 'replayed' have the same shape
}

export type GuardErrorCode =
  | "payload_mismatch" // same key, different payload: a bug in how the key is built
  | "in_progress" // another call holds a live lease: retry shortly
  | "in_doubt" // outcome unknown: reconcile, or resolve() by hand. fn was NOT re-run
  | "terminal_failure" // this key failed terminally before (replayed from the record)
  | "not_recorded"; // fn succeeded but the result could not be saved; `result` holds it

export class GuardError extends Error {
  readonly code: GuardErrorCode;
  readonly key: string;
  readonly result?: unknown;
  constructor(code: GuardErrorCode, key: string, message: string, extra: { cause?: unknown; result?: unknown } = {}) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.name = "GuardError";
    this.code = code;
    this.key = key;
    this.result = extra.result;
  }
}

// ---- helpers -------------------------------------------------------------------------------

// Stable JSON: sorted keys, undefined dropped like JSON.stringify, Date via toJSON. Anything that
// JSON would silently mangle (Map, Set, bigint, functions, NaN) throws, because two different
// payloads must never get the same fingerprint.
export function canonicalJson(v: unknown): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "string":
    case "boolean":
      return JSON.stringify(v);
    case "number":
      if (!Number.isFinite(v)) throw new TypeError("guard: payload contains a non-finite number");
      return JSON.stringify(v);
    case "object": {
      const o = v as { toJSON?: () => unknown };
      if (typeof o.toJSON === "function") return canonicalJson(o.toJSON());
      if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonicalJson(x))).join(",")}]`;
      if (v instanceof Map || v instanceof Set) throw new TypeError("guard: payload contains a Map/Set; convert it first");
      const rec = v as Record<string, unknown>;
      const parts = Object.keys(rec)
        .sort()
        .filter((k) => rec[k] !== undefined)
        .map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`);
      return `{${parts.join(",")}}`;
    }
    default:
      throw new TypeError(`guard: payload contains a non-serializable ${typeof v}`);
  }
}

const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]); // failed before any request left

function httpStatus(err: unknown): number | undefined {
  const e = err as { status?: unknown; statusCode?: unknown; response?: { status?: unknown; statusCode?: unknown } } | null;
  for (const s of [e?.status, e?.statusCode, e?.response?.status, e?.response?.statusCode]) {
    if (typeof s === "number" && Number.isInteger(s) && s >= 100 && s <= 599) return s;
  }
  return undefined;
}

// Conservative on purpose: only say "did not run" when that is certain.
//   429                       -> not_executed (rejected before processing)
//   408, 409                  -> in_doubt (a timed-out or conflicting request may still be running)
//   other 4xx                 -> terminal (rejected: bad input, auth, declined...)
//   5xx, timeouts, resets,
//   anything unrecognised     -> in_doubt
//   ECONNREFUSED / DNS errors -> not_executed (nothing was ever sent)
export function defaultClassifyError(err: unknown): ErrorClass {
  const status = httpStatus(err);
  if (status !== undefined) {
    if (status === 429) return "not_executed";
    if (status >= 400 && status < 500 && status !== 408 && status !== 409) return "terminal";
    return "in_doubt";
  }
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = typeof e?.code === "string" ? e.code : typeof e?.cause?.code === "string" ? e.cause.code : undefined;
  return code !== undefined && NEVER_SENT.has(code) ? "not_executed" : "in_doubt";
}

const errorText = (err: unknown) =>
  (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 2000);

const roundTrip = <T>(v: T): T => JSON.parse(JSON.stringify(v === undefined ? null : v)) as T;

// ---- SQL (time is always the database's NOW(): no clock skew between app servers) -------------

const CLAIM = `INSERT INTO write_guard_actions (key, payload_hash, status, lease_owner, lease_expires_at)
VALUES ($1, $2, 'pending', $3, NOW() + ($4::double precision * INTERVAL '1 millisecond'))
ON CONFLICT (key) DO NOTHING`;

const READ = `SELECT payload_hash, status, response_json, error_text,
       COALESCE(lease_expires_at < NOW(), FALSE) AS lease_expired
  FROM write_guard_actions WHERE key = $1`;

const EXPIRE = `UPDATE write_guard_actions
   SET status = 'in_doubt', error_text = 'lease expired while pending', updated_at = NOW()
 WHERE key = $1 AND status = 'pending' AND lease_expires_at < NOW()`;

// Owner-guarded: only the call that claimed the key may finish it. 'in_doubt' is still allowed
// because a slow owner may find its row parked by someone else; what it learned is authoritative.
const COMPLETE = `UPDATE write_guard_actions
   SET status = 'completed', response_json = $3::jsonb, error_text = NULL, lease_expires_at = NULL, updated_at = NOW()
 WHERE key = $1 AND lease_owner = $2 AND status IN ('pending', 'in_doubt')`;

const TERMINAL = `UPDATE write_guard_actions
   SET status = 'failed_terminal', error_text = $3, lease_expires_at = NULL, updated_at = NOW()
 WHERE key = $1 AND lease_owner = $2 AND status IN ('pending', 'in_doubt')`;

const PARK = `UPDATE write_guard_actions
   SET status = 'in_doubt', error_text = $3, updated_at = NOW()
 WHERE key = $1 AND lease_owner = $2 AND status = 'pending'`;

const RELEASE = `DELETE FROM write_guard_actions
 WHERE key = $1 AND lease_owner = $2 AND status IN ('pending', 'in_doubt')`;

const RECONCILED = `UPDATE write_guard_actions
   SET status = 'completed', response_json = $2::jsonb, error_text = NULL, lease_expires_at = NULL, updated_at = NOW()
 WHERE key = $1 AND status = 'in_doubt'`;

interface Row {
  payload_hash: string;
  status: "pending" | "completed" | "failed_terminal" | "in_doubt";
  response_json: unknown;
  error_text: string | null;
  lease_expired: boolean;
}

// ---- guard() -------------------------------------------------------------------------------

export async function guard<T>(opts: GuardOptions<T>): Promise<GuardResult<T>> {
  const { pool, key } = opts;
  if (!key) throw new TypeError("guard: key is required");
  const leaseMs = opts.leaseMs ?? 30_000;
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new TypeError("guard: leaseMs must be a positive number");
  const classify = opts.classifyError ?? defaultClassifyError;
  const hash = createHash("sha256").update(canonicalJson(opts.payload)).digest("hex");
  const owner = randomUUID();

  // We know what happened (or know we cannot know): decide, record, and answer.
  const park = async (cause: unknown, why: string): Promise<GuardResult<T>> => {
    if (opts.reconcile) {
      let found: { found: true; result: T } | { found: false };
      try {
        found = await opts.reconcile();
      } catch (e) {
        throw new GuardError("in_doubt", key, `guard: ${why}; reconcile failed (${errorText(e)}). fn was not re-run`, { cause: e });
      }
      if (found.found) {
        let stored = found.result;
        try {
          stored = roundTrip(found.result);
          await pool.query(RECONCILED, [key, JSON.stringify(stored ?? null)]);
        } catch {
          // The effect is confirmed; failing to record it only means the next call reconciles again.
        }
        return { status: "reconciled", result: stored };
      }
    }
    throw new GuardError("in_doubt", key, `guard: ${why}; the action may or may not have happened, fn was not re-run`, { cause });
  };

  const run = async (): Promise<GuardResult<T>> => {
    let result: T;
    try {
      result = await opts.fn();
    } catch (err) {
      let kind: ErrorClass;
      try {
        kind = classify(err);
      } catch {
        kind = "in_doubt";
      }
      // Bookkeeping failures are swallowed: the row then stays 'pending', turns 'in_doubt' when its
      // lease lapses, and nothing is ever re-run. The caller still gets the real error.
      if (kind === "not_executed") {
        await pool.query(RELEASE, [key, owner]).catch(() => {});
        throw err;
      }
      if (kind === "terminal") {
        await pool.query(TERMINAL, [key, owner, errorText(err)]).catch(() => {});
        throw err;
      }
      await pool.query(PARK, [key, owner, errorText(err)]).catch(() => {});
      return park(err, `fn failed ambiguously (${errorText(err)})`);
    }

    try {
      const stored = roundTrip(result);
      await pool.query(COMPLETE, [key, owner, JSON.stringify(stored ?? null)]);
      return { status: "executed", result: stored };
    } catch (e) {
      throw new GuardError("not_recorded", key, `guard: fn succeeded but its result could not be recorded (${errorText(e)})`, {
        cause: e,
        result,
      });
    }
  };

  for (let attempt = 0; attempt < 5; attempt++) {
    const claimed = await pool.query(CLAIM, [key, hash, owner, leaseMs]);
    if (claimed.rowCount === 1) return run();

    const row = (await pool.query(READ, [key])).rows[0] as Row | undefined;
    if (!row) continue; // released between our failed claim and this read: claim again

    if (row.payload_hash !== hash) {
      throw new GuardError("payload_mismatch", key, "guard: this key was used with a different payload");
    }
    switch (row.status) {
      case "completed":
        return { status: "replayed", result: row.response_json as T };
      case "failed_terminal":
        throw new GuardError("terminal_failure", key, `guard: this action failed terminally before (${row.error_text ?? "no detail"})`);
      case "in_doubt":
        return park(undefined, row.error_text ?? "a previous call ended with an unknown outcome");
      case "pending":
        if (!row.lease_expired) throw new GuardError("in_progress", key, "guard: another call for this key is still running");
        await pool.query(EXPIRE, [key]); // its owner is presumed dead; the outcome is unknown, never retried
        continue; // re-read: now 'in_doubt'
    }
  }
  throw new GuardError("in_progress", key, "guard: key is contended, retry shortly");
}

// ---- operating it ----------------------------------------------------------------------------

export interface InDoubtRow {
  key: string;
  status: "in_doubt" | "pending";
  error_text: string | null;
  created_at: Date;
  updated_at: Date;
}

// Everything that needs a human (or a reconcile): parked calls and running calls whose lease lapsed.
export async function listInDoubt(pool: Pool): Promise<InDoubtRow[]> {
  const { rows } = await pool.query(
    `SELECT key, status, error_text, created_at, updated_at
       FROM write_guard_actions
      WHERE status = 'in_doubt' OR (status = 'pending' AND lease_expires_at < NOW())
      ORDER BY updated_at`,
  );
  return rows as InDoubtRow[];
}

// A human checked the provider and settles the question. Returns false if the key is not open.
//   { status: 'completed', result }  the action did happen: later calls replay this result
//   { status: 'not_executed' }       it did not happen: the key is cleared so a call may run it
export async function resolve(
  pool: Pool,
  key: string,
  outcome: { status: "completed"; result: unknown } | { status: "not_executed" },
): Promise<boolean> {
  const open = `(status = 'in_doubt' OR (status = 'pending' AND lease_expires_at < NOW()))`;
  const r =
    outcome.status === "completed"
      ? await pool.query(
          `UPDATE write_guard_actions
              SET status = 'completed', response_json = $2::jsonb, error_text = NULL, lease_expires_at = NULL, updated_at = NOW()
            WHERE key = $1 AND ${open}`,
          [key, JSON.stringify(roundTrip(outcome.result) ?? null)],
        )
      : await pool.query(`DELETE FROM write_guard_actions WHERE key = $1 AND ${open}`, [key]);
  return r.rowCount === 1;
}
