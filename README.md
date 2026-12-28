# write-guard

A Postgres-backed idempotency guard for risky, irreversible calls such as refunds. `src/lite.ts` is
the default entry point.

## With vs. without write-guard

You ask a payment provider for a refund and the request times out. You cannot tell whether it went
through. Retry, and you may refund twice. Skip it, and you may refund nothing. Both are wrong. The
correct move is to not retry, record that the outcome is unknown, and find out. `lite.ts` does that
bookkeeping around any function.

| Problem | Doing it yourself | `lite.ts` |
| --- | --- | --- |
| Concurrent retries of the same refund | a table plus a unique key or lock, and a rule for who waits | one caller runs it; the others get `in_progress` or the saved result |
| Same key reused with a different amount or order | store and compare a fingerprint | `payload_mismatch`, `fn` not called |
| Process dies mid-call | a lease or heartbeat, and a decision on what "stale" means | the lease uses the database clock; a lapsed lease becomes `in_doubt`, never a re-run |
| Timeout, 5xx, reset | decide case by case whether retrying is safe | parked as `in_doubt`; `fn` is never re-run automatically |
| 429, connection refused, DNS failure | know that nothing ran, then release the claim | key released; a retry may run |
| Finding out what happened | ad hoc scripts | a `reconcile` hook (you write the lookup), `reconcileCooldownMs`, `listInDoubt`, `resolve` |

What it does not do: choose a correct key for you (see "Keys and collisions"), write the provider
lookup for `reconcile`, alert anyone about in-doubt keys, or stop two different approvals from
refunding the same order (Layer 2, below).

## Pick your path

- **Path A (default): `src/lite.ts`.** One Postgres table (`write_guard_actions`), `pg` and
  `node:crypto` only. No LLM, webhooks or provider SDKs. Copy `src/lite.ts` and
  `sql/001_write_guard.sql` into your project.
- **Path B: full service.** Webhook receiver, background worker, a reference refund agent, refund
  caps and a journal CLI. It has its own guard (`src/guard.ts`) and does not use `lite.ts`.

## See it work

```
DATABASE_URL=postgres://user:pass@localhost:5432/scratch npm run demo
```

`examples/demo.ts` runs five scenarios against a fake provider (no network, no API keys): a double
submit, ten simultaneous callers, two separate $20 refunds on one order (plus the `orderId + amount`
key that swallows the second), a timeout where the refund actually went through (found by
`reconcile`), and a timeout where the provider's lookup lags (left `in_doubt` until an operator
resolves it).

It prints what happened and exits 1 if any check fails. It only writes `write_guard_actions` rows
and removes them at the end. Use a scratch database.

## Quick start (Path A)

```ts
import { ensureSchema, guard } from "./lite.ts";   // lite.ts copied next to this file; adjust the path

await ensureSchema(pool);   // once at startup. Or run sql/001_write_guard.sql in your own migrations instead

const key = `refund:${refundApprovalId}`;                  // one key per approved refund, never orderId + amount
const { status, result } = await guard({
  pool,
  key,
  payload: { refundApprovalId, orderId, amountCents },     // fingerprinted; retries stay bound to the approval
  fn: () => payments.refund(orderId, amountCents, { idempotencyKey: key }),
  reconcile: async () => {                                 // optional: ask the provider what happened
    const r = await payments.findRefundByApproval(refundApprovalId);
    return r ? { found: true, result: r } : { found: false };
  },
  reconcileCooldownMs: 30_000,                             // optional: do not poll a rate-limited status API
});
// status: 'executed' (we ran it) | 'replayed' (saved result) | 'reconciled' (provider confirmed it)
```

`payments` stands for your own provider client. `fn` runs at most once per key, ever. The import path
assumes you copied `lite.ts` beside the calling file; if your tooling does not allow `.ts` import
specifiers, use the extension your build expects.

## Keys and collisions

The key names **one approved action**, and every retry of that action reuses it. Give each approval
its own id (`refundApprovalId`, an intent id) and build the key from it: `refund:${refundApprovalId}`.

Do not use `orderId + amount`. Two separate $20 partial refunds on the same order a week apart get
the same key, so the second is "replayed" as the first and the customer is never refunded.

- A blank or whitespace-only key is rejected with a `TypeError`.
- Put the approval id in `payload` too. The payload hash is strict: the same key with a different
  amount or order is refused (`payload_mismatch`) instead of being treated as the same refund.
- Pass the same id to the provider as its idempotency key and in its metadata field when it has
  them. See [`examples/reconcile-stripe.md`](examples/reconcile-stripe.md) for a copy-paste
  `reconcile()` (a snippet in a doc, not an importable module).

## Outcomes

