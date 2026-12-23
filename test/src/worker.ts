import type { Db } from "./db.ts";
import { handleEvent, type AgentDeps } from "./agent.ts";

export interface WorkerOptions {
  deps: AgentDeps & { now: () => string };
  maxAttempts?: number; // an event that failed this many times is parked (dead letter)
  backoffMs?: number; // wait this long after a failure before the next attempt
  batch?: number; // events picked per tick
  onDead?: (info: { eventId: string; attempts: number; error: string }) => Promise<void>;
}

interface Candidate {
  event_id: string;
  source: string;
  task: string;
}

// Pulls work from the inbox. Safe to run in several processes at once: handleEvent claims each
// event with the atomic door insert/reclaim, so exactly one worker runs a given event, and a worker
// that loses the claim simply skips it. Writes are protected separately by the idempotency ledger.
export function createWorker(opts: WorkerOptions) {
  const { db, now } = opts.deps;
  const maxAttempts = opts.maxAttempts ?? 5;
  const backoffMs = opts.backoffMs ?? 30_000;
  const batch = opts.batch ?? 10;

  // One pass over the eligible events. Eligible = never started, or failed (after the backoff),
  // or its worker died (lease expired), and still under the attempt limit.
  async function tick() {
    const t = now();
    const failedBefore = new Date(Date.parse(t) - backoffMs).toISOString();
    const { rows } = await db.query<Candidate>(
      `SELECT i.event_id, i.source, i.task
         FROM inbox i LEFT JOIN events e ON e.event_id = i.event_id
        WHERE e.event_id IS NULL
           OR (e.attempts < $3 AND (
                (e.status = 'failed' AND e.completed_at <= $4)
             OR (e.status = 'processing' AND e.lease_until < $1)))
        ORDER BY i.received_at, i.event_id
        LIMIT $2`,
      [t, batch, maxAttempts, failedBefore],
    );

    let processed = 0;
    let failed = 0;
    let dead = 0;
    for (const c of rows) {
      try {
        const r = await handleEvent(opts.deps, { eventId: c.event_id, source: c.source, task: c.task });
        if (r.ran) processed++; // not ran = another worker holds it
      } catch (err) {
        failed++;
        const { rows: ev } = await db.query<{ attempts: number | string }>(
          `SELECT attempts FROM events WHERE event_id = $1`,
          [c.event_id],
        );
        const attempts = Number(ev[0]?.attempts ?? 0);
        if (attempts >= maxAttempts) {
          dead++;
          try {
            await opts.onDead?.({ eventId: c.event_id, attempts, error: err instanceof Error ? err.message : String(err) });
          } catch (alertErr) {
            console.error("[worker] onDead failed", alertErr); // still listed by deadLetters()
          }
        }
      }
    }
    return { processed, failed, dead };
  }

  // Poll loop. Ticks never overlap; stop() waits for the tick in flight.
  function start(intervalMs = 2000) {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current: Promise<unknown> = Promise.resolve();
    const loop = async () => {
      if (stopped) return;
      current = tick().catch((err) => console.error("[worker] tick failed", err));
      await current;
      if (!stopped) timer = setTimeout(loop, intervalMs);
    };
    void loop();
    return {
      stop: async () => {
        stopped = true;
        if (timer) clearTimeout(timer);
        await current;
      },
    };
  }

  return { tick, start };
}

// Events that gave up (or whose worker keeps dying) and need a human.
export async function deadLetters(db: Db, now: string, maxAttempts = 5) {
  const { rows } = await db.query<{
    event_id: string;
    task: string;
    attempts: number | string;
    status: string;
    result_json: string | null;
  }>(
    `SELECT i.event_id, i.task, e.attempts, e.status, e.result_json
       FROM inbox i JOIN events e ON e.event_id = i.event_id
      WHERE e.attempts >= $1
        AND (e.status = 'failed' OR (e.status = 'processing' AND e.lease_until < $2))
      ORDER BY i.received_at`,
    [maxAttempts, now],
  );
  return rows.map((r) => ({
    event_id: r.event_id,
    task: r.task,
    attempts: Number(r.attempts),
    status: r.status,
    error: r.result_json ? (JSON.parse(r.result_json) as { error?: string }).error ?? null : null,
  }));
}
