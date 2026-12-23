// Sends a signed refund webhook to a locally running server.
//   npm run webhook -- evt-1 o1            (event id, order id)
//   npm run webhook -- evt-1 o1 2000       (optional amount in minor units: partial refund)
// Send the same event id twice to watch the dedupe. The signature is Stripe-style (t=...,v1=...).
import { signHeader } from "../src/signature.ts";

const [eventId = `evt-${Date.now()}`, orderId = "o1", amount] = process.argv.slice(2);
const secret = process.env.WEBHOOK_SECRET;
if (!secret) throw new Error("WEBHOOK_SECRET is not set");

const body = JSON.stringify({ event_id: eventId, order_id: orderId, ...(amount ? { amount: Number(amount) } : {}) });
const res = await fetch(`http://localhost:${process.env.PORT ?? 3000}/webhooks/refund`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-signature": signHeader(body, secret) },
  body,
});
console.log(res.status, await res.text());
