import type { Db } from "./db.ts";

export type Admission =
  | { admitted: true }
  | { admitted: false; reason: "duplicate_done" | "duplicate_in_flight"; result: unknown };

const addMs = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

// Door-level dedupe. Runs BEFORE the LLM is invoked.
//   1. INSERT ... ON CONFLICT DO NOTHING is the atomic claim: exactly one caller gets rowCount 1.
//   2. A 'failed' event, or a 'processing' event whose lease expired (crashed worker),
//      can be reclaimed by exactly one caller (the UPDATE moves lease_until forward).
//      Reprocessing is safe because every write tool is behind the idempotency ledger.
export async function admitEvent(
  db: Db,
  e: { eventId: string; source: string },
  now: string,
  leaseMs = 5 * 60_000,
): Promise<Admission> {
  const lease = addMs(now, leaseMs);

  const ins = await db.query(
    `INSERT INTO events (event_id, source, status, attempts, lease_until, received_at)
     VALUES ($1, $2, 'processing', 1, $3, $4)
     ON CONFLICT (event_id) DO NOTHING`,
    [e.eventId, e.source, lease, now],
  );
  if (ins.rowCount === 1) return { admitted: true };

  const reclaim = await db.query(
    `UPDATE events
        SET status = 'processing', attempts = attempts + 1, lease_until = $2
      WHERE event_id = $1
        AND (status = 'failed' OR (status = 'processing' AND lease_until < $3))`,
    [e.eventId, lease, now],
  );
  if (reclaim.rowCount === 1) return { admitted: true };

  const { rows } = await db.query<{ status: string; result_json: string | null }>(
    `SELECT status, result_json FROM events WHERE event_id = $1`,
    [e.eventId],
  );
  const row = rows[0];
  return {
    admitted: false,
    reason: row?.status === "done" ? "duplicate_done" : "duplicate_in_flight",
    result: row?.result_json ? JSON.parse(row.result_json) : null,
  };
}

export async function completeEvent(
  db: Db,
  eventId: string,
  status: "done" | "failed",
  result: unknown,
  now: string,
): Promise<void> {
  await db.query(
    `UPDATE events SET status = $2, result_json = $3, completed_at = $4 WHERE event_id = $1`,
    [eventId, status, result === undefined ? null : JSON.stringify(result), now],
  );
}

// Convenience wrapper: admit -> run the agent -> record the outcome.
export async function runOnce<T>(
  db: Db,
  e: { eventId: string; source: string },
  now: () => string,
  fn: () => Promise<T>,
): Promise<{ ran: true; result: T } | { ran: false; reason: string; result: unknown }> {
  const admission = await admitEvent(db, e, now());
  if (!admission.admitted) return { ran: false, reason: admission.reason, result: admission.result };
  try {
    const result = await fn();
    await completeEvent(db, e.eventId, "done", result, now());
    return { ran: true, result };
  } catch (err) {
    await completeEvent(db, e.eventId, "failed", { error: String(err) }, now());
    throw err;
  }
}
