# Examples

Both scripts need Node 22.13+ and `DATABASE_URL` pointing at a **scratch** Postgres database. They
need no API keys and make no network calls. Each only writes `write_guard_actions` rows and
deletes its own at the end. Run them from the repository root after `npm install`.

| Run | File | What it shows |
| --- | --- | --- |
| `npm run crash-retry` | [`crash-retry.ts`](crash-retry.ts) | A worker crashes after the provider processed a refund, before saving. The job is retried. Three runs: no protection, `guard()` without `reconcile`, `guard()` with `reconcile`. Start here. |
| `npm run demo` | [`demo.ts`](demo.ts) | Five scenarios: a double submit, ten simultaneous callers, two separate $20 refunds on one order, a timeout where the refund went through, a timeout where the provider's lookup lags. |
| (read it) | [`reconcile-stripe.md`](reconcile-stripe.md) | A copy-paste pattern for the `reconcile` lookup, and why `found: false` is not safe to retry. |

Expected output, the scenarios and the limitations of `crash-retry` are in the
[main README](../README.md#reproduce-the-crash-and-retry-failure). Set the variable like this:

- macOS / Linux: `DATABASE_URL=postgres://user:pass@localhost:5432/scratch npm run crash-retry`
- Windows `cmd`: `set DATABASE_URL=postgres://user:pass@localhost:5432/scratch` then `npm run crash-retry`
- PowerShell: `$env:DATABASE_URL="postgres://user:pass@localhost:5432/scratch"; npm run crash-retry`
