# write-guard

**Make external actions retry-safe without rebuilding execution and recovery infrastructure for
every workflow.**

write-guard is a Postgres-backed guard you wrap around a call that must not silently run twice or
be lost: a refund, an email, an invoice operation, a webhook, an external API call. It packages the
bookkeeping that is otherwise rebuilt for each integration:

- **Duplicate execution prevention.** Repeated calls with the same key and payload reuse the
  recorded result rather than independently executing the action again.
- **Execution tracking.** A row per action with its status, a fingerprint of the payload, and the
  saved result.
- **Concurrency handling.** Simultaneous callers of one key are sorted out in the database: one runs
  it, the others get `in_progress` or the saved result.
- **Uncertain-outcome management.** A timeout, 5xx or crash is recorded as `in_doubt` and is never
  blindly re-run.
- **Recovery and reconciliation.** A `reconcile` hook you supply, plus `listInDoubt` and `resolve`
  for operators.

What it saves is engineering and maintenance effort: the lease, crash and retry edge cases. The
execution logic lives in one reusable file (`src/lite.ts`) and one Postgres table. The repository
also includes tests for concurrency, crashes and retry behaviour. What it does not do: guarantee
exactly-once execution, or make an integration safe by itself. You still choose the key, and for an
unknown outcome you supply the lookup or a person checks. See [Limitations](#limitations) and [the guarantee](#what-the-guarantee-is-and-is-not).

New here? Go to [Start here](#start-here-pick-your-path).

**Reproduce the failure first.** A worker crashes after a payment provider processed a refund but
before it saved the result, and the job is retried. This runs it with and without the guard and
prints the counts. It needs Node 22.13+ and any scratch Postgres (no API keys, no provider account):

```
docker run -d --rm --name wg-pg -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:16   # or use your own scratch database
npm install
DATABASE_URL=postgres://postgres:pw@localhost:5432/postgres npm run crash-retry
```

Wait a few seconds after starting the container before running the last line. Windows `cmd`,
PowerShell, the scenarios, the expected output and the limitations are in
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
| 429, connection refused, DNS failure | know that nothing ran, then release the claim | by default (`classifyError`), these are treated as "did not run": key released, a retry may run. This is a heuristic about the error, not something the library can confirm; override `classifyError` if your provider behaves differently |
| Finding out what happened | ad hoc scripts | a `reconcile` hook (you write the lookup), `reconcileCooldownMs`, `listInDoubt`, `resolve` |

What it does not do: choose a correct key for you (see "Keys and collisions"), write the provider
lookup for `reconcile`, alert anyone about in-doubt keys, or stop two different approvals from
refunding the same order (Layer 2, below).

## Where it applies

The example throughout this README is a refund, because it is the clearest case of an action that
hurts if it runs twice or is lost. The same pattern (wrap the call, key it by the business action,
settle unknown outcomes) applies to other external actions:

| Action | Key it by | Worth knowing |
| --- | --- | --- |
| Refunds, payouts | the approval id | the worked example here; `reconcile` looks the refund up at the provider |
| Sending an email or notification | your message or notification id | an unknown outcome can only be settled automatically if your email provider lets you look up a send by your id; otherwise a person decides |
| Invoice operations (create, send, void) | the business document id | check whether the invoicing API already offers its own idempotency key and use it too |
| CRM updates | record id plus the change id | setting a field to a fixed value is often safe to repeat already; the guard matters most for creates, increments and anything that notifies someone |
| Shopify or other e-commerce platform actions | the order or fulfilment id | verify in the platform's API what it lets you look up before relying on `reconcile` |
| Sending webhooks | the event id | pass the same id to the receiver so it can deduplicate too |
| Other external API operations | a stable identifier that uniquely identifies one intended action | see "Keys and collisions" |
| Mutations of your own database | not the best fit | `lite.ts` records the result in a separate write after your call. For your own Postgres, do the change and its record in one transaction; `src/guard.ts` does that for tools marked `atomic` |

This list is a set of applications of the same pattern, not a list of tested integrations. The repo
ships only the refund example, run against a fake provider. An action is not automatically safe
because it appears here. It depends on a key that identifies the action, on a lookup or a person for
unknown outcomes, and on the provider's own idempotency where it has one, which can work better than
this guard (see [When write-guard helps, and when it does not](#when-write-guard-helps-and-when-it-does-not)).

## Start here: pick your path

**Start with `src/lite.ts`.** It is the recommended starting point: one Postgres table
(`write_guard_actions`), `pg` and `node:crypto` only, wrapped around any async function in your own
code. `src/guard.ts` is the fuller reference implementation used by the refund-agent service in this
repo. Use it as something to study or adapt, not as the default.

| | `src/lite.ts` (recommended) | `src/guard.ts` (reference implementation) |
| --- | --- | --- |
| What you wrap | any async function: `guard({ pool, key, payload, fn })` | a typed write tool: `createGuard({ db }).write({ eventId }, tool, input)` |
| Dependencies | `pg`, `node:crypto` | `zod` and the repo's `Db` adapter (Postgres or SQLite) |
| Storage | one table, `write_guard_actions` | `tool_executions` and the other tables in `src/schema.sql` |
| Key | you choose it (`refund:${approvalId}`) | derived from the event id, tool and canonical input, unless you pass `idempotencyKey` |
| Tool definition | none | a `WriteTool`: zod input and output schemas, `subject`, and optional `requires`, `precheck`, `atomic`, `reconcile`, `timeoutMs` |
| Uncertain outcomes | `in_doubt`, `reconcile`, `reconcileCooldownMs`, `listInDoubt`, `resolve` | receipts go `in_doubt`; per-tool `reconcile`; `guard.reconcile()` and `guard.inDoubt()` |
| Beyond that | payload fingerprint check, error classification (`classifyError`) | a `precheck` hook (the refund tool uses it for a stale-state check), prerequisite ordering between tools, atomic local-DB writes, escalation, a per-event journal |
| Tests | `test/lite.test.ts`, `test/crash.kill.test.ts` | `test/guard.test.ts` and the other service tests |

The two do not share code: `lite.ts` does not import `guard.ts`, and the service does not use
`lite.ts`. The full service is described in [`docs/full-service.md`](docs/full-service.md).

### First integration, step by step

1. **Copy two files** into your project: `src/lite.ts` and `sql/001_write_guard.sql`. Make sure
   `pg` is installed (`npm install pg`).
2. **Create the table.** Call `ensureSchema(pool)` once at startup, or run the SQL file in your own
   migrations ([Quick start](#quick-start-path-a)).
3. **Wrap one call and choose its key.** Use one key per approved action, never `orderId + amount`
   ([Keys and collisions](#keys-and-collisions)).
4. **Handle every outcome.** Some are returned and some are thrown; copy the handler in
   [Handling every outcome](#handling-every-outcome).
5. **Decide who settles `in_doubt` keys,** with a `reconcile` lookup or an operator using
   `listInDoubt` and `resolve` ([In doubt](#in-doubt-reconcile-cooldown-and-resolve)).
6. **See the behavior first, if you like:** `npm run crash-retry` and `npm run demo` need only a
   scratch Postgres.

## Where things are

| Path | What it is |
| --- | --- |
| `src/lite.ts` | the standalone guard (the thing to copy into your project) |
| `src/guard.ts` | the fuller reference implementation used by the refund-agent service (does not share code with `lite.ts`) |
| `sql/001_write_guard.sql` | its one table, for your migrations (or call `ensureSchema(pool)`) |
| `examples/crash-retry.ts` | `npm run crash-retry`: crash after the provider succeeded, then retry; with and without the guard |
| `examples/demo.ts` | `npm run demo`: five scenarios (double submit, concurrency, two partial refunds, timeouts) |
| `examples/reconcile-stripe.md` | copy-paste pattern for the `reconcile` lookup |
| `test/lite.test.ts` | tests for `lite.ts` (the Postgres ones need `TEST_DATABASE_URL`) |
| `test/crash.kill.test.ts` | kills a real child process mid-`guard()` and retries (needs `TEST_DATABASE_URL`) |
| `.github/workflows/ci.yml` | CI: typecheck, tests and both demos against Postgres 16 |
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

### The scenarios

The script runs the same retry two times, with a different crash point each time, against a fake
provider that counts how many times it really processed a refund. Each row is an approach a
developer might actually choose:

- **No protection.** Call the provider, retry the job if it crashes.
- **Provider idempotency key.** Send the same key on every attempt; the fake provider returns the
  original refund when it sees a repeated key.
- **Custom DB: record after success.** Skip if a "done" row exists; call the provider; insert the row.
- **Custom DB: claim first.** Insert a "started" row; skip if one exists; call the provider.
- **`guard()`, no `reconcile`.** The crash is injected where it hurts. After the provider: the query
  that records the result never completes. Before the provider: `fn` never returns. The retry is
  blocked while the dead worker's lease is live, then the key becomes `in_doubt` and `fn` is not
  run again. The outcome waits for a person to check the provider.
- **`guard()` with `reconcile`.** Same, but the retry calls your lookup, which finds the refund at
  the provider by approval id and settles it as `reconciled`.

The custom-database rows use an in-memory map as a stand-in for a dedupe table. A real table
survives a crash just as the map does here, because only the worker "dies".

### Measured output

Output of one run against a hosted PostgreSQL (Neon) using the real `pg` driver. The same counts
were produced on a local PostgreSQL 16. The counts are measured by the script and are
deterministic. If your run differs, that is a bug worth reporting.

```
1. Crash AFTER the provider processed the refund, before the result was saved. The job is retried.

  Approach                          Attempts   Executions   Refunded twice   Result after the retry
  No protection                     2          2            Yes              saved
  Provider idempotency key          2          1            No               saved
  Custom DB: record after success   2          2            Yes              saved
  Custom DB: claim first            2          1            No               skipped; nobody knows if it was refunded
  guard(), no reconcile             2          1            No               in_doubt (held for an operator)
  guard() + reconcile               2          1            No               reconciled

2. Crash BEFORE the provider was called. The job is retried.

  Approach                          Attempts   Executions   Refunded twice   Result after the retry
  No protection                     2          1            No               saved
  Provider idempotency key          2          1            No               saved
  Custom DB: record after success   2          1            No               saved
  Custom DB: claim first            2          0            No               skipped; nobody knows if it was refunded
  guard(), no reconcile             2          0            No               in_doubt (held for an operator)
  guard() + reconcile               2          0            No               in_doubt (held for an operator)

Measured in this run, against a fake provider. Executions = times the provider really processed a refund.
  1. Without protection, or with "record after success", the retry cannot tell the first call worked and
     refunds again. "Claim first" avoids the duplicate, but only by skipping: it cannot say whether the
     refund happened. A provider idempotency key avoids it (while the provider still honors the key). guard() avoids it and keeps the
     unknown outcome visible: in_doubt until an operator or your reconcile lookup settles it.
  2. The provider's key and plain retries deliver the refund. "Claim first" silently loses it.
     guard() also does not refund here: it cannot tell a crash before the call from one after it, so it
     holds the key in doubt (reconcile finds nothing, and "not found" is not proof it never ran).
     That is the price of never re-running an unknown outcome automatically.
  Takeaways: if your provider supports idempotency keys, use them; they won here. guard() is for when it
  does not, when the key window may have expired, for side effects that are not payments, and when you
  want a local record plus a way to settle unknown outcomes. It does not know what the provider did,
  and it is not exactly-once. Using both (guard + the provider's key) is the strongest setup.

Checks passed (12): results match the expected pattern.
```

The script exits with code 1 if any of its 12 checks fails. If your `DATABASE_URL` has
`sslmode=require`, `pg` prints an SSL-mode warning before the output; it is unrelated to this demo.

### How to read it

- **Crash after the provider:** no protection and "record after success" refund twice. "Claim
  first" avoids the duplicate only by skipping, so it cannot tell you whether the refund happened.
  A provider idempotency key avoids the duplicate while the provider still honors the key.
  `guard()` avoids it and keeps the unknown outcome visible until someone or your `reconcile`
  lookup settles it.
- **Crash before the provider:** the provider's key and a plain retry deliver the refund. "Claim
  first" silently loses it. `guard()` does not deliver it either: it cannot tell this crash from the
  one above, so it holds the key in doubt, and a `reconcile` lookup finding nothing is not proof the
  call never ran. `resolve(..., { status: "not_executed" })` after checking the provider clears it
  for a retry. This is the price of never re-running an unknown outcome automatically.

### When write-guard helps, and when it does not

- **If your provider supports idempotency keys, use them.** They won both scenarios here. Send the
  same key on every attempt, and keep it in your own records.
- **`guard()` helps when** the provider has no idempotency key or its key window may have expired
  (Stripe's, for example, is time-limited; check your provider), when the side effect is not a
  payment (an email, a webhook, a ledger entry), or when you want a local record and a defined way to
  settle unknown outcomes instead of writing that bookkeeping for each integration.
- **Using both is strongest:** `guard()` keeps duplicates from being sent and gives you a record; the
  provider's key lets a later retry of an unknown outcome be safe.
- **It is not exactly-once.** See "What the guarantee is, and is not".

### Limitations

- **The crash is simulated inside one process.** For `guard()`, the write that would record the
  result never completes, or `fn` never returns, and the call is abandoned. That leaves the database
  state a killed process would. `test/crash.kill.test.ts` kills a real child process.
- **The provider is fake.** Real providers differ in how they treat idempotency keys, what they
  return on a repeat, and how quickly their list endpoints show a new refund.
- **`guard()` does not know what the provider did.** It refuses to guess. `found: false` from a
  lookup is never safe to treat as "did not happen".
- **It shows one failure mode, at two crash points.** It does not cover a wrongly built key (see
  "Keys and collisions"), two different approvals refunding the same order (Layer 2), or any other
  part of your system.
- **Timing is shortened for the demo.** The lease is 400 ms so you do not wait 30 s. Real
  deployments should keep the default and size `leaseMs` to the slowest realistic call.
- **Postgres only.** It has been run on local PostgreSQL 16 and on a hosted PostgreSQL (Neon). Other
  versions and hosts are untested by the script itself.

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

`payments` stands for your own provider client. After an unknown outcome `fn` is not re-run for the
same key (see "What the guarantee is, and is not"). The import path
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

| Outcome | When | `fn` ran? | Your code should |
| --- | --- | --- | --- |
| `executed` | first call, `fn` succeeded and the result was recorded | yes, now | use `result` and continue |
| `replayed` | key already completed; the saved result is returned | no | use `result` and continue (it is the same effect, not a new one) |
| `reconciled` | key was in doubt and `reconcile` found the effect at the provider | no | use `result` and continue |
| `in_doubt` (thrown) | outcome unknown: 5xx, 408, 409, timeout, reset, crash, or `reconcile` found nothing or failed | not re-run automatically | do **not** retry with a new key. Report "pending", alert someone, and settle it with `reconcile` or `resolve` |
| `in_progress` (thrown) | another call holds a live lease (`leaseMs`, default 30 s) | not by this call | retry the same call shortly (job backoff, or a 503 with `Retry-After`) |
| `payload_mismatch` (thrown) | same key, different payload | no | treat as a bug: the key is built wrong, or the approval changed. Do not retry; log it |
| `terminal_failure` (thrown) | `fn` was definitively rejected before (HTTP 4xx other than 408, 409, 429). The first caller gets the original error; later calls get this | no | show the failure. Retrying the same key will not help. Fixed input needs a new approval and key. If the cause was outside the request (an expired API key, a missing permission), fix it, confirm the call never took effect, and clear the key with `resolve(..., { status: "not_executed" })` |
| `not_recorded` (thrown) | `fn` succeeded but saving the result failed; the error carries `result` | yes, once | use `error.result` (the effect happened) and record it yourself. The key settles through `reconcile` or `resolve` |

Two failures are not recorded as outcomes at all: a 429 or a refused connection / DNS error means
nothing ran, so the key is released and the original error is rethrown, and a retry may run `fn`.
Override the classification with `classifyError`. Results must survive JSON: a `Date` comes back as a
string, on the first run too. Keep `fn` well under `leaseMs`.

### How errors from `fn` are classified, and overriding it

The default is conservative: it says "did not run" only when that is certain.

| `fn` throws | Classified as | Effect |
| --- | --- | --- |
| HTTP 429, `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN` | `not_executed` | key released; the original error is rethrown; a retry may run `fn` |
| HTTP 408, 409, 5xx, timeouts, resets, anything unrecognised | `in_doubt` | parked; `fn` is not re-run |
| other HTTP 4xx, including 401 and 403 | `terminal` | recorded as final; the original error is rethrown, later calls get `terminal_failure` |

**401 and 403 are terminal by default, and that is deliberate.** Providers document them as
authentication and permission errors, but that is not the same as a guarantee that nothing ran.
Stripe says [errors that occur before execution begins, such as an invalid API key, are not cached
and can be retried](https://docs.stripe.com/error-low-level) once fixed. PayPal and Adyen describe
401/403 as credential or permission problems, and PayPal's 401 can also be a risk decline (see the
[PayPal responses](https://developer.paypal.com/api/rest/responses/) and [Adyen
errors](https://docs.adyen.com/errors/unauthorized) pages). A proxy or gateway in front of an API
can also return its own 401/403. The cost of guessing wrong is asymmetric: a terminal key that should
have been retried can be cleared by an operator, while a `not_executed` that should have been
`in_doubt` can send a duplicate refund.

Two ways to deal with a 401/403 caused by a fixable configuration problem:

- **After the fact:** fix the credentials, confirm the rejected call never took effect, then clear
  the key with `resolve(pool, key, { status: "not_executed" })`. It clears terminal keys as well as
  in-doubt ones, and never a completed one.
- **Up front, for a provider you have verified:** pass your own classifier.

```ts
import { defaultClassifyError } from "./lite.ts";

const classifyError = (e: unknown) => {
  const status = (e as { status?: number }).status;
  return status === 401 || status === 403 ? "not_executed" : defaultClassifyError(e);
};

await guard({ /* pool, key, payload, fn */ classifyError });
```

Only do this for a provider whose documentation says these statuses are returned before the
operation runs, and check whether anything between you and it (a gateway, a proxy) can produce the
same statuses after the fact. Use the same classifier in your own error handling (see
"Handling every outcome").

### Handling every outcome

```ts
import { defaultClassifyError, guard, GuardError } from "./lite.ts";

async function refundOnce(approval: { id: string; orderId: string; amountCents: number }) {
  try {
    const { result } = await guard({ /* pool, key, payload, fn, reconcile */ });
    return { ok: true as const, refund: result };         // executed, replayed or reconciled
  } catch (e) {
    if (e instanceof GuardError) {
      switch (e.code) {
        case "in_progress":      return { ok: false as const, retryLater: true };          // same call, shortly
        case "in_doubt":         return { ok: false as const, pending: true };             // never a new key; alert
        case "not_recorded":     return { ok: true as const, refund: e.result };           // it happened
        case "terminal_failure": // rejected earlier; same key will not work
        case "payload_mismatch": // a bug in how the key or payload is built
          throw e;
      }
    }
    // Not a GuardError: the error from `fn` itself, or a database/input error.
    // The same classifier that guard() used says whether fn is known not to have run:
    if (defaultClassifyError(e) === "not_executed") return { ok: false as const, retryLater: true }; // 429, refused: key released
    throw e;                                                                                    // e.g. the first 402 decline, or a TypeError
  }
}
```

If you pass your own `classifyError`, use the same function in the last check.

### What the guarantee is, and is not

`guard()` is not exactly-once delivery. What it does: after an ambiguous outcome (timeout, 5xx,
crash), `fn` is **never re-run automatically** for that key. `fn` can run again for the same key in
two cases only: the provider rejected the call before processing it (429, connection refused, DNS
failure: the key is released), or an operator clears the key with
`resolve(..., { status: "not_executed" })`.

The protection depends on things outside the library: the key must identify the action (see "Keys
and collisions"), the row must still exist (deleting or purging `write_guard_actions` reopens the
window), and every caller must use the same database. Anything that calls the provider without going
through `guard()` is not covered, and the provider itself may still execute a request more than once
if you bypass its own protections.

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
  confirmation. It works on in-doubt keys and on terminally failed ones (for example after an
  expired API key is replaced), and never on a completed key.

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
await resolve(pool, key, { status: "not_executed" });        // escape hatch above (in-doubt or terminal keys); false if not open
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

`test/crash.kill.test.ts` (also Postgres-only) spawns a child process that runs `guard()`, SIGKILLs it
at two points (after the fake provider acted, and before), and retries the same key from the
parent. It creates one extra table, `write_guard_test_provider`, and drops it at the end.

CI (`.github/workflows/ci.yml`) runs the typecheck, the whole test suite against a Postgres 16
service container, and both demo scripts on every push and pull request.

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
