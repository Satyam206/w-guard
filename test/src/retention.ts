import type { Db } from "./db.ts";

// Deletes finished runs older than `olderThanMs`, receipts and event row together.
// Kept on purpose:
//   - any run that still has a started/unknown receipt (a human or reconcile has not settled it)
//   - events that are still 'processing'
// Events and their receipts go as a unit: if a receipt vanished while its event stayed reclaimable,
// a redelivered webhook could re-run the agent and refund again. Keep `olderThanMs` longer than your
// webhook provider's longest retry window, because after the purge a redelivery looks like a new event.
export async function purgeOld(db: Db, now: string, olderThanMs: number) {
  const cutoff = new Date(Date.parse(now) - olderThanMs).toISOString();
  const purgeable = `status IN ('done', 'failed') AND completed_at < $1
    AND NOT EXISTS (
      SELECT 1 FROM tool_executions x
       WHERE x.event_id = events.event_id AND x.status IN ('started', 'unknown'))`;

  return db.tx(async (t) => {
    const ex = await t.query(
      `DELETE FROM tool_executions
        WHERE status IN ('succeeded', 'blocked')
          AND event_id IN (SELECT event_id FROM events WHERE ${purgeable})`,
      [cutoff],
    );
    // The inbox row goes with its event: left behind, the worker would see an event with no
    // events row and run it again as if it were new.
    await t.query(`DELETE FROM inbox WHERE event_id IN (SELECT event_id FROM events WHERE ${purgeable})`, [cutoff]);
    const ev = await t.query(`DELETE FROM events WHERE ${purgeable}`, [cutoff]);
    return { executions: ex.rowCount, events: ev.rowCount };
  });
}
