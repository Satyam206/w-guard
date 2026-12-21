import { createHash } from "node:crypto";
import type { ZodType } from "zod";
import type { Db } from "./db.ts";

export type ReceiptStatus = "succeeded" | "blocked" | "in_doubt" | "in_progress";

export interface Receipt<O = unknown> {
  idempotency_key: string;
  tool: string;
  subject: string | null;
  status: ReceiptStatus;
  reason: string | null;
  output: O | null;
  replayed: boolean; // true = served from the ledger, nothing was executed this call
}

// Throw from precheck/execute to say "I refused and changed nothing".
export class Reject extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export interface WriteTool<I = any, O = any> {
  name: string;
  input: ZodType<I>;
  output: ZodType<O>;
  subject(input: I): string; // entity this write touches
  requires?: string[]; // tools that must already have succeeded for the same subject in this run
  // atomic: execute + receipt commit in ONE db transaction (exactly-once for local DB writes).
  // Not atomic: the claim is committed first, then the side effect runs (external APIs).
  atomic?: boolean;
  precheck?(db: Db, input: I): Promise<string | null>; // non-null = block with this reason
  execute(db: Db, input: I): Promise<O>;
}

type DbStatus = "started" | "succeeded" | "blocked" | "unknown";
interface Row {
  idempotency_key: string;
  tool: string;
  subject: string | null;
  input_hash: string;
  status: DbStatus;
  reason: string | null;
  output_json: string | null;
  created_at: string;
}
const COLS = "idempotency_key, tool, subject, input_hash, status, reason, output_json, created_at";

