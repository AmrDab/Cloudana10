/**
 * applySecurity on /v1/deployments: requireAuth and the deployments rate limiters run exactly once per request, on the
 * bare path and on every sub-route. Hono's "/v1/deployments/*" also matches "/v1/deployments" itself, so registering
 * both used to run each twice — halving the documented create limit (30/min → 15/min).
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { Hono, type MiddlewareHandler } from "hono";

const authRuns = vi.hoisted(() => ({ n: 0 }));
vi.mock("../src/middleware/auth.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/middleware/auth.js")>();
  const counted: MiddlewareHandler = (c, next) => {
    authRuns.n += 1;
    return real.requireAuth(c, next);
  };
  return { ...real, requireAuth: counted };
});

const { applySecurity } = await import("../src/middleware/security.js");
const { generateToken } = await import("../src/middleware/auth.js");

const ID = "6f1c2a3e-1111-4222-8333-444455556666";

function buildApp() {
  const app = new Hono();
  applySecurity(app);
  const ok = (c: { json: (b: unknown) => Response }) => c.json({ ok: true });
  app.post("/v1/deployments", ok);
  app.get("/v1/deployments", ok);
  app.get("/v1/deployments/:id", ok);
  app.post("/v1/deployments/:id/start", ok);
  app.get("/v1/deployments/:id/logs", ok);
  app.get("/v1/deployments/:id/route", ok);
  app.post("/v1/deployments/:id/ssh", ok);
  return app;
}

let token: string;
beforeAll(async () => {
  process.env.JWT_SECRET = "test-secret";
  token = await generateToken("0x00000000000000000000000000000000000000aa");
});
beforeEach(() => {
  authRuns.n = 0;
});

// Each test its own client IP: the rate-limit counters live in process memory across tests.
const headers = (ip: string, auth = true) => ({ "cf-connecting-ip": ip, ...(auth ? { Authorization: `Bearer ${token}` } : {}) });

describe("applySecurity · /v1/deployments middleware runs once", () => {
  it("POST /v1/deployments allows the documented 30 creates a minute, then 429; auth runs once per request", async () => {
    const app = buildApp();
    const h = headers("198.51.100.10");
    for (let i = 1; i <= 30; i++) {
      const res = await app.request("/v1/deployments", { method: "POST", headers: h });
      expect(res.status, `create #${i}`).toBe(200);
      expect(res.headers.get("X-RateLimit-Limit")).toBe("30");
      expect(res.headers.get("X-RateLimit-Remaining")).toBe(String(30 - i));
    }
    expect(authRuns.n).toBe(30);
    expect((await app.request("/v1/deployments", { method: "POST", headers: h })).status).toBe(429);
  });

  it("GET /v1/deployments counts once against the 300/min read bucket and authenticates once", async () => {
    const app = buildApp();
    const res = await app.request("/v1/deployments", { headers: headers("198.51.100.11") });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-RateLimit-Limit")).toBe("300");
    expect(res.headers.get("X-RateLimit-Remaining")).toBe("299");
    expect(authRuns.n).toBe(1);
  });

  it("the bare path and every non-public sub-route still require auth", async () => {
    const app = buildApp();
    const h = headers("198.51.100.12", false);
    expect((await app.request("/v1/deployments", { method: "POST", headers: h })).status).toBe(401);
    expect((await app.request("/v1/deployments", { headers: h })).status).toBe(401);
    expect((await app.request(`/v1/deployments/${ID}`, { headers: h })).status).toBe(401);
    expect((await app.request(`/v1/deployments/${ID}/start`, { method: "POST", headers: h })).status).toBe(401);
    expect((await app.request(`/v1/deployments/${ID}/logs`, { headers: h })).status).toBe(401);
    expect((await app.request(`/v1/deployments/${ID}/ssh`, { method: "POST", headers: h })).status).toBe(401);
  });

  it("sub-routes keep their own limits and authenticate once each", async () => {
    const app = buildApp();
    const cases: [string, string, string, string][] = [
      ["GET", `/v1/deployments/${ID}`, "300", "198.51.100.13"],
      ["POST", `/v1/deployments/${ID}/start`, "30", "198.51.100.14"],
      ["POST", `/v1/deployments/${ID}/ssh`, "60", "198.51.100.15"],
    ];
    for (const [method, path, limit, ip] of cases) {
      authRuns.n = 0;
      const res = await app.request(path, { method, headers: headers(ip) });
      expect(res.status, path).toBe(200);
      expect(res.headers.get("X-RateLimit-Limit"), path).toBe(limit);
      expect(res.headers.get("X-RateLimit-Remaining"), path).toBe(String(Number(limit) - 1));
      expect(authRuns.n, path).toBe(1);
    }
    // Logs: the per-deployment 20/min bucket on top of the per-IP read bucket (one count each).
    authRuns.n = 0;
    const logs = await app.request(`/v1/deployments/${ID}/logs`, { headers: headers("198.51.100.16") });
    expect(logs.status).toBe(200);
    expect(logs.headers.get("X-RateLimit-Limit")).toBe("20");
    expect(logs.headers.get("X-RateLimit-Remaining")).toBe("19");
    expect(authRuns.n).toBe(1);
  });

  it("GET /v1/deployments/:id/route stays public on its 3000/min bucket, counted once", async () => {
    const app = buildApp();
    const res = await app.request(`/v1/deployments/${ID}/route`, { headers: headers("198.51.100.17", false) });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-RateLimit-Limit")).toBe("3000");
    expect(res.headers.get("X-RateLimit-Remaining")).toBe("2999");
    expect(authRuns.n).toBe(0);
  });
});
