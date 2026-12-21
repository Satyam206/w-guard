import { z } from "zod";
import type { Db } from "./db.ts";
import { Reject, type WriteTool } from "./guard.ts";

// ---- get_order (read; no ledger needed) ---------------------------------

export const OrderSchema = z.object({
  id: z.string(),
  amount: z.number().int(),
  status: z.enum(["paid", "refunded"]),
  version: z.number().int(),
});
export type Order = z.infer<typeof OrderSchema>;

export async function getOrder(db: Db, input: unknown): Promise<Order | null> {
  const { order_id } = z.object({ order_id: z.string().min(1) }).strict().parse(input);
  const { rows } = await db.query(
    `SELECT id, amount, status, version FROM orders WHERE id = $1`,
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
  refunded: z.number().int(),
  new_version: z.number().int(),
});

export const issueRefund: WriteTool<z.infer<typeof RefundIn>, z.infer<typeof RefundOut>> = {
  name: "issue_refund",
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
    if (order.amount !== i.amount) return "amount_mismatch"; // MVP: full refunds only
    return null;
  },

  // Optimistic lock: the real guard against a writer sneaking in after precheck.
  async execute(db, i) {
    const r = await db.query(
      `UPDATE orders SET status = 'refunded', version = version + 1
        WHERE id = $1 AND version = $2 AND status = 'paid'`,
      [i.order_id, i.expected_version],
    );
    if (r.rowCount === 0) throw new Reject("stale_version");
    return { order_id: i.order_id, refunded: i.amount, new_version: i.expected_version + 1 };
  },
};

// ---- send_confirmation (write, external side effect, needs a refund first) ---

const ConfirmIn = z
  .object({ order_id: z.string().min(1), message: z.string().min(1).max(1000) })
  .strict();
const ConfirmOut = z.object({ order_id: z.string(), sent: z.literal(true) });

export function makeSendConfirmation(
  send: (orderId: string, message: string) => Promise<void>,
): WriteTool<z.infer<typeof ConfirmIn>, z.infer<typeof ConfirmOut>> {
  return {
    name: "send_confirmation",
    input: ConfirmIn,
    output: ConfirmOut,
    requires: ["issue_refund"],
    subject: (i) => i.order_id,
    async execute(_db, i) {
      await send(i.order_id, i.message);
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
  notify: (orderId: string, reason: string) => Promise<void>,
): WriteTool<z.infer<typeof EscalateIn>, z.infer<typeof EscalateOut>> {
  return {
    name: "escalate_to_human",
    input: EscalateIn,
    output: EscalateOut,
    subject: (i) => i.order_id,
    async execute(_db, i) {
      await notify(i.order_id, i.reason);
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
