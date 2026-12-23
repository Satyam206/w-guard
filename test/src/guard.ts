import { createHash } from "node:crypto";
import type { ZodType } from "zod";
import type { Db } from "./db.ts";
import { withTimeout } from "./timeout.ts";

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
  description?: string; // shown to the LLM when the tool is exposed to it
  input: ZodType<I>;
  output: ZodType<O>;
  subject(input: I): string; // entity this write touches
  requires?: string[]; // tools that must already have succeeded for the same subject in this run
  // atomic: execute + receipt commit in ONE db transaction (exactly-once for local DB writes).
  // Not atomic: the claim is committed first, then the side effect runs (external APIs).
  atomic?: boolean;
  precheck?(db: Db, input: I): Promise<string | null>; // non-null = block with this reason
  // Non-atomic tools get a deadline: `signal` aborts on timeout so the call can cancel its request.
  // A timeout leaves the receipt 'unknown' (in doubt), because the call may still have succeeded.
  execute(db: Db, input: I, opts?: { signal: AbortSignal }): Promise<O>;
  timeoutMs?: number; // overrides the guard's toolTimeoutMs for this tool (non-atomic tools only)
  // Ask the outside world what really happened to an in-doubt call (never re-executes it).
  reconcile?(db: Db, input: I): Promise<Verdict<O>>;
}

export type Verdict<O> =
  | { outcome: "succeeded"; output: O } // the effect happened: settle the receipt as succeeded
  | { outcome: "not_executed" } // provably did not happen: settle as blocked
  | { outcome: "unknown" }; // cannot tell: leave it for a human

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
  toolTimeoutMs?: number; // deadline for each non-atomic tool call (default 15 s); must be below inProgressTtlMs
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
  const toolTimeoutMs = opts.toolTimeoutMs ?? 15_000;
  // Otherwise a call that is merely slow could be declared crashed while it is still running.
  if (toolTimeoutMs >= ttlMs) throw new Error("toolTimeoutMs must be smaller than inProgressTtlMs");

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
        // Atomic tools run inside a transaction and are not cut short; external calls get a deadline.
        const result = tool.atomic
          ? await tool.execute(h, input)
          : await withTimeout(tool.timeoutMs ?? toolTimeoutMs, tool.name, (signal) =>
              tool.execute(h, input, { signal }),
            );
        const out = tool.output.safeParse(result);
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

  // Calls that may or may not have happened: marked 'unknown', or 'started' for longer than the TTL.
  async function inDoubt(): Promise<Receipt[]> {
    const rows = await staleRows();
    return rows.map((r) => ({
      ...fromRow(r, false),
      status: "in_doubt" as const,
      reason: r.reason ?? "stale_in_progress",
    }));
  }

  async function staleRows() {
    const cutoff = new Date(Date.parse(now()) - ttlMs).toISOString();
    const { rows } = await db.query<Row & { input_json: string }>(
      `SELECT ${COLS}, input_json FROM tool_executions
        WHERE status = 'unknown' OR (status = 'started' AND created_at < $1)
        ORDER BY created_at, idempotency_key`,
      [cutoff],
    );
    return rows;
  }

  // Settle in-doubt calls using each tool's reconcile hook. Safe to run repeatedly or concurrently:
  // only a still-open row can be settled, and nothing is ever executed again.
  async function reconcile(tools: WriteTool[]) {
    const byName = new Map(tools.map((t) => [t.name, t]));
    const results: Array<{ idempotency_key: string; tool: string; outcome: "succeeded" | "not_executed" | "unknown" | "skipped" }> = [];

    for (const row of await staleRows()) {
      const tool = byName.get(row.tool);
      const input = tool?.reconcile ? tool.input.safeParse(JSON.parse(row.input_json)) : undefined;
      const done = (outcome: "succeeded" | "not_executed" | "unknown" | "skipped") =>
        results.push({ idempotency_key: row.idempotency_key, tool: row.tool, outcome });
      if (!tool?.reconcile || !input?.success) {
        done("skipped");
        continue;
      }

      let verdict: Verdict<unknown>;
      try {
        verdict = await tool.reconcile(db, input.data);
      } catch {
        verdict = { outcome: "unknown" };
      }

      if (verdict.outcome === "succeeded") {
        const out = tool.output.safeParse(verdict.output);
        if (out.success) {
          await finalize(db, row.idempotency_key, "succeeded", "reconciled", out.data);
          done("succeeded");
          continue;
        }
      } else if (verdict.outcome === "not_executed") {
        await finalize(db, row.idempotency_key, "blocked", "reconciled_not_executed", null);
        done("not_executed");
        continue;
      }
      // Could not tell: make a stale 'started' row visible as 'unknown'.
      await db.query(
        `UPDATE tool_executions SET status = 'unknown', reason = 'stale_in_progress'
          WHERE idempotency_key = $1 AND status = 'started'`,
        [row.idempotency_key],
      );
      done("unknown");
    }
    return results;
  }

  return { write, journal, inDoubt, reconcile };
}

export type Guard = ReturnType<typeof createGuard>;
