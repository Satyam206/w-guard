import { createHmac, timingSafeEqual } from "node:crypto";

// Stripe-style webhook signature:   x-signature: t=<unix seconds>,v1=<hex hmac-sha256>
// The HMAC covers "<t>.<raw body>", so a captured request cannot be given a fresh timestamp,
// and the receiver rejects timestamps outside a tolerance window (default 5 minutes).
// Several v1 values (and several secrets) are accepted so a secret can be rotated without downtime.

const hmac = (secret: string, t: number | string, body: string) =>
  createHmac("sha256", secret).update(`${t}.${body}`).digest();

export function signHeader(
  body: string,
  secret: string,
  timestampSec: number = Math.floor(Date.now() / 1000),
): string {
  return `t=${timestampSec},v1=${hmac(secret, timestampSec, body).toString("hex")}`;
}

function parse(header: string): { t: number; v1: string[] } | null {
  let t: string | undefined;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) return null;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === "t") {
      if (t !== undefined) return null; // exactly one timestamp
      t = value;
    } else if (key === "v1") {
      v1.push(value);
    } // other schemes (v0, ...) are ignored
  }
  if (t === undefined || !/^\d{1,12}$/.test(t) || v1.length === 0) return null;
  return { t: Number(t), v1 };
}

export type SignatureVerdict = "ok" | "invalid" | "expired";

// "expired" is only returned for a correctly signed request outside the window, so the response
// never tells an attacker anything about signatures they could not already compute.
export function verifySignature(o: {
  body: string;
  header: string | undefined;
  secrets: string[];
  nowSec: number;
  toleranceSec?: number;
}): SignatureVerdict {
  if (!o.header) return "invalid";
  const parsed = parse(o.header);
  if (!parsed) return "invalid";

  let matched = false; // check every candidate (no early exit) to keep timing independent of which matched
  for (const secret of o.secrets) {
    const expected = hmac(secret, parsed.t, o.body);
    for (const candidate of parsed.v1) {
      if (!/^[0-9a-f]{64}$/i.test(candidate)) continue;
      if (timingSafeEqual(expected, Buffer.from(candidate, "hex"))) matched = true;
    }
  }
  if (!matched) return "invalid";
  return Math.abs(o.nowSec - parsed.t) <= (o.toleranceSec ?? 300) ? "ok" : "expired";
}
