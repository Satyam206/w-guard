import { z } from "zod";
import type { Db } from "./db.ts";
import { Reject, type WriteTool } from "./guard.ts";

// ---- get_order (read; no ledger needed) ---------------------------------

export const GetOrderIn = z.object({ order_id: z.string().min(1) }).strict();

export const OrderSchema = z.object({
  id: z.string(),
  amount: z.number().int(),
  refunded: z.number().int(), // total refunded so far, minor units
  status: z.enum(["paid", "refunded"]),
  version: z.number().int(),
});
export type Order = z.infer<typeof OrderSchema>;

export async function getOrder(db: Db, input: unknown): Promise<Order | null> {
  const { order_id } = GetOrderIn.parse(input);
  const { rows } = await db.query(
    `SELECT id, amount, refunded, status, version FROM orders WHERE id = $1`,
    [order_id],
  );
  return rows[0] ? OrderSchema.parse(rows[0]) : null;
}

// ---- issue_refund (write, atomic: refund + receipt commit together) -----

const RefundIn = z
  .object({
    order_id: z.string().min(1),
    amount: z.number().int().positive(),
    expected_version: z.number().int().nonnegative(),
  })
  .strict();
const RefundOut = z.object({
  order_id: z.string(),
  refunded: z.number().int(), // this refund
  total_refunded: z.number().int(), // all refunds on the order, including this one
  new_version: z.number().int(),
});

// Hard caps enforced in code, not by the model. A refund over a cap is blocked and escalated: a
// human reviews it and, if it is legitimate, issues it outside the agent.
export interface RefundLimits {
  maxAmount?: number; // largest single refund (minor units)
  dailyLimit?: number; // total refunded per UTC day across all orders (minor units)
  now?: () => string; // clock that picks the day; defaults to the real one
}

export function makeIssueRefund(
  limits: RefundLimits = {},
): WriteTool<z.infer<typeof RefundIn>, z.infer<typeof RefundOut>> {
  const now = limits.now ?? (() => new Date().toISOString());
  return {
    name: "issue_refund",
    description:
      "Refund part or all of an order. amount is this refund in minor units and must not exceed the order's amount minus its refunded total. Pass expected_version exactly as returned by get_order. The write is rejected if the order changed since you read it.",
    input: RefundIn,
    output: RefundOut,
    atomic: true,
    subject: (i) => i.order_id,

    // Stale-state gate: compare what the agent saw with the live record.
    async precheck(db, i) {
      const order = await getOrder(db, { order_id: i.order_id });
      if (!order) return "order_not_found";
      if (order.version !== i.expected_version) return "stale_version";
      if (order.status !== "paid") return "not_refundable";
      if (i.amount > order.amount - order.refunded) return "exceeds_refundable";
      if (limits.maxAmount !== undefined && i.amount > limits.maxAmount) return "exceeds_refund_limit";
      return null;
    },

    // Optimistic lock: the real guard against a writer sneaking in after precheck.
    async execute(db, i) {
      const r = await db.query(
        `UPDATE orders
            SET refunded = refunded + $3,
                status = CASE WHEN refunded + $3 = amount THEN 'refunded' ELSE 'paid' END,
                version = version + 1
          WHERE id = $1 AND version = $2 AND status = 'paid' AND refunded + $3 <= amount`,
        [i.order_id, i.expected_version, i.amount],
      );
      if (r.rowCount === 0) throw new Reject("stale_version");

      // Daily budget: one atomic capped UPDATE on a single row. Concurrent refunds queue on that row
      // lock and each re-checks the cap, so the total can never overshoot. A Reject here rolls back
      // the order update above, because the whole execute runs in one transaction.
      const day = now().slice(0, 10);
      await db.query(`INSERT INTO refund_budget (day, total) VALUES ($1, 0) ON CONFLICT (day) DO NOTHING`, [day]);
      const budget =
        limits.dailyLimit === undefined
          ? await db.query(`UPDATE refund_budget SET total = total + $2 WHERE day = $1`, [day, i.amount])
          : await db.query(
              `UPDATE refund_budget SET total = total + $2 WHERE day = $1 AND total + $2 <= $3`,
              [day, i.amount, limits.dailyLimit],
            );
      if (budget.rowCount === 0) throw new Reject("daily_limit_reached");

      const after = await getOrder(db, { order_id: i.order_id });
      return {
        order_id: i.order_id,
        refunded: i.amount,
        total_refunded: after?.refunded ?? i.amount,
        new_version: i.expected_version + 1,
      };
    },

    // The refund and its receipt commit together, so a stale 'started' row means the worker died
    // before committing. Only say "not executed" when the order is provably untouched.
    async reconcile(db, i) {
      const order = await getOrder(db, { order_id: i.order_id });
      if (order && order.status === "paid" && order.version === i.expected_version) {
        return { outcome: "not_executed" };
      }
      return { outcome: "unknown" };
    },
  };
}

// No caps: used by tests and anywhere you deliberately want none. The service builds its own with limits.
export const issueRefund = makeIssueRefund();

// ---- send_confirmation (write, external side effect, needs a refund first) ---

const ConfirmIn = z
  .object({ order_id: z.string().min(1), message: z.string().min(1).max(1000) })
  .strict();
const ConfirmOut = z.object({ order_id: z.string(), sent: z.literal(true) });

// `check` asks your email provider whether this message was really sent:
// true = it was, false = it provably was not, undefined = cannot tell.
export function makeSendConfirmation(
  send: (orderId: string, message: string, signal?: AbortSignal) => Promise<void>,
  check?: (orderId: string, message: string) => Promise<boolean | undefined>,
): WriteTool<z.infer<typeof ConfirmIn>, z.infer<typeof ConfirmOut>> {
  return {
    reconcile: check
      ? async (_db, i) => {
          const sent = await check(i.order_id, i.message);
          if (sent === true) return { outcome: "succeeded", output: { order_id: i.order_id, sent: true } };
          return sent === false ? { outcome: "not_executed" } : { outcome: "unknown" };
        }
      : undefined,
    name: "send_confirmation",
    description:
      "Send the customer a short confirmation message for an order. Only allowed after issue_refund succeeded for that order.",
    input: ConfirmIn,
    output: ConfirmOut,
    requires: ["issue_refund"],
    subject: (i) => i.order_id,
    async execute(_db, i, opts) {
      await send(i.order_id, i.message, opts?.signal);
      return { order_id: i.order_id, sent: true };
    },
  };
}

// ---- escalate_to_human (fallback; fired by the guard, never by the LLM) --

const EscalateIn = z
  .object({ order_id: z.string().min(1), reason: z.string().min(1) })
  .strict();
const EscalateOut = z.object({ order_id: z.string(), escalated: z.literal(true) });

export function makeEscalateToHuman(
  notify: (orderId: string, reason: string, signal?: AbortSignal) => Promise<void>,
): WriteTool<z.infer<typeof EscalateIn>, z.infer<typeof EscalateOut>> {
  return {
    name: "escalate_to_human",
    description: "Hand the order to a human operator. Triggered by the guard, not exposed to the model.",
    input: EscalateIn,
    output: EscalateOut,
    subject: (i) => i.order_id,
    async execute(_db, i, opts) {
      await notify(i.order_id, i.reason, opts?.signal);
      return { order_id: i.order_id, escalated: true };
    },
  };
}

// Wiring for createGuard({ escalation }).
export const orderEscalation = (tool: ReturnType<typeof makeEscalateToHuman>) => ({
  tool,
  toInput: ({ subject, reason }: { subject: string | null; reason: string }) => ({
    order_id: subject ?? "unknown",
    reason,
  }),
});
