# write-guard

Deterministic write-guard for single-agent tool calls. Plain code in front of
the tools: no LLM supervisor, no orchestration framework.

Requires Node 22.13+ (the SQLite test adapter uses `node:sqlite`) and PostgreSQL for the service.

1. **Door dedupe** (`events.ts`): atomic `INSERT ... ON CONFLICT DO NOTHING` before the LLM runs.
2. **Idempotency gate** (`guard.ts`): key = run + tool + canonical args; retries return the saved receipt.
3. **Stale-state check**: tool `precheck` plus an optimistic `UPDATE ... WHERE version = $n`.
4. **Receipts**: every guarded write attempt is a row in `tool_executions`.

## Usage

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

## Escalation and retention

Set `ESCALATION_WEBHOOK_URL` (Slack incoming webhook or any endpoint accepting `{"text": ...}`) and
escalations are posted there; a non-2xx response is recorded as in doubt, not as delivered.
`purgeOld` (run daily by `main.ts`, `RETENTION_DAYS`, default 30) deletes finished runs older than
that, receipts, inbox row and event together, and always keeps anything still unresolved. Keep the window
longer than your webhook provider's retry window: after a purge, a redelivery looks like a new event
(the signature's 5-minute window still rejects replays of old captured requests).

## Partial refunds

`issue_refund` refunds `amount` (minor units) up to what is still refundable (`amount - refunded`).
Orders keep a running `refunded` total; status flips to `refunded` only when it reaches the order
amount. The webhook body takes an optional `amount`; omit it for a full refund of the remainder.
Existing Postgres databases get the new column from `src/schema.pg-upgrade.sql`, which `main.ts`
and the tests run automatically.

## Resolving `in_doubt`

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

## Agent loop

`src/agent.ts` is a provider-neutral loop: `handleEvent` (called by the worker) claims the event, then
`runAgent` alternates model replies and tool calls. Reads (`get_order`) run directly; writes go
through `guard.write`. Policy is plain code: the first write that is not `succeeded` ends the run
(`escalated`, or `in_progress`, which throws so the worker retries it after the backoff). Malformed
arguments go back to the model without paging a human. Plug in a real LLM by implementing
`Model.next(messages)`; tests use a scripted model.

## Standalone `guard()`: protect one irreversible call (one table, no framework)

`src/lite.ts` is independent of everything else in this repo. It needs `pg` and nothing more; copy
the file plus `sql/001_write_guard.sql` into any project.

```ts
import { ensureSchema, guard } from "./lite.ts";

await ensureSchema(pool);                                  // once at startup; idempotent, concurrency-safe

const { status, result } = await guard({
  pool,
  key: `refund:${orderId}:${amountCents}`,                 // the business intent, not a random id
  payload: { orderId, amountCents },                       // fingerprinted (sha256 of canonical JSON)
  fn: () => payments.refund(orderId, amountCents, { idempotencyKey: `refund:${orderId}:${amountCents}` }),
  reconcile: async () => {                                 // optional: ask the provider what happened
    const r = await payments.findRefund(orderId, amountCents);
    return r ? { found: true, result: r } : { found: false };
  },
});
// status: 'executed' (we ran it) | 'replayed' (saved result) | 'reconciled' (provider confirmed it)
```

`fn` runs at most once per key, ever. What happens to the key:

| Situation | Outcome |
| --- | --- |
| first call, `fn` succeeds | recorded `completed`; later calls return the saved result (`replayed`) |
| same key, different payload | throws `GuardError` `payload_mismatch`; `fn` not called |
| same key while another call is running | throws `in_progress` (retry shortly); the lease is `leaseMs`, default 30 s |
| `fn` throws a definite rejection (HTTP 4xx) | recorded `failed_terminal`; your original error is rethrown, replays throw `terminal_failure` |
| `fn` throws 429 or a refused connection / DNS error | nothing ran: the key is released, a retry may run |
| `fn` throws anything else (5xx, 408, 409, timeout, reset), or the process dies mid-call | parked `in_doubt`: `fn` is **not** re-run. `reconcile` runs if you gave one (found = `reconciled`), otherwise throws `in_doubt` |
| `fn` succeeded but saving the result failed | throws `not_recorded` with the result attached; the key then goes `in_doubt` |

`reconcile` returning `found: false` leaves the key in doubt: a timed-out request can still land
later, so "not found yet" is never treated as "did not happen". Override the error rules with
`classifyError`. Result values must survive JSON (a `Date` comes back as a string, on first run too).
Keep `fn` well under `leaseMs`, and pass the same key to the provider as its own idempotency key
when it supports one: that closes the last gap on the provider's side.

Operating it: `listInDoubt(pool)` returns everything that needs attention (parked calls and running
calls whose lease lapsed). After checking the provider, `resolve(pool, key, { status: "completed",
result })` records that it did happen, or `resolve(pool, key, { status: "not_executed" })` clears the
key so it can run. All time comparisons use the database clock.

## Webhook signature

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

## Background worker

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

## Refund limits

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

## Timeouts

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

## Run the service

```
copy .env.example .env      # (macOS/Linux: cp) then fill in DATABASE_URL, ANTHROPIC_API_KEY, WEBHOOK_SECRET
npm start                   # set DEMO_SEED=1 once to create a sample paid order "o1"
npm run webhook -- evt-1 o1 # signed test webhook (answers 202); run it twice to see the dedupe
```

`src/server.ts` verifies the signature (next section) before anything else, then queues the event
(see above). `src/claude.ts` implements `Model` on the Anthropic Messages API (model from
`ANTHROPIC_MODEL`). In `src/main.ts`, `send_confirmation` is a stub that only logs (no email is
sent) and `escalate_to_human` posts to `ESCALATION_WEBHOOK_URL` when set, otherwise it logs.

## Before production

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
      real Postgres version in CI, and keep app-server clocks synced (leases and timeouts use app-side timestamps).
- [ ] **Verify and pin.** Run `npm run typecheck`, pin the `@anthropic-ai/sdk` version, set `ANTHROPIC_MODEL`.
- [ ] **Hygiene.** Leave `DEMO_SEED` unset, back up the database, and treat `tool_executions.input_json`
      as sensitive (it stores tool arguments, including confirmation message text).

## Tests

```
npm install
npm test                                              # SQLite, in memory
TEST_DATABASE_URL=postgres://... npm test             # also runs real-concurrency tests
```

The standalone `guard()` tests (`test/lite.test.ts`) also run against `TEST_DATABASE_URL`; they only
create their own `write_guard_actions` table and use unique keys.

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
