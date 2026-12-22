import { readFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import pg from "pg";
import { createClaudeModel } from "./claude.ts";
import { createPgDb } from "./db-pg.ts";
import { createGuard } from "./guard.ts";
import { webhookNotifier } from "./notify.ts";
import { purgeOld } from "./retention.ts";
import { createApp } from "./server.ts";
import { makeEscalateToHuman, makeIssueRefund, makeSendConfirmation, orderEscalation } from "./tools.ts";
import { createWorker } from "./worker.ts";

const need = (key: string) => {
  const v = process.env[key];
  if (!v) throw new Error(`Missing environment variable ${key}`);
  return v;
};

const pool = new pg.Pool({ connectionString: need("DATABASE_URL") });
const db = createPgDb(pool);
await db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
await db.exec(readFileSync(new URL("./schema.pg-upgrade.sql", import.meta.url), "utf8"));
if (process.env.DEMO_SEED) {
  await db.query(
    `INSERT INTO orders (id, amount, status, version) VALUES ('o1', 5000, 'paid', 1) ON CONFLICT (id) DO NOTHING`,
  );
}

// Stand-in for a real provider: replace with your email call (and pass a `check` lookup, see README).
const sendConfirmation = makeSendConfirmation(async (orderId, message) => {
  console.log(`[send_confirmation] ${orderId}: ${message}`);
});

// Tells a human something needs attention: Slack-style webhook when configured, otherwise the log.
const notify = process.env.ESCALATION_WEBHOOK_URL
  ? webhookNotifier(process.env.ESCALATION_WEBHOOK_URL)
  : async (subject: string, reason: string) => {
      console.log(`[ESCALATE] ${subject}: ${reason}`);
    };
const escalateTool = makeEscalateToHuman(notify);

const now = () => new Date().toISOString();

// Hard refund caps (minor units). Anything over a cap is blocked and escalated to a human.
const optionalInt = (key: string) => (process.env[key] ? Number(process.env[key]) : undefined);
const maxAmount = optionalInt("REFUND_MAX_AMOUNT");
const dailyLimit = optionalInt("REFUND_DAILY_LIMIT");
if (maxAmount === undefined || dailyLimit === undefined) {
  console.warn("[warn] REFUND_MAX_AMOUNT and/or REFUND_DAILY_LIMIT not set: that refund cap is OFF");
}
const issueRefund = makeIssueRefund({ maxAmount, dailyLimit, now });

const tools = [issueRefund, sendConfirmation];
const guard = createGuard({ db, escalation: orderEscalation(escalateTool) });
const model = createClaudeModel({ tools });

// The webhook only stores the event (202). The worker runs the agent; run several instances if you like.
// WEBHOOK_SECRET_PREVIOUS is only needed while rotating: both secrets are accepted until you remove it.
const secrets = [need("WEBHOOK_SECRET"), process.env.WEBHOOK_SECRET_PREVIOUS].filter((s): s is string => !!s);
const app = createApp({ db, now, secret: secrets });
const worker = createWorker({
  deps: { db, guard, model, tools, now },
  maxAttempts: Number(process.env.MAX_ATTEMPTS ?? 5),
  onDead: ({ eventId, attempts, error }) =>
    notify(`event ${eventId}`, `gave up after ${attempts} attempts: ${error}`),
});
const polling = worker.start(Number(process.env.WORKER_POLL_MS ?? 2000));

// Settle in-doubt calls every minute. With no `check` passed to makeSendConfirmation above this only
// resolves refunds that provably never committed; give it your email provider's lookup to resolve more.
setInterval(() => {
  guard
    .reconcile(tools)
    .then((r) => {
      const settled = r.filter((x) => x.outcome === "succeeded" || x.outcome === "not_executed");
      if (settled.length) console.log("[reconcile]", settled);
    })
    .catch((err) => console.error("[reconcile] failed", err));
}, 60_000).unref();

// Daily cleanup of finished runs older than RETENTION_DAYS (default 30). Unresolved runs are kept.
const retentionMs = Number(process.env.RETENTION_DAYS ?? 30) * 86_400_000;
setInterval(() => {
  purgeOld(db, now(), retentionMs)
    .then((r) => {
      if (r.events || r.executions) console.log("[retention] purged", r);
    })
    .catch((err) => console.error("[retention] failed", err));
}, 86_400_000).unref();

const server = serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) }, (info) => {
  console.log(`write-guard listening on :${info.port}`);
});

// Finish the run in flight before exiting; anything unfinished is picked up again after its lease.
async function shutdown() {
  console.log("shutting down");
  server.close();
  await polling.stop();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
