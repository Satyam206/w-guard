import pg from "pg";
import { ensureSchema, guard, listInDoubt, resolve } from "../src/lite.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await ensureSchema(pool);

const runId = `demo-o1-${Date.now()}`;
const key = `refund:${runId}:5000`;
const payload = { orderId: runId, amountCents: 5000 };

let naiveCharges = 0;
console.log("[1/4] Naive retry on timeout");
for (let attempt = 1; attempt <= 2; attempt++) {
  naiveCharges += 1;
  console.log(`  attempt ${attempt}: provider refunded $50 (charges=${naiveCharges})`);
  await sleep(700);
}
console.log(`  -> DUPLICATE: $${naiveCharges * 50} charged\n`);

let guardedCharges = 0;
console.log("[2/4] lite.ts guard hits timeout after charge");
try {
  await guard({
    pool,
    key,
    payload,
    fn: async () => {
      guardedCharges += 1;
      console.log(`  provider refunded $50 (charges=${guardedCharges}), socket drops...`);
      await sleep(700);
      throw new Error("ETIMEDOUT");
    },
  });
} catch (err) {
  console.log(`  caught: ${(err as Error).message} -> parked in_doubt, retry blocked\n`);
}

console.log("[3/4] Inspect & resolve in_doubt");
const open = await listInDoubt(pool);
const keys = open.map((r: any) => (typeof r === "string" ? r : r.key));
console.log("  open in_doubt keys:", keys.filter((k) => k === key));
await resolve(pool, key, { status: "completed", result: { refundId: "re_demo_1" } });
console.log("  resolved as completed\n");

console.log("[4/4] Next retry replays saved result");
const replay = await guard({
  pool,
  key,
  payload,
  fn: async () => {
    guardedCharges += 1;
    return { refundId: "re_demo_new" };
  },
});
console.log(
  `  status=${replay.status} result=${JSON.stringify(replay.result)} providerCharges=${guardedCharges}`
);

await pool.end();
