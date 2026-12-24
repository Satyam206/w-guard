# write-guard

A Postgres-backed idempotency guard for risky, irreversible calls such as refunds. `src/lite.ts` is
the default entry point. A larger reference service (webhook receiver, worker, refund caps) is
documented [below the line](#full-service-reference).

## Pick your path

- **Path A (default): `src/lite.ts`.** One Postgres table (`write_guard_actions`), `pg` and
  `node:crypto` only. No LLM, webhooks or provider SDKs. Copy `src/lite.ts` and
  `sql/001_write_guard.sql` into your project.
- **Path B: full service.** Webhook receiver, background worker, a reference refund agent, refund
  caps and a journal CLI. It has its own guard (`src/guard.ts`) and does not use `lite.ts`.

## Quick start (Path A)

```ts
import { ensureSchema, guard } from "./lite.ts";

await ensureSchema(pool);                                  // once at startup; idempotent, concurrency-safe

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

`payments` stands for your own provider client. `fn` runs at most once per key, ever.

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

## Testing Path A

```
npm install
npm test                                              # pure tests only for lite.ts
TEST_DATABASE_URL=postgres://... npm test             # also runs the 24 lite.ts tests against Postgres
```

`test/lite.test.ts` creates only `write_guard_actions` and uses unique keys. Use a disposable
database anyway: the other test files delete all rows from the full service's tables.

---

## Full service reference

Everything below is Path B, a reference service built around a refund agent. Requires Node 22.13+
(the SQLite test adapter uses `node:sqlite`) and PostgreSQL.


### Overview and usage

1. **Door dedupe** (`events.ts`): atomic `INSERT ... ON CONFLICT DO NOTHING` before the LLM runs.
2. **Idempotency gate** (`guard.ts`): key = run + tool + canonical args; retries return the saved receipt.
3. **Stale-state check**: tool `precheck` plus an optimistic `UPDATE ... WHERE version = $n`.
4. **Receipts**: every guarded write attempt is a row in `tool_executions`.

```ts
const guard = createGuard({ db, escalation: orderEscalation(escalateTool) });

await runOnce(db, { eventId, source: "webhook" }, now, async () => {
  const order = await getOrder(db, { order_id });               // read (null if unknown)
  if (!order) return;
  const r = await guard.write({ eventId }, issueRefund,          // guarded write
    { order_id, amount: order.amount - order.refunded, expected_version: order.version });
  // r.status: succeeded | blocked | in_doubt | in_progress
});
```

`in_progress` means another call with the same key is still running: back off
and retry. `blocked` and `in_doubt` are escalated automatically.

### Escalation and retention

Set `ESCALATION_WEBHOOK_URL` (Slack incoming webhook or any endpoint accepting `{"text": ...}`) and
escalations are posted there; a non-2xx response is recorded as in doubt, not as delivered.
`purgeOld` (run daily by `main.ts`, `RETENTION_DAYS`, default 30) deletes finished runs older than
that, receipts, inbox row and event together, and always keeps anything still unresolved. Keep the window
longer than your webhook provider's retry window: after a purge, a redelivery looks like a new event
(the signature's 5-minute window still rejects replays of old captured requests).

### Partial refunds

`issue_refund` refunds `amount` (minor units) up to what is still refundable (`amount - refunded`).
Orders keep a running `refunded` total; status flips to `refunded` only when it reaches the order
amount. The webhook body takes an optional `amount`; omit it for a full refund of the remainder.
Existing Postgres databases get the new column from `src/schema.pg-upgrade.sql`, which `main.ts`
and the tests run automatically.

### Resolving `in_doubt` (full service)

A write that may or may not have happened (timeout after the request left, worker died mid-call)
is never retried. A tool can implement `reconcile(db, input)` to ask the outside world and return
`succeeded` (with the output), `not_executed` or `unknown`. `guard.reconcile(tools)` settles the
receipts from those answers; `main.ts` runs it every minute. `makeSendConfirmation(send, check)`
takes your provider lookup as `check`. `issue_refund` can safely say `not_executed` only when the
order is provably untouched. `guard.inDoubt()` lists what is still open.

```
npm run journal -- evt-1        # evidence trail for one run
npm run journal -- --in-doubt   # everything still unresolved
```

### Agent loop

`src/agent.ts` is a provider-neutral loop: `handleEvent` (called by the worker) claims the event, then
`runAgent` alternates model replies and tool calls. Reads (`get_order`) run directly; writes go
through `guard.write`. Policy is plain code: the first write that is not `succeeded` ends the run
(`escalated`, or `in_progress`, which throws so the worker retries it after the backoff). Malformed
arguments go back to the model without paging a human. Plug in a real LLM by implementing
`Model.next(messages)`; tests use a scripted model.

### Webhook signature

Stripe-style, in the `x-signature` header: `t=<unix seconds>,v1=<hex HMAC-SHA256>`, where the HMAC is
over `"<t>.<raw request body>"` with the shared secret (`src/signature.ts`; `npm run webhook` signs
this way). The receiver rejects:

- anything not correctly signed (`401 bad_signature`);
- a correctly signed request whose timestamp is more than 5 minutes from the server clock, in either
  direction (`401 signature_expired`). The timestamp is inside the signed text, so a captured request
  cannot be given a fresh one.

Replay inside the window is harmless because the event id is deduplicated; replay after it is
rejected, which also closes the "replay a purged event" gap. Senders that retry for days must sign
each attempt freshly (Stripe-style senders do). Keep server clocks synced.

Rotating the secret without downtime: set `WEBHOOK_SECRET_PREVIOUS` to the old one, switch the sender
to the new one, then remove the variable. A header may also carry several `v1=` values.

### Background worker

The webhook never runs the agent. It verifies the signature, validates the body, stores the event in
the `inbox` table with one atomic insert and answers `202` (or `200 duplicate` for a redelivery), so
slow models can't hit the provider's timeout. `src/worker.ts` polls the inbox and runs each event
through `handleEvent`:

- **Several workers are safe.** Each event is claimed with the atomic door insert/reclaim, so exactly
  one worker runs it; the others skip it. Writes stay protected by the idempotency ledger regardless.
- **Retries.** A failed event (model down, crash in the agent) is retried after `backoffMs` (30 s) up
  to `MAX_ATTEMPTS` (5). A worker that dies mid-run is covered by the event lease (5 min).
- **Dead letters.** After the last attempt the event is parked, `ESCALATION_WEBHOOK_URL` is notified
  once, and it shows up in `npm run journal -- --dead`.
- **Shutdown.** `SIGTERM`/`SIGINT` finishes the run in flight before exiting.

### Refund limits

Two hard caps, enforced in code so a confused or prompt-injected model cannot get past them
(`makeIssueRefund({ maxAmount, dailyLimit })`, set in the service with `REFUND_MAX_AMOUNT` and
`REFUND_DAILY_LIMIT`, minor units):

- **Per refund.** A refund above `maxAmount` is blocked with `exceeds_refund_limit`.
- **Per UTC day.** Total refunded across all orders may not pass `dailyLimit`; the refund that would
  is blocked with `daily_limit_reached`. The total lives in `refund_budget`, updated by one atomic
  capped `UPDATE` inside the refund's own transaction, so concurrent refunds cannot overshoot and a
  blocked refund leaves nothing behind.

A blocked refund is escalated like any other block. The review path is a human issuing it outside
the agent; the agent cannot approve its own refund. Blocks are sticky per event (same event and
arguments replay the block), so a later day's retry needs a new event.

### Timeouts

Every call that can hang has a deadline, and the deadline cancels the request (`AbortSignal`):

| What | Default | Set with | On expiry |
| --- | --- | --- | --- |
| Model call | 60 s | `modelTimeoutMs` (agent deps) | the attempt fails; the worker retries after the backoff |
| Whole run (checked between steps) | 120 s | `maxRunMs` (agent deps) | the attempt fails with `run_timeout`; writes already done replay safely |
| External write (`send_confirmation`, escalation) | 15 s | `toolTimeoutMs` (guard) or `tool.timeoutMs` | receipt becomes `in_doubt`, escalated, settled by `reconcile` |
| Escalation webhook request | 10 s | `webhookNotifier(url, fetch, ms)` | throws, so the escalation is recorded as in doubt |

A write timeout means "unknown", never "did not happen": the request may still have gone through,
which is why the receipt goes to `reconcile` instead of being retried. Atomic database writes
(`issue_refund`) are not cut short. Keep these invariants when tuning: `toolTimeoutMs` below the
write in-progress window (60 s; the guard refuses otherwise), and the worst-case run (`maxRunMs` +
one model call + a step's tool calls) well below the event lease (5 min), or a slow run is treated
as crashed and picked up by a second worker.

### Run the service

```
copy .env.example .env      # (macOS/Linux: cp) then fill in DATABASE_URL, ANTHROPIC_API_KEY, WEBHOOK_SECRET
npm start                   # set DEMO_SEED=1 once to create a sample paid order "o1"
npm run webhook -- evt-1 o1 # signed test webhook (answers 202); run it twice to see the dedupe
```

`src/server.ts` verifies the signature (next section) before anything else, then queues the event
(see above). `src/claude.ts` implements `Model` on the Anthropic Messages API (model from
`ANTHROPIC_MODEL`). In `src/main.ts`, `send_confirmation` is a stub that only logs (no email is
sent) and `escalate_to_human` posts to `ESCALATION_WEBHOOK_URL` when set, otherwise it logs.

### Before production

Known gaps, in rough order of importance:

- [ ] **Real confirmation provider.** `send_confirmation` is a stub. Replace it, and pass a `check`
      (was this message sent?) to `makeSendConfirmation`, or in-doubt confirmations never settle by themselves.
- [ ] **Match your sender's signing.** `src/signature.ts` implements the Stripe-style scheme. If your
      real sender signs differently, adapt that one file and keep a timestamp window.
- [ ] **Set the refund limits** (`REFUND_MAX_AMOUNT`, `REFUND_DAILY_LIMIT`); unset means that cap is off
      (the service warns at startup). Anyone holding `WEBHOOK_SECRET` can still request refunds up to
      those limits on any order, so keep the secret tight.
- [ ] **Tune timeouts** to your providers (see "Timeouts"); the defaults are conservative guesses.
- [ ] **Alerting.** Set `ESCALATION_WEBHOOK_URL` (it also receives dead-letter alerts), and watch
      `npm run journal -- --in-doubt` and `-- --dead`: either being non-empty needs a human.
- [ ] **Postgres.** Keep the default READ COMMITTED isolation, run the concurrency tests against your
      real Postgres version in CI, and keep app-server clocks synced: the full service's event and write leases, timeouts and webhook signature window use app-side timestamps (`lite.ts` uses Postgres `NOW()` and is unaffected).
- [ ] **Verify and pin.** Run `npm run typecheck`, pin the `@anthropic-ai/sdk` version, set `ANTHROPIC_MODEL`.
- [ ] **Hygiene.** Leave `DEMO_SEED` unset, back up the database, and treat `tool_executions.input_json`
      as sensitive (it stores tool arguments, including confirmation message text).

### Tests

```
npm install
npm test                                              # SQLite, in memory
TEST_DATABASE_URL=postgres://... npm test             # also runs real-concurrency tests
```

Use a disposable database for `TEST_DATABASE_URL`: the other tests delete all rows
from `events`, `inbox`, `orders`, `refund_budget` and `tool_executions`. Test files run one at a time
because they share that database.

A local Postgres is much faster than a hosted one (every query is a network
round trip). Quickest option:

```
docker run --rm -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:16
# bash:        TEST_DATABASE_URL=postgres://postgres:pw@localhost:5432/postgres npm test
# PowerShell:  $env:TEST_DATABASE_URL="postgres://postgres:pw@localhost:5432/postgres"; npm test
```

If a hosted URL prints an SSL-mode warning, append `?uselibpqcompat=true&sslmode=require`
(keeps today's behaviour) or use `sslmode=verify-full`.
