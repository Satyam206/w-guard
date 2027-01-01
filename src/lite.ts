// Standalone guard(): protect ONE irreversible call with one Postgres table.
// Dependencies: `pg` and node:crypto only. Nothing else in this repo is needed to use this file.
//
//   await ensureSchema(pool);                       // once, at startup
//   const { status, result } = await guard({
//     pool,
//     key: `refund:${refundApprovalId}`,            // one key per APPROVED action (see "Keys" below)
//     payload: { refundApprovalId, orderId, amountCents }, // fingerprinted; same key + other payload = error
//     fn: () => payments.refund(orderId, amountCents),
//     reconcile: async () => { ... },               // optional: ask the provider what really happened
//   });
//
// Guarantee (not exactly-once): a call whose outcome is unknown (timeout, crash, 5xx) is parked as
// 'in_doubt' and fn is never run again automatically for that key. fn can run again for a key only
// if the provider rejected the call before processing it (429, connection refused: the key is
// released) or an operator clears it with resolve(..., 'not_executed'). It relies on the key
// identifying the action, the row still existing, and all callers sharing one database.
//
// Keys: the key names ONE approved action, and every retry of that action must reuse it. Give each
// approval its own id (refundApprovalId, intent id, ...) and put it in the key. Do NOT build the key
// from `orderId + amount`: two separate $20 partial refunds on one order a week apart would get the
// same key, and the second one would be silently "replayed" as the first and never sent. Also put
// the approval id in `payload`, so a retry stays bound to the approval it started with.
//
// Layer 1 (this file): stops blind retries and replays of ONE key. Layer 2 (yours, upstream):
// decides whether an approval may exist at all: refund ledger, remaining refundable amount, caps,
// one approver per order. guard() cannot stop two different approvals for the same order.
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
  // One key per approved action, reused by every retry of it, e.g. `refund:${refundApprovalId}`.
  // Not `orderId:amount`: that collides for two separate refunds of the same size. Not blank.
  key: string;
  // Args to fingerprint (JSON-like). Include the approval id so a retry stays bound to its approval;
  // the same key with a different payload is refused (payload_mismatch).
  payload: unknown;
  fn: () => Promise<T>; // the side effect; its result must survive JSON
  // Optional read-back for in-doubt actions: found => the effect happened (result returned,
  // status 'reconciled'); not found => stays in doubt. NEVER re-runs fn. `found: false` does NOT mean
  // "safe to retry": providers lag behind their own writes, so a lookup right after a timeout can
  // miss a refund that is about to appear.
  reconcile?: () => Promise<{ found: true; result: T } | { found: false }>;
  // Minimum gap between reconcile calls for a key that is ALREADY in doubt, so callers retrying in a
  // loop do not hammer a rate-limited provider status API. Default 0 = ask on every call. The first
  // look right after an ambiguous failure, and the first after a crashed owner's lease lapses, always
  // runs. Tracked in `updated_at` (no schema change); best-effort across processes.
  reconcileCooldownMs?: number;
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

// Atomically takes the right to reconcile an already-in-doubt key (at most one caller per cooldown).
const COOLDOWN_CLAIM = `UPDATE write_guard_actions
   SET updated_at = NOW()
 WHERE key = $1 AND status = 'in_doubt' AND updated_at <= NOW() - ($2::int * INTERVAL '1 millisecond')`;

const TOUCH = `UPDATE write_guard_actions SET updated_at = NOW() WHERE key = $1 AND status = 'in_doubt'`;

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
  if (typeof key !== "string" || !key.trim()) throw new TypeError("guard: key must be a non-blank string");
  const cooldownMs = opts.reconcileCooldownMs ?? 0;
  if (!Number.isInteger(cooldownMs) || cooldownMs < 0) throw new TypeError("guard: reconcileCooldownMs must be an integer >= 0");
  const leaseMs = opts.leaseMs ?? 30_000;
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new TypeError("guard: leaseMs must be a positive number");
  const classify = opts.classifyError ?? defaultClassifyError;
  const hash = createHash("sha256").update(canonicalJson(opts.payload)).digest("hex");
  const owner = randomUUID();

  // We know what happened (or know we cannot know): decide, record, and answer.
  // `repeat` = this key was already in doubt before this call: the reconcile cooldown applies.
  const park = async (cause: unknown, why: string, repeat = false): Promise<GuardResult<T>> => {
    const cooled = repeat && cooldownMs > 0;
    let mayAsk = !!opts.reconcile;
    if (mayAsk && cooled) {
      mayAsk = (await pool.query(COOLDOWN_CLAIM, [key, cooldownMs]).catch(() => null))?.rowCount === 1;
    }
    if (opts.reconcile && mayAsk) {
      const missed = () => (cooldownMs > 0 && !repeat ? pool.query(TOUCH, [key]).catch(() => {}) : undefined);
      let found: { found: true; result: T } | { found: false };
      try {
        found = await opts.reconcile();
      } catch (e) {
        await missed();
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
      await missed();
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

  let justExpired = false; // we just parked a crashed owner's row: its first reconcile is not throttled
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
        return park(undefined, row.error_text ?? "a previous call ended with an unknown outcome", !justExpired);
      case "pending":
        if (!row.lease_expired) throw new GuardError("in_progress", key, "guard: another call for this key is still running");
        justExpired = (await pool.query(EXPIRE, [key])).rowCount === 1; // owner presumed dead; outcome unknown, never retried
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

// A human checked the provider and settles the question. Returns false if the key is not open
// (in doubt, or for 'not_executed' also terminally failed).
//   { status: 'completed', result }  the action did happen: later calls replay this result
//   { status: 'not_executed' }       MANUAL ESCAPE HATCH. It deletes the record, so the next guard()
//                                    call with this key WILL run fn again. Use it only after the
//                                    provider has confirmed (their support can trace the original
//                                    request) that the first attempt never took effect and never will.
//                                    "Not found yet" in a status lookup is not that confirmation.
//                                    Also clears a 'failed_terminal' key (a rejection that was recorded
//                                    as final), for example after an expired API key is replaced. Same
//                                    rule: only after you know the rejected call did not take effect.
//                                    A 'completed' key is never cleared. resolve 'completed' still
//                                    applies to in-doubt keys only.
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
      : await pool.query(`DELETE FROM write_guard_actions WHERE key = $1 AND (${open} OR status = 'failed_terminal')`, [key]);
  return r.rowCount === 1;
}
