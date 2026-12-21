# write-guard

Deterministic write-guard for single-agent tool calls. Plain code in front of
the tools: no LLM supervisor, no orchestration framework.

1. **Door dedupe** (`events.ts`): atomic `INSERT ... ON CONFLICT DO NOTHING` before the LLM runs.
2. **Idempotency gate** (`guard.ts`): key = run + tool + canonical args; retries return the saved receipt.
3. **Stale-state check**: tool `precheck` plus an optimistic `UPDATE ... WHERE version = $n`.
4. **Receipts**: every guarded write attempt is a row in `tool_executions`.

## Usage

```ts
const guard = createGuard({ db, escalation: orderEscalation(escalateTool) });

await runOnce(db, { eventId, source: "webhook" }, now, async () => {
  const order = await getOrder(db, { order_id });               // read
  const r = await guard.write({ eventId }, issueRefund,          // guarded write
    { order_id, amount: order.amount, expected_version: order.version });
  // r.status: succeeded | blocked | in_doubt | in_progress
});
```

`in_progress` means another call with the same key is still running: back off
and retry. `blocked` and `in_doubt` are escalated automatically.

## Tests

```
npm install
npm test                                              # SQLite, in memory
TEST_DATABASE_URL=postgres://... npm test             # also runs real-concurrency tests
```

Use a disposable database for `TEST_DATABASE_URL`: the tests delete all rows
from `events`, `orders` and `tool_executions`. Test files run one at a time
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
