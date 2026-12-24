# Example: a `reconcile()` for a payment provider (Stripe-style)

This is a copy-paste pattern, not part of `src/lite.ts`. `lite.ts` has no provider SDK and never
will: you write the lookup, it only needs the answer in one of two shapes:

```ts
{ found: true, result }   // the refund exists at the provider
{ found: false }          // the lookup did not find it
```

## The pattern

Three habits make the lookup possible:

1. **One id per approved refund** (`refundApprovalId`), created by your approval step. It is the
   `guard()` key (`refund:${refundApprovalId}`) and it is in the `payload`.
2. **Send that id to the provider twice**: as the provider's idempotency key, and in the refund's
   metadata / notes field. The metadata is what lets you find the refund later.
3. **Reconcile by that id**, never by `orderId + amount`: two separate $20 refunds on one order
   look identical to an amount match.

```ts
import { guard } from "../src/lite.ts";

// `stripe` is your own client. Field names below follow Stripe's refund API; check your provider's
// docs for the exact names (Razorpay calls the metadata field `notes`, for example).
async function refundOnce(opts: { refundApprovalId: string; paymentIntentId: string; orderId: string; amountCents: number }) {
  const { refundApprovalId, paymentIntentId, orderId, amountCents } = opts;

  return guard({
    pool,
    key: `refund:${refundApprovalId}`,
    payload: { refundApprovalId, orderId, paymentIntentId, amountCents },

    fn: () =>
      stripe.refunds.create(
        { payment_intent: paymentIntentId, amount: amountCents, metadata: { refund_approval_id: refundApprovalId } },
        { idempotencyKey: `refund:${refundApprovalId}` }, // same id the guard uses
      ),

    // Called right after an ambiguous failure, and again on later retries of an in-doubt key.
    reconcile: async () => {
      const list = await stripe.refunds.list({ payment_intent: paymentIntentId, limit: 100 });
      const mine = list.data.find((r) => r.metadata?.refund_approval_id === refundApprovalId);
      return mine ? { found: true, result: mine } : { found: false };
    },

    // Many retries of an in-doubt key must not hammer a rate-limited list API.
    reconcileCooldownMs: 30_000,
  });
}
```

## `found: false` does NOT mean "safe to retry"

A lookup can miss a refund that really exists:

- **Read-after-write lag.** The provider's list/search endpoints can trail its write path by seconds
  or longer. A request that timed out for you may still be in flight, or committed but not yet
  listed.
- **A timeout is not a rejection.** Your client gave up; the provider may not have.
- **Pagination and filters.** A lookup that only reads the first page can miss it.

So `guard()` never re-runs `fn` after `found: false`: the key stays in doubt and the caller gets an
`in_doubt` error. What to do next:

1. Keep asking `check status` only (the cooldown keeps this cheap). Do not send the refund again.
2. If the provider's records still do not show it after a reasonable time, ask the provider to trace
   the original request using the idempotency key / approval id.
3. Only when they confirm the first attempt failed for good, clear the key by hand:
   `await resolve(pool, key, { status: "not_executed" })`. If they confirm it did happen:
   `await resolve(pool, key, { status: "completed", result })`.

Check your provider's idempotency window as well (Stripe's is 24 hours): after it, the provider can
no longer protect a late retry, which is one more reason `guard()` never retries by itself.

## Layer 1 vs Layer 2

| Layer | Who | Stops |
| --- | --- | --- |
| 1. `guard()` | this repo, `src/lite.ts` | blind retries and replays of **one** approved refund (same key) |
| 2. approval / ledger | your system, upstream of `guard()` | two **different** approvals for one order: refundable-amount checks against a ledger, per-order and per-day caps, a single approver per order |

`guard()` trusts that each key is a distinct, approved action. If two agents each create their own
`refundApprovalId` for the same order, both get a key and both refunds run. That must be prevented
before `guard()` is called, for example by recording approvals in a ledger and refusing an approval
that exceeds `order.amount - already_refunded - pending_approvals`.