`executed`, `replayed` and `reconciled` are returned as `status`. The rest are thrown as
`GuardError` with that `code`.

| Outcome | When | `fn` ran? |
| --- | --- | --- |
| `executed` | first call, `fn` succeeded and the result was recorded | yes, now |
| `replayed` | key already completed; the saved result is returned | no |
| `reconciled` | key was in doubt and `reconcile` found the effect at the provider | no |
| `in_doubt` (thrown) | outcome unknown: 5xx, 408, 409, timeout, reset, crash, or `reconcile` found nothing or failed | never again automatically |
| `in_progress` (thrown) | another call holds a live lease (`leaseMs`, default 30 s); retry shortly | not by this call |
| `payload_mismatch` (thrown) | same key, different payload | no |
| `terminal_failure` (thrown) | `fn` was definitively rejected before (HTTP 4xx). The first caller gets the original error; later calls get this | no |
| `not_recorded` (thrown) | `fn` succeeded but saving the result failed; the error carries `result`; the row stays pending and goes in doubt when its lease lapses | yes, once |

Two failures are not recorded as outcomes at all: a 429 or a refused connection / DNS error means
nothing ran, so the key is released and the original error is rethrown, and a retry may run `fn`.
Override the classification with `classifyError`. Results must survive JSON: a `Date` comes back as a
string, on the first run too. Keep `fn` well under `leaseMs`.

## In doubt: `reconcile`, cooldown and `resolve`

- **`found: false` is not safe to retry.** A timed-out request can still land, and provider list
  endpoints lag their own writes. `guard()` never re-runs `fn` because of it. The safe sequence is:
  keep checking status, ask the provider to trace the original request if their records stay silent,
  and clear the key only after they confirm the first attempt failed for good.
- **`reconcileCooldownMs`** (default 0, ask every time) sets a minimum gap per key between lookups.
  Retries of an in-doubt key inside the gap skip `reconcile` and throw `in_doubt` at once. The first
  look after an ambiguous failure, and the first after a crashed owner's lease lapses, are never
  throttled. It is tracked in the row's `updated_at` (no schema change) and is best-effort across
  processes.
- **`resolve(pool, key, { status: "not_executed" })` is a manual escape hatch.** It deletes the
  record, so the next call with that key runs `fn` again. Use it only after the provider has
  confirmed the first attempt never took effect. A status lookup that found nothing is not that
  confirmation.

## Layer 1 vs Layer 2

`guard()` is layer 1, the execution guard: it stops blind retries and replays of **one** key. It
cannot tell that two different approvals are refunding the same order twice. That is layer 2, which
you build upstream of `guard()`: a refund ledger, a refundable-amount check (`order.amount -
refunded - pending approvals`), caps, and one approver per order. Both layers are needed.

## Operating it

`lite.ts` has no CLI. Operators use two functions:

```ts
const open = await listInDoubt(pool);   // parked calls, plus running calls whose lease lapsed
await resolve(pool, key, { status: "completed", result });   // it did happen: later calls replay result
await resolve(pool, key, { status: "not_executed" });        // escape hatch above; returns false if the key is not open
```

Clocks: `lite.ts` takes every time from Postgres `NOW()` (leases, lapse detection, cooldown), so app
server clocks do not matter to it.

## Testing

```
npm install
npm test                                       # whole repo: SQLite service tests + pure lite.ts tests
```

Without `TEST_DATABASE_URL`, `npm test` skips the 21 Postgres tests in `test/lite.test.ts`. To run
those, set it to a scratch database. Windows `cmd`:

```
set TEST_DATABASE_URL=postgres://user:pass@localhost:5432/scratch
npx vitest run test/lite.test.ts               # only the lite.ts tests (24, all run)
npm test                                       # everything, including the Postgres-only service tests
```

(PowerShell: `$env:TEST_DATABASE_URL="..."`; bash: `TEST_DATABASE_URL=... npx vitest run test/lite.test.ts`.)

`test/lite.test.ts` creates only `write_guard_actions` and uses unique keys, but use a scratch
database anyway: with `TEST_DATABASE_URL` set, the full service's tests delete all rows from its
tables (`events`, `inbox`, `orders`, `refund_budget`, `tool_executions`). Do not point it at a
database with real data. Docker and SSL-warning notes are in
[`docs/full-service.md`](docs/full-service.md#tests-whole-repo).

## Full service (Path B)

The repo also contains a reference service built around a refund agent: signed webhook receiver,
background worker with retries and dead letters, refund caps, timeouts, escalation and a journal CLI.
It has its own guard (`src/guard.ts`), does not use `lite.ts`, and is optional. Everything about it,
including the production checklist, is in [`docs/full-service.md`](docs/full-service.md).