export interface GuardOptions {
  db: Db;
  now?: () => string; // injectable clock
  inProgressTtlMs?: number; // a 'started' row older than this is treated as a crashed run
  escalation?: {
    tool: WriteTool;
    toInput(info: { subject: string | null; reason: string }): unknown;
  };
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function createGuard(opts: GuardOptions) {
  const { db } = opts;
  const now = opts.now ?? (() => new Date().toISOString());
  const ttlMs = opts.inProgressTtlMs ?? 60_000;

  const fromRow = <O>(row: Row, replayed: boolean): Receipt<O> => ({
    idempotency_key: row.idempotency_key,
    tool: row.tool,
    subject: row.subject,
    status:
      row.status === "started" ? "in_progress" : row.status === "unknown" ? "in_doubt" : row.status,
    reason: row.reason,
    output: row.output_json ? (JSON.parse(row.output_json) as O) : null,
    replayed,
  });

  async function load(key: string): Promise<Row> {
    const { rows } = await db.query<Row>(
      `SELECT ${COLS} FROM tool_executions WHERE idempotency_key = $1`,
      [key],
    );
    return rows[0]!;
  }

  // Only a still-open row can be finalized, so exactly one outcome is ever recorded.
  // 'unknown' stays open: a late-arriving confirmed success may replace it.
  async function finalize(
    h: Db,
    key: string,
    status: "succeeded" | "blocked" | "unknown",
    reason: string | null,
    output: unknown,
  ) {
    await h.query(
      `UPDATE tool_executions
          SET status = $2, reason = $3, output_json = $4, completed_at = $5
        WHERE idempotency_key = $1 AND status IN ('started', 'unknown')`,
      [key, status, reason, output === undefined || output === null ? null : JSON.stringify(output), now()],
    );
  }

  // The key already exists: never execute, return what the ledger says.
  async function replay<O>(key: string, inputHash: string): Promise<Receipt<O>> {
    let row = await load(key);
    if (row.input_hash !== inputHash) {
      return { ...fromRow<O>(row, true), status: "blocked", reason: "idempotency_key_reuse", output: null };
    }
    if (row.status === "started" && Date.parse(now()) - Date.parse(row.created_at) > ttlMs) {
      await db.query(
        `UPDATE tool_executions SET status = 'unknown', reason = 'stale_in_progress'
          WHERE idempotency_key = $1 AND status = 'started'`,
        [key],
      );
      row = await load(key);
    }
    return fromRow<O>(row, true);
  }

  // We own the claim: gate, execute, record. The DB row is always the source of truth
  // for the returned receipt (matters when a commit's outcome is ambiguous).
  async function runClaimed<I, O>(
    ctx: { eventId: string },
    tool: WriteTool<I, O>,
    key: string,
    parsed: { success: true; data: I } | { success: false },
  ): Promise<Receipt<O>> {
    if (!parsed.success) {
      await finalize(db, key, "blocked", "invalid_input", null);
      return fromRow<O>(await load(key), false);
    }
    const input = parsed.data;
    const subject = tool.subject(input);

    try {
      for (const req of tool.requires ?? []) {
        const { rows } = await db.query(
          `SELECT 1 AS ok FROM tool_executions
            WHERE event_id = $1 AND tool = $2 AND subject = $3 AND status = 'succeeded'`,
          [ctx.eventId, req, subject],
        );
        if (rows.length === 0) throw new Reject(`requires_${req}`);
      }

      const attempt = async (h: Db): Promise<O> => {
        const why = await tool.precheck?.(h, input);
        if (why) throw new Reject(why);
        const out = tool.output.safeParse(await tool.execute(h, input));
        if (!out.success) throw new Error("invalid_output");
        return out.data;
      };

      if (tool.atomic) {
        await db.tx(async (t) => {
          const out = await attempt(t);
          await finalize(t, key, "succeeded", null, out);
        });
      } else {
        const out = await attempt(db);
        await finalize(db, key, "succeeded", null, out);
      }
    } catch (err) {
      if (err instanceof Reject) {
        await finalize(db, key, "blocked", err.code, null);
      } else {
        // Atomic tools rolled back, so nothing happened. Non-atomic tools may have
        // acted before failing (e.g. API timeout after processing): that is 'unknown'.
        const reason = `tool_error:${err instanceof Error ? err.message : String(err)}`;
        await finalize(db, key, tool.atomic ? "blocked" : "unknown", reason, null);
      }
    }
    return fromRow<O>(await load(key), false);
  }

  async function escalate(ctx: { eventId: string }, r: Receipt) {
    const esc = opts.escalation;
    if (!esc) return;
    // Idempotent by derived key, so repeating this for a replayed receipt is harmless.
    await write(
      ctx,
      esc.tool,
      esc.toInput({ subject: r.subject, reason: `${r.tool}:${r.status}:${r.reason ?? ""}` }),
      { idempotencyKey: `${r.idempotency_key}:escalate`, internal: true },
    );
  }

  async function write<I, O>(
    ctx: { eventId: string },
    tool: WriteTool<I, O>,
    rawInput: unknown,
    o: { idempotencyKey?: string; internal?: boolean } = {},
  ): Promise<Receipt<O>> {
    const parsed = tool.input.safeParse(rawInput);
    const inputJson = canonical(parsed.success ? parsed.data : rawInput);
    const inputHash = sha256(inputJson);
    // Derived from run + tool + canonical args, so an LLM retrying the same call
    // produces the same key without having to invent one.
    const key = o.idempotencyKey ?? `${ctx.eventId}:${tool.name}:${inputHash.slice(0, 16)}`;
    const subject = parsed.success ? tool.subject(parsed.data) : null;

    const claim = await db.query(
      `INSERT INTO tool_executions
         (idempotency_key, event_id, tool, subject, input_hash, input_json, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'started', $7)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [key, ctx.eventId, tool.name, subject, inputHash, inputJson, now()],
    );

    // A prerequisite block ("requires_<tool>") is temporary: the same call becomes valid once
    // the prerequisite succeeds. Reopening is a single atomic UPDATE, so only one caller wins.
    // Every other block (stale_version, invalid_input, ...) stays sticky and is replayed.
    const owns =
      claim.rowCount === 1 ||
      (
        await db.query(
          `UPDATE tool_executions
              SET status = 'started', reason = NULL, completed_at = NULL, created_at = $3
            WHERE idempotency_key = $1 AND input_hash = $2
              AND status = 'blocked' AND substr(reason, 1, 9) = 'requires_'`,
          [key, inputHash, now()],
        )
      ).rowCount === 1;

    const receipt = owns
      ? await runClaimed(ctx, tool, key, parsed.success ? { success: true, data: parsed.data } : { success: false })
      : await replay<O>(key, inputHash);

    if (!o.internal && (receipt.status === "blocked" || receipt.status === "in_doubt")) {
      await escalate(ctx, receipt);
    }
    return receipt;
  }

  // Evidence trail for one run, oldest first.
  async function journal(eventId: string): Promise<Receipt[]> {
    const { rows } = await db.query<Row>(
      `SELECT ${COLS} FROM tool_executions WHERE event_id = $1 ORDER BY created_at, idempotency_key`,
      [eventId],
    );
    return rows.map((r) => fromRow(r, false));
  }

  return { write, journal };
}
