import { describe, expect, it } from "vitest";
import { signHeader, verifySignature } from "../src/signature.ts";

const SECRET = "whsec_test";
const BODY = JSON.stringify({ event_id: "e1", order_id: "o1" });
const NOW = 1_800_000_000;
const check = (header: string | undefined, over: Partial<Parameters<typeof verifySignature>[0]> = {}) =>
  verifySignature({ body: BODY, header, secrets: [SECRET], nowSec: NOW, ...over });
const v1Of = (header: string) => header.split("v1=")[1]!;

describe("signature header", () => {
  it("accepts a correctly signed, fresh request", () => {
    expect(check(signHeader(BODY, SECRET, NOW))).toBe("ok");
  });

  it("rejects a tampered body and a wrong secret", () => {
    const header = signHeader(BODY, SECRET, NOW);
    expect(check(header, { body: BODY.replace("o1", "o2") })).toBe("invalid");
    expect(check(header, { secrets: ["other"] })).toBe("invalid");
    expect(check(header, { secrets: [] })).toBe("invalid");
  });

  it("enforces the 5-minute window in both directions, inclusive at the edge", () => {
    expect(check(signHeader(BODY, SECRET, NOW - 300))).toBe("ok");
    expect(check(signHeader(BODY, SECRET, NOW - 301))).toBe("expired");
    expect(check(signHeader(BODY, SECRET, NOW + 300))).toBe("ok");
    expect(check(signHeader(BODY, SECRET, NOW + 301))).toBe("expired");
    expect(check(signHeader(BODY, SECRET, NOW - 600), { toleranceSec: 900 })).toBe("ok");
  });

  it("the timestamp is covered by the signature: it cannot be refreshed on a captured request", () => {
    const old = signHeader(BODY, SECRET, NOW - 3600);
    expect(check(`t=${NOW},v1=${v1Of(old)}`)).toBe("invalid");
  });

  it("rejects malformed headers", () => {
    const good = v1Of(signHeader(BODY, SECRET, NOW));
    const bad = [
      undefined,
      "",
      "garbage",
      `v1=${good}`, // no timestamp
      `t=${NOW}`, // no signature
      `t=abc,v1=${good}`,
      `t=${NOW},t=${NOW},v1=${good}`, // two timestamps
      `t=${NOW},v1=zzzz`,
      `t=${NOW},v1=${good.slice(0, 62)}`, // wrong length
      `t=-5,v1=${good}`,
    ];
    for (const header of bad) expect(check(header)).toBe("invalid");
  });

  it("supports rotation: several secrets and several v1 values", () => {
    const withOld = signHeader(BODY, "old-secret", NOW);
    expect(check(withOld, { secrets: ["new-secret", "old-secret"] })).toBe("ok");
    expect(check(withOld, { secrets: ["new-secret"] })).toBe("invalid");

    // a sender signing with both its secrets in one header
    const both = `t=${NOW},v1=${v1Of(signHeader(BODY, "other", NOW))},v1=${v1Of(signHeader(BODY, SECRET, NOW))}`;
    expect(check(both)).toBe("ok");
  });

  it("ignores unknown signature schemes", () => {
    const header = `${signHeader(BODY, SECRET, NOW)},v0=deadbeef`;
    expect(check(header)).toBe("ok");
  });
});
