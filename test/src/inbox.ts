import type { Db } from "./db.ts";

// The door for webhooks: a single atomic insert. true = newly accepted, false = already known.
// Redelivery of a known event never creates a second row, so it can never create a second run.
export async function enqueue(
  db: Db,
  e: { eventId: string; source: string; task: string },
  now: string,
): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO inbox (event_id, source, task, received_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (event_id) DO NOTHING`,
    [e.eventId, e.source, e.task, now],
  );
  return r.rowCount === 1;
}
