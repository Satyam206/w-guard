# write-guard

A Postgres-backed idempotency guard for risky, irreversible calls such as refunds. `src/lite.ts` is
the default entry point.

**Reproduce the failure first.** A worker crashes after a payment provider processed a refund but
before it saved the result, and the job is retried. This runs it with and without the guard and
prints the counts. It needs Node 22.13+ and any scratch Postgres (no API keys, no provider account):

```
docker run -d --rm --name wg-pg -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:16   # or use your own scratch database
npm install
DATABASE_URL=postgres://postgres:pw@localhost:5432/postgres npm run crash-retry
```

Wait a few seconds after starting the container before running the last line. Windows `cmd`,
PowerShell, the three scenarios, the expected output and the limitations are in
[Reproduce the crash-and-retry failure](#reproduce-the-crash-and-retry-failure).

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

## Where things are

| Path | What it is |
| --- | --- |
| `src/lite.ts` | the standalone guard (the thing to copy into your project) |
| `sql/001_write_guard.sql` | its one table, for your migrations (or call `ensureSchema(pool)`) |
| `examples/crash-retry.ts` | `npm run crash-retry`: crash after the provider succeeded, then retry; with and without the guard |
| `examples/demo.ts` | `npm run demo`: five scenarios (double submit, concurrency, two partial refunds, timeouts) |
| `examples/reconcile-stripe.md` | copy-paste pattern for the `reconcile` lookup |
| `test/lite.test.ts` | tests for `lite.ts` (the Postgres ones need `TEST_DATABASE_URL`) |
| `docs/full-service.md` | optional reference service: webhook, worker, refund caps (does not use `lite.ts`) |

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

The failure that motivates all of this has its own reproducible demo, next.

## Reproduce the crash-and-retry failure

A worker asks a payment provider for a refund. The provider processes it. The worker crashes before
it saves the result, and the job is retried. The retry cannot tell the first call worked.
`examples/crash-retry.ts` reproduces exactly this and shows what happens with and without
`guard()`. It is a demonstration of one failure mode. It is not a certification that a system is
safe.

### Install and run

Requirements: Node 22.13 or newer, and a **scratch** Postgres database (the script only writes
`write_guard_actions` rows and deletes its own at the end, but do not point it at a database you
care about). No API keys, no network calls, no provider account.

```
git clone <this-repository-url> write-guard
cd write-guard
npm install
```

Then set `DATABASE_URL` and run it. macOS and Linux:

```
DATABASE_URL=postgres://user:pass@localhost:5432/scratch npm run crash-retry
```

Windows `cmd`:

```
set DATABASE_URL=postgres://user:pass@localhost:5432/scratch
npm run crash-retry
```

PowerShell: `$env:DATABASE_URL="postgres://user:pass@localhost:5432/scratch"; npm run crash-retry`.
The script also reads a `.env` file, so a `DATABASE_URL` in `.env` is used if the variable is not
set in your shell. No local Postgres? `docker run --rm -e POSTGRES_PASSWORD=pw -p 5432:5432
postgres:16` gives you one at `postgres://postgres:pw@localhost:5432/postgres`.

### The three scenarios

All three run the same job against a fake provider that counts how many times it really executed a
refund. The provider has no idempotency of its own, so you see what the guard does by itself.

- **A. No protection.** The job calls the provider, then crashes before saving. The retry calls the
  provider again.
- **B. `guard()`, no `reconcile`.** Same crash, injected after the provider call returns and before
  `guard()` can record the result. The retry is blocked while the dead worker's lease is live, then
  the key becomes `in_doubt` and `fn` is never run again. The outcome is unknown and waits for a
  person to check the provider.
- **C. `guard()` with `reconcile`.** Same crash. When the retry finds the key in doubt it calls your
  `reconcile` lookup, which finds the refund at the provider by approval id and settles it as
  `reconciled`. The provider is still called once.

### Measured output

This is the output of one run, against a hosted Postgres (Neon) with the real `pg` driver. The
counts are what the script measured, not estimates:

```
Worker crashes after the provider processed the refund, before saving the result. The job is retried.

                            A. No protection   B. guard(), no reconcile          C. guard() + reconcile
  Job attempts              2                  2                                 2
  External executions       2                  1                                 1
  Customer refunded twice   Yes                No                                No
  Result after the retry    saved              in_doubt (held for an operator)   reconciled

Measured in this run, against a fake provider with no idempotency of its own.
  A: the retry cannot tell the first call worked, so it refunds again.
  B: the retry is blocked. The outcome is UNKNOWN and still needs a human to check the provider.
  C: the retry is blocked, and the reconcile lookup you supply finds the refund and settles it.
The guard does not know what the provider did. It refuses to guess, and reconcile (or a person) establishes the answer.

Checks passed: A refunded twice; B and C executed once.
```

The script exits with code 1 if the counts differ from this pattern. The counts are deterministic;
column widths may differ if the labels change. If your `DATABASE_URL` has `sslmode=require`, `pg`
prints an SSL-mode warning before the table. It is unrelated to this demo; use `sslmode=verify-full`
to silence it.

### Limitations

- **The crash is simulated inside one process.** The database write that would record the result
  never completes and the call is abandoned. That leaves the same database state a killed process
  would, but it is not a real process kill.
- **The provider is fake.** Real providers differ: some accept an idempotency key, some have
  list endpoints that lag their own writes. In real use you would also send the same key to the
  provider. The demo leaves that out on purpose.
- **`guard()` does not know what the provider did.** In B it refuses to guess and the outcome is
  unresolved until someone checks. In C the answer comes from a `reconcile` lookup that you write.
  `found: false` from that lookup is never safe to treat as "did not happen".
- **It shows one failure mode.** It does not cover a wrong key (see "Keys and collisions"), two
  different approvals refunding the same order (Layer 2), or any other part of your system.
- **Timing is shortened for the demo.** The lease is 400 ms so you do not wait 30 s. Real
  deployments should keep the default and size `leaseMs` to the slowest realistic call.
- **Postgres only.** It has been run on local Postgres 16 and on Neon. Other versions and hosts are
  untested.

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

## License

MIT, see [`LICENSE`](LICENSE).
