# write-guard

Deterministic write-guard for AI agent tool calls. Plain code and Postgres in front of irreversible side effects (refunds, emails, payouts) - no LLM supervisor, no orchestration framework, no extra service.

Requires Node 22.13+ (for the SQLite test adapter) and PostgreSQL for production.

## Quick start: guard one irreversible call (`lite.ts`)

If you just want to stop a single payment, refund, or email from firing twice on a timeout or retry, copy `src/lite.ts` and `sql/001_write_guard.sql` into your project. Only dependency is c`pg`.

```ts
import { ensureSchema, guard } from "./lite.ts";

await ensureSchema(pool); // once at startup; idempotent, concurrency-safe

const { status, result } = await guard({
  pool,
  key: `refund:${orderId}:${amountCents}`, // business intent, not a random id
  payload: { orderId, amountCents },       // fingerprinted (sha256 of canonical JSON)
  fn: () =>
    payments.refund(orderId, amountCents, {
      idempotencyKey: `refund:${orderId}:${amountCents}`,
    }),
  reconcile: async () => { // optional: ask the provider what happened
    const r = await payments.findRefund(orderId, amountCents);
    return r ? { found: true, result: r } : { found: false };
  },
});
// status: 'executed' | 'replayed' | 'reconciled'
```

> **Key rule:** `reconcile` returning `found: false` leaves the key `in_doubt`. A timed-out request can still land later, so "not found yet" is never treated as "did not happen."

### How `guard()` handles every failure mode

| Situation | Outcome |
| --- | --- |
| First call, `fn` succeeds | Recorded `completed`; later calls return the saved result (`replayed`). |
| Same key, different payload | Throws `GuardError` (`payload_mismatch`); `fn` is not called. |
| Same key while another call is running | Throws `in_progress` (retry shortly). Default lease is `leaseMs` (30 s). |
| `fn` throws a definite rejection (HTTP 4xx) | Recorded `failed_terminal`; original error rethrown. Replays throw `terminal_failure`. |
| `fn` throws 429 or refused connection / DNS error | Nothing ran: key is released, retry may run. |
| `fn` throws anything else (5xx, 408, 409, timeout, reset) or process dies mid-call | Parked `in_doubt`: `fn` is **not** re-run. Runs `reconcile` if provided (`found: true` = `reconciled`), otherwise throws `in_doubt`. |
| `fn` succeeded, saving result failed | Throws `not_recorded` with the result attached; key moves to `in_doubt`. |

Operating `lite.ts`:
* `listInDoubt(pool)` returns parked calls and running calls whose lease lapsed.
* After checking the provider, call `resolve(pool, key, { status: "completed", result })` or `resolve(pool, key, { status: "not_executed" })`.
* All time comparisons use the database clock. Override default error rules with `classifyError`.
* Result values must survive JSON (`Date` comes back as a string). Keep `fn` well under `leaseMs`, and pass the same `key` to the provider as its idempotency key when supported.

---

## What this is NOT

* **Not a Temporal replacement:** It doesn't orchestrate multi-day workflows. It protects irreversible writes from double-firing or deadlocking on timeouts.
* **Not an LLM governance / policy control plane:** It won't decide *who* can ask for a refund (Layer 2). It makes sure an approved write executes at most once (Layer 1).
* **Not a hosted service:** Copy the files or run the service against your own Postgres database.

---

## Full reference service (webhook -> worker -> agent loop)

Alongside `lite.ts`, this repo includes a complete reference implementation for a single-agent support/refund service:

1. **Door dedupe** (`events.ts`): atomic `INSERT ... ON CONFLICT DO NOTHING` before the LLM runs.
2. **Idempotency gate** (`guard.ts`): key = run + tool + canonical args; retries return the saved receipt.
3. **Stale-state check**: tool `precheck` plus optimistic `UPDATE ... WHERE version = $n`.
4. **Receipts**: every guarded write attempt is recorded in `tool_executions`.

```ts
const guard = createGuard({ db, escalation: orderEscalation(escalateTool) });

await runOnce(db, { eventId, source: "webhook" }, now, async () => {
  const order = await getOrder(db, { order_id }); // read (null if unknown)
  if (!order) return;

  const r = await guard.write(
    { eventId },
    issueRefund,
    { order_id, amount: order.amount - order.refunded, expected_version: order.version }
  );
  // r.status: succeeded | blocked | in_doubt | in_progress
});
```

`in_progress` means another call with the same key is still running (back off and retry). `blocked` and `in_doubt` are escalated automatically.

### Resolving `in_doubt` in the service

A write that may or may not have happened is never retried. Tools can implement `reconcile(db, input)` returning `succeeded` (with output), `not_executed`, or `unknown`. `guard.reconcile(tools)` settles receipts from those answers (`main.ts` runs it every minute). `makeSendConfirmation(send, check)` takes your provider lookup as `check`. `issue_refund` only returns `not_executed` when the order is provably untouched.

```bash
npm run journal -- evt-1        # evidence trail for one run
npm run journal -- --in-doubt   # everything still unresolved
npm run journal -- --dead       # dead-lettered events
```

### Hard refund limits (code-enforced)

