import { z } from "zod";
import type { Message, Model, ModelReply } from "./agent.ts";
import type { WriteTool } from "./guard.ts";
import { GetOrderIn } from "./tools.ts";

// Wire shapes of the Anthropic Messages API, declared locally so this file has no
// compile-time dependency on the SDK. The SDK itself is loaded lazily and can be
// replaced with any object that has the same `messages.create`.
type ApiBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string };
interface ApiMessage {
  role: "user" | "assistant";
  content: string | ApiBlock[];
}
export interface ClaudeClient {
  messages: {
    create(params: {
      model: string;
      max_tokens: number;
      system: string;
      tools: unknown[];
      messages: ApiMessage[];
    }, options?: { signal?: AbortSignal }): Promise<{ content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }> }>;
  };
}

export const REFUND_SYSTEM_PROMPT = [
  "You are a billing agent that processes refund requests.",
  "For a refund: call get_order, then call issue_refund with expected_version exactly as returned.",
  "Use the amount the task asks for; if it asks for a full refund, use the order's amount minus its refunded total.",
  "Then call send_confirmation, then reply with one short sentence summarising what happened.",
  "Never guess an amount or a version. If any tool returns a status other than succeeded, stop:",
  "a human has already been notified and you must not retry or work around it.",
].join(" ");

export function toolSpecs(tools: WriteTool[]) {
  const spec = (name: string, description: string, schema: z.ZodType) => {
    const input_schema = z.toJSONSchema(schema) as Record<string, unknown>;
    delete input_schema.$schema;
    return { name, description, input_schema };
  };
  return [
    spec("get_order", "Read an order: id, amount (minor units), status and version.", GetOrderIn),
    ...tools.map((t) => spec(t.name, t.description ?? t.name, t.input)),
  ];
}

// The API wants all results for one assistant turn in a single user message.
export function toApiMessages(messages: Message[]): ApiMessage[] {
  const out: ApiMessage[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const content: ApiBlock[] = [];
      if (m.text) content.push({ type: "text", text: m.text });
      for (const c of m.toolCalls) content.push({ type: "tool_use", id: c.id, name: c.name, input: c.input });
      out.push({ role: "assistant", content });
    } else {
      const block: ApiBlock = { type: "tool_result", tool_use_id: m.toolCallId, content: m.content };
      const last = out.at(-1);
      if (last && last.role === "user" && Array.isArray(last.content) && last.content.every((b) => b.type === "tool_result")) {
        last.content.push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
    }
  }
  return out;
}

export function createClaudeModel(opts: {
  tools: WriteTool[];
  system?: string;
  model?: string;
  maxTokens?: number;
  client?: ClaudeClient; // omit to use the Anthropic SDK (reads ANTHROPIC_API_KEY)
}): Model {
  const specs = toolSpecs(opts.tools);
  let client = opts.client;

  return {
    async next(messages: Message[], callOpts?: { signal?: AbortSignal }): Promise<ModelReply> {
      if (!client) {
        const { default: Anthropic } = await import("@anthropic-ai/sdk");
        client = new Anthropic() as unknown as ClaudeClient;
      }
      const res = await client.messages.create(
        {
          model: opts.model ?? process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5-5",
          max_tokens: opts.maxTokens ?? 1024,
          system: opts.system ?? REFUND_SYSTEM_PROMPT,
          tools: specs,
          messages: toApiMessages(messages),
        },
        { signal: callOpts?.signal }, // aborts the HTTP request when the agent's deadline passes
      );
      const text = res.content.flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join("\n");
      const toolCalls = res.content.flatMap((b) =>
        b.type === "tool_use" && b.id && b.name ? [{ id: b.id, name: b.name, input: b.input }] : [],
      );
      return { text: text || undefined, toolCalls };
    },
  };
}
