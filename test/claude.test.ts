import { describe, expect, it } from "vitest";
import { createClaudeModel, type ClaudeClient } from "../src/claude.ts";
import { issueRefund } from "../src/tools.ts";

describe("claude adapter", () => {
  it("sends system, tool specs and merged tool results; parses text and tool_use", async () => {
    const seen: Array<Parameters<ClaudeClient["messages"]["create"]>[0]> = [];
    const client: ClaudeClient = {
      messages: {
        async create(params) {
          seen.push(params);
          return {
            content: [
              { type: "text", text: "checking" },
              { type: "tool_use", id: "t1", name: "get_order", input: { order_id: "o1" } },
            ],
          };
        },
      },
    };
    const model = createClaudeModel({ client, system: "sys", model: "m", tools: [issueRefund] });

    const reply = await model.next([
      { role: "user", content: "Refund o1" },
      {
        role: "assistant",
        toolCalls: [
          { id: "a", name: "get_order", input: { order_id: "o1" } },
          { id: "b", name: "get_order", input: { order_id: "o1" } },
        ],
      },
      { role: "tool", toolCallId: "a", content: "{}" },
      { role: "tool", toolCallId: "b", content: "{}" },
    ]);

    expect(reply).toEqual({
      text: "checking",
      toolCalls: [{ id: "t1", name: "get_order", input: { order_id: "o1" } }],
    });

    const p = seen[0]!;
    expect(p.system).toBe("sys");
    expect(p.model).toBe("m");
    expect(p.messages).toHaveLength(3); // user, assistant, ONE user message holding both results
    const merged = p.messages[2]!.content;
    expect(Array.isArray(merged) ? merged.length : 0).toBe(2);
    const specs = p.tools as Array<{ name: string; input_schema: Record<string, unknown> }>;
    expect(specs.map((s) => s.name)).toEqual(["get_order", "issue_refund"]);
    expect("$schema" in specs[0]!.input_schema).toBe(false);
  });

  it("hands the agent's abort signal to the API request", async () => {
    let given: AbortSignal | undefined;
    const client: ClaudeClient = {
      messages: {
        create: async (_params, options) => {
          given = options?.signal;
          return { content: [{ type: "text", text: "ok" }] };
        },
      },
    };
    const ctrl = new AbortController();
    await createClaudeModel({ client, tools: [] }).next([{ role: "user", content: "hi" }], { signal: ctrl.signal });
    expect(given).toBe(ctrl.signal);
  });

  it("a text-only reply has no tool calls", async () => {
    const client: ClaudeClient = {
      messages: { create: async () => ({ content: [{ type: "text", text: "all done" }] }) },
    };
    const model = createClaudeModel({ client, tools: [] });
    expect(await model.next([{ role: "user", content: "hi" }])).toEqual({ text: "all done", toolCalls: [] });
  });
});