Two caps enforced in SQL/code so a confused or prompt-injected model cannot bypass them (`makeIssueRefund({ maxAmount, dailyLimit })`, env vars `REFUND_MAX_AMOUNT` and `REFUND_DAILY_LIMIT` in minor units):

* **Per refund:** Amounts above `maxAmount` are blocked with `exceeds_refund_limit`.
* **Per UTC day:** Daily total lives in `refund_budget`, updated by one atomic capped `UPDATE` inside the refund's transaction. Concurrent refunds cannot overshoot.

Blocked refunds are escalated to a human and are sticky per event.

### Partial refunds

`issue_refund` refunds `amount` (minor units) up to `amount - refunded`. Orders keep a running `refunded` total; status flips to `refunded` only when it reaches the full order amount. Existing Postgres DBs get the column via `src/schema.pg-upgrade.sql` (run automatically by `main.ts` and tests).

### Escalation and retention

Set `ESCALATION_WEBHOOK_URL` (Slack incoming webhook or any endpoint accepting `{"text": ...}`). A non-2xx response is recorded as `in_doubt`, not delivered.

`purgeOld` (run daily by `main.ts`, `RETENTION_DAYS`, default 30) deletes finished runs, receipts, inbox row, and event together while always keeping anything unresolved. Keep `RETENTION_DAYS` longer than your webhook provider's retry window.

### Agent loop & background worker

* **Webhook receiver (`src/server.ts`):** Verifies Stripe-style `x-signature` (`t=<unix seconds>,v1=<hex HMAC-SHA256>`, 5-minute timestamp window, supports zero-downtime rotation via `WEBHOOK_SECRET_PREVIOUS`), stores the event in `inbox`, and responds `202` (`200 duplicate` on redelivery).
* **Worker (`src/worker.ts`):** Multiple workers are safe via atomic claim/reclaim. Failed events retry after `backoffMs` (30 s) up to `MAX_ATTEMPTS` (5). Dead letters notify `ESCALATION_WEBHOOK_URL` once. Graceful shutdown on `SIGTERM`/`SIGINT`.
* **Agent loop (`src/agent.ts`):** Provider-neutral loop (`Model.next(messages)`). Reads run directly; writes go through `guard.write`. Malformed tool arguments go back to the model without paging a human.

### Timeouts

Every call that can hang has an `AbortSignal` deadline:

| What | Default | Config | On expiry |
| --- | --- | --- | --- |
| Model call | 60 s | `modelTimeoutMs` | Attempt fails; worker retries after backoff. |
| Whole run | 120 s | `maxRunMs` | Fails with `run_timeout`; completed writes replay safely. |
| External write | 15 s | `toolTimeoutMs` / `tool.timeoutMs` | Receipt becomes `in_doubt`, escalated, settled by `reconcile`. |
| Escalation webhook | 10 s | `webhookNotifier(url, fetch, ms)` | Throws; escalation recorded as `in_doubt`. |

Keep `toolTimeoutMs` below the 60 s in-progress window, and keep worst-case run time well below the 5-minute event lease.

---

## Run locally

```bash
cp .env.example .env          # fill in DATABASE_URL, ANTHROPIC_API_KEY, WEBHOOK_SECRET
npm start                     # set DEMO_SEED=1 once to create sample paid order "o1"
npm run webhook -- evt-1 o1   # signed test webhook (202); run twice to see dedupe
```

`src/claude.ts` implements `Model` using the Anthropic Messages API (`ANTHROPIC_MODEL`). In `src/main.ts`, `send_confirmation` is a logging stub and `escalate_to_human` posts to `ESCALATION_WEBHOOK_URL` when set.

## Tests

```bash
npm install
npm test                                    # SQLite in-memory
TEST_DATABASE_URL=postgres://... npm test   # includes Postgres concurrency tests
```

Use a disposable database for `TEST_DATABASE_URL` (the service tests clear `events`, `inbox`, `orders`, `refund_budget`, and `tool_executions`; `test/lite.test.ts` only creates `write_guard_actions`).

```bash
docker run --rm -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:16
TEST_DATABASE_URL=postgres://postgres:pw@localhost:5432/postgres npm test
```

## Before production checklist

- [ ] **Real confirmation provider:** Replace the `send_confirmation` stub and pass a `check` lookup to `makeSendConfirmation`.
- [ ] **Signing scheme:** Adapt `src/signature.ts` if your sender differs from Stripe-style HMAC + timestamp window.
- [ ] **Refund caps:** Set `REFUND_MAX_AMOUNT` and `REFUND_DAILY_LIMIT`; unset disables the cap. Keep `WEBHOOK_SECRET` tight.
- [ ] **Timeouts:** Tune defaults to your providers while keeping lease invariants.
- [ ] **Alerting:** Set `ESCALATION_WEBHOOK_URL` and monitor `npm run journal -- --in-doubt` and `-- --dead`.
- [ ] **Postgres & clocks:** Keep `READ COMMITTED` isolation, run concurrency tests against your prod Postgres version, and sync server clocks.
- [ ] **Hygiene:** Leave `DEMO_SEED` unset, pin `@anthropic-ai/sdk`, run `npm run typecheck`, back up Postgres, and treat `tool_executions.input_json` as sensitive.
