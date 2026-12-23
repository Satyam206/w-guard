import { describe, expect, it } from "vitest";
import { webhookNotifier } from "../src/notify.ts";

describe("webhook notifier", () => {
  it("posts a Slack-style text payload", async () => {
    const seen: Array<{ url: string; body: string }> = [];
    const doFetch = (async (url: string, init: { body: string }) => {
      seen.push({ url, body: init.body });
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    await webhookNotifier("https://hooks.example/x", doFetch)("o1", "issue_refund:blocked:stale_version");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://hooks.example/x");
    expect(JSON.parse(seen[0]!.body).text).toContain("order o1");
  });

  it("gives up on a hung endpoint and aborts the request", async () => {
    let signal: AbortSignal | undefined | null;
    const doFetch = ((_url: string, init: { signal?: AbortSignal | null }) => {
      signal = init.signal;
      return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    }) as unknown as typeof fetch;

    let error = "";
    try {
      await webhookNotifier("https://hooks.example/x", doFetch, 20)("o1", "why");
    } catch (e) {
      error = String(e);
    }
    expect(error).toMatch(/timeout|aborted/);
    expect(signal?.aborted).toBe(true);
  });

  it("throws on a non-2xx response so the escalation is not recorded as delivered", async () => {
    const doFetch = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    let error = "";
    try {
      await webhookNotifier("https://hooks.example/x", doFetch)("o1", "why");
    } catch (e) {
      error = String(e);
    }
    expect(error).toContain("escalation_webhook_500");
  });
});
