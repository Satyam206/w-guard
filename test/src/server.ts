import { Hono } from "hono";
import { z } from "zod";
import type { Db } from "./db.ts";
import { enqueue } from "./inbox.ts";
import { verifySignature } from "./signature.ts";

// ids end up inside the LLM prompt, so keep them to a boring character set
const Id = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
// amount (minor units) is optional: omit it for a full refund of whatever is still refundable
const Body = z.object({ event_id: Id, order_id: Id, amount: z.number().int().positive().optional() });

// The webhook only verifies, validates and stores the event, then answers right away.
// The agent runs later in the worker (worker.ts), so slow models never hit provider timeouts.
// `secret` may be a list: during rotation both the new and the previous secret are accepted.
export function createApp(opts: {
  db: Db;
  now: () => string;
  secret: string | string[];
  toleranceSec?: number;
}) {
  const secrets = [opts.secret].flat().filter(Boolean);
  if (secrets.length === 0) throw new Error("createApp needs at least one webhook secret");
  const app = new Hono();

  app.post("/webhooks/refund", async (c) => {
    const raw = await c.req.text();
    const verdict = verifySignature({
      body: raw,
      header: c.req.header("x-signature"),
      secrets,
      nowSec: Math.floor(Date.parse(opts.now()) / 1000),
      toleranceSec: opts.toleranceSec,
    });
    if (verdict === "invalid") return c.json({ error: "bad_signature" }, 401);
    if (verdict === "expired") return c.json({ error: "signature_expired" }, 401);

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return c.json({ error: "bad_request" }, 400);
    }
    const body = Body.safeParse(json);
    if (!body.success) return c.json({ error: "bad_request" }, 400);

    try {
      const accepted = await enqueue(
        opts.db,
        {
          eventId: body.data.event_id,
          source: "webhook",
          task:
            body.data.amount === undefined
              ? `Refund order ${body.data.order_id} in full and send the customer a confirmation.`
              : `Refund ${body.data.amount} (minor units) of order ${body.data.order_id} and send the customer a confirmation.`,
        },
        opts.now(),
      );
      return accepted ? c.json({ status: "accepted" }, 202) : c.json({ status: "duplicate" }, 200);
    } catch {
      return c.json({ error: "retry_later" }, 503); // nothing stored: the provider's retry is safe
    }
  });

  return app;
}
