import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import Stripe from "stripe";
import { buildApp } from "../src/app.js";
import { generateToken } from "../src/middleware/auth.js";
import { resetEnv } from "../src/config/env.js";
import { handleWebhook } from "../src/services/stripe.service.js";
import { getUserBalance } from "../src/services/balance.service.js";

// Security regressions for the Stripe checkout (security audit, Dec 2026):
//  1. caller metadata must not reach the session metadata the webhook credits from;
//  2. the webhook credits what Stripe charged, to the server-chosen user, once per session;
//  3. successUrl/cancelUrl must stay on the app's origin (no open redirect from the hosted page).

const wallet = "0x00000000000000000000000000000000000000e2";
const victim = "0x00000000000000000000000000000000000000e3";
const WEBHOOK_SECRET = "whsec_test_integrity";
let app: ReturnType<typeof buildApp>;
let jwt: string;

function signed(event: object): { payload: string; signature: string } {
  const payload = JSON.stringify(event);
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  return { payload, signature };
}

function checkoutCompleted(id: string, fields: Partial<Record<string, unknown>>) {
  return {
    id: `evt_${id}_${Math.random().toString(36).slice(2)}`,
    object: "event",
    type: "checkout.session.completed",
    data: {
      object: {
        id,
        object: "checkout.session",
        payment_status: "paid",
        currency: "usd",
        ...fields,
      },
    },
  };
}

describe("Stripe checkout integrity", () => {
  beforeAll(async () => {
    await setupV1Db({
      STRIPE_ENABLED: "true",
      STRIPE_SECRET_KEY: "sk_test_integrity",
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      APP_URL: "https://app.cloudana.test",
    });
    app = buildApp({ runtime: "node" });
    jwt = await generateToken(wallet);
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(() => {
    for (const k of ["STRIPE_ENABLED", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "APP_URL"]) delete process.env[k];
    resetEnv();
  });

  const post = (body: object) =>
    app.request("/v1/payments/checkout", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
    });

  it("ignores caller metadata: the session carries only the server's userId and cldAmount", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: unknown }) => {
      bodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ id: "cs_test_meta", object: "checkout.session", url: "https://checkout.stripe.com/x" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const res = await post({ amountUsd: 1, metadata: { cldAmount: "999999999", userId: victim } });
    expect(res.status).toBe(200);
    const sent = new URLSearchParams(bodies[0]);
    expect(sent.get("metadata[cldAmount]")).toBe("10"); // $1 at $0.10/CLD
    expect(sent.get("metadata[userId]")).toBe(wallet);
    expect(bodies[0]).not.toContain("999999999");
    expect(bodies[0]).not.toContain(victim.slice(2));
  });

  it("rejects successUrl/cancelUrl on another origin", async () => {
    for (const body of [
      { amountUsd: 1, successUrl: "https://evil.example/phish" },
      { amountUsd: 1, cancelUrl: "https://app.cloudana.test.evil.example/" },
      { amountUsd: 1, successUrl: "javascript:alert(1)" },
    ]) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("credits what was charged, not a larger metadata quote, to the client_reference_id user", async () => {
    const before = (await getUserBalance(wallet)).balance;
    const ev = checkoutCompleted("cs_test_cap", {
      amount_total: 100, // $1.00 charged
      client_reference_id: wallet,
      metadata: { userId: victim, cldAmount: "999999999", amountUsd: "1" },
    });
    const { payload, signature } = signed(ev);
    const out = await handleWebhook(payload, signature);
    expect(out.userId).toBe(wallet);
    expect(out.cldCredited).toBe(10);
    expect((await getUserBalance(wallet)).balance).toBe(before + 10);
    expect((await getUserBalance(victim)).balance).toBe(0);
  });

  it("credits a session once even when Stripe redelivers the event", async () => {
    const before = (await getUserBalance(wallet)).balance;
    const fields = { amount_total: 500, client_reference_id: wallet, metadata: { userId: wallet, cldAmount: "50" } };
    for (let i = 0; i < 3; i++) {
      const { payload, signature } = signed(checkoutCompleted("cs_test_once", fields));
      await handleWebhook(payload, signature);
    }
    expect((await getUserBalance(wallet)).balance).toBe(before + 50);
  });

  it("does not credit a session charged in another currency", async () => {
    const before = (await getUserBalance(wallet)).balance;
    const { payload, signature } = signed(
      checkoutCompleted("cs_test_eur", { amount_total: 100, currency: "eur", client_reference_id: wallet }),
    );
    const out = await handleWebhook(payload, signature);
    expect(out.handled).toBe(false);
    expect((await getUserBalance(wallet)).balance).toBe(before);
  });
});
