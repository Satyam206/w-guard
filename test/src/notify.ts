import { withTimeout } from "./timeout.ts";

// Escalation over a plain incoming webhook. Slack incoming webhooks and most chat tools accept
// {"text": "..."}. A non-2xx response or a timeout throws, so the guard records the escalation as
// in doubt instead of pretending a human was told.
export function webhookNotifier(url: string, doFetch: typeof fetch = fetch, timeoutMs = 10_000) {
  return async (orderId: string, reason: string, signal?: AbortSignal): Promise<void> => {
    await withTimeout(timeoutMs, "escalation_webhook", async (deadline) => {
      const res = await doFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: `write-guard needs a human: order ${orderId} (${reason})` }),
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (!res.ok) throw new Error(`escalation_webhook_${res.status}`);
    });
  };
}
