import { createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Cloudana, verifyWebhook, webhooks } from "../src/index.js";

// Generated per run: no secret-looking literal in the repository.
const secret = randomBytes(32).toString("hex");
const body = JSON.stringify({ id: "evt_1", type: "spend_cap.80", createdAt: 1765000000000, data: { monthlyCapUcld: 100, monthToDateUcld: 80 } });
const now = 1_765_000_000;
/** The header the API sends (client/api/src/services/webhooks.service.ts), computed independently with node:crypto. */
const sign = (t: number, raw: string, key = secret) => `t=${t},v1=${createHmac("sha256", key).update(`${t}.${raw}`).digest("hex")}`;

describe("webhooks.verify", () => {
  it("accepts a valid signature", async () => {
    expect(await webhooks.verify(secret, sign(now, body), body, { now })).toBe(true);
  });

  it("accepts the body as bytes", async () => {
    expect(await webhooks.verify(secret, sign(now, body), new TextEncoder().encode(body), { now })).toBe(true);
  });

  it("refuses a tampered body", async () => {
    expect(await webhooks.verify(secret, sign(now, body), body.replace("80", "81"), { now })).toBe(false);
  });

  it("refuses a tampered signature or timestamp", async () => {
    const h = sign(now, body);
    const flipped = h.slice(0, -1) + (h.endsWith("0") ? "1" : "0");
    expect(await webhooks.verify(secret, flipped, body, { now })).toBe(false);
    expect(await webhooks.verify(secret, h.replace(`t=${now}`, `t=${now + 1}`), body, { now })).toBe(false);
  });

  it("refuses another secret", async () => {
    expect(await webhooks.verify(randomBytes(32).toString("hex"), sign(now, body), body, { now })).toBe(false);
  });

  it("refuses an expired timestamp (default tolerance 300 s)", async () => {
    expect(await webhooks.verify(secret, sign(now - 301, body), body, { now })).toBe(false);
    expect(await webhooks.verify(secret, sign(now - 300, body), body, { now })).toBe(true);
  });

  it("refuses a timestamp too far in the future and honours toleranceSec", async () => {
    expect(await webhooks.verify(secret, sign(now + 301, body), body, { now })).toBe(false);
    expect(await webhooks.verify(secret, sign(now - 1000, body), body, { now, toleranceSec: 2000 })).toBe(true);
  });

  it("uses the clock by default", async () => {
    const t = Math.floor(Date.now() / 1000);
    expect(await webhooks.verify(secret, sign(t, body), body)).toBe(true);
    expect(await webhooks.verify(secret, sign(t - 3600, body), body)).toBe(false);
  });

  it("refuses malformed headers without throwing", async () => {
    for (const h of ["", "garbage", `t=${now}`, "v1=abcd", `t=abc,v1=${"0".repeat(64)}`, `t=${now},v1=zz`, `t=${now},v1=${"0".repeat(63)}`, null, undefined]) {
      expect(await webhooks.verify(secret, h, body, { now })).toBe(false);
    }
    expect(await webhooks.verify("", sign(now, body), body, { now })).toBe(false);
  });

  it("is the same function on the client and as verifyWebhook", () => {
    expect(new Cloudana({ apiKey: "x" }).webhooks.verify).toBe(webhooks.verify);
    expect(verifyWebhook).toBe(webhooks.verify);
  });
});
