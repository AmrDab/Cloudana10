/**
 * The Cloudana API, independent of where it runs.
 *
 * Both entry points build their app here so middleware order, security policy,
 * the shared routers and the OpenAPI document cannot drift between the
 * Cloudflare Worker (api.cloudana.io) and the Node orchestrator. Each entry
 * point then adds only what is specific to its runtime.
 */
import { OpenAPIHono } from "@hono/zod-openapi";
import { swaggerUI } from "@hono/swagger-ui";
import { cors } from "hono/cors";
import type { MiddlewareHandler } from "hono";
import { applySecurity } from "./middleware/security.js";
import { requestLog, type RequestLogVariables } from "./middleware/request-log.js";
import type { AuthVariables } from "./middleware/auth.js";
import { authRouter } from "./routes/v1/auth.js";
import { templatesRouter } from "./routes/v1/templates.js";
import { pouwRouter } from "./routes/v1/pouw.js";
import { paymentsRouter } from "./routes/v1/payments.js";
import { refundsRouter } from "./routes/v1/refunds.js";
import { ipfsRouter } from "./routes/v1/ipfs.js";
import { devRouter } from "./routes/v1/dev.js";
import { accountRouter } from "./routes/v1/account.js";
import { keysRouter } from "./routes/v1/keys.js";
import { jobsRouter } from "./routes/v1/jobs.js";
import { nodesRouter } from "./routes/v1/nodes.js";
import { workRouter } from "./routes/v1/work.js";
import { ledgerRouter } from "./routes/v1/ledger.js";
import { verifyFeedRouter } from "./routes/v1/verify-feed.js";
import { adminEpochsRouter } from "./routes/v1/admin-epochs.js";
import { networkRouter } from "./routes/v1/network.js";
import { waitlistRouter } from "./routes/v1/waitlist.js";
import { fleetsRouter } from "./routes/v1/fleets.js";
import { deploymentsRouter } from "./routes/v1/deployments.js";
import { nodesDeploymentsRouter } from "./routes/v1/nodes-deployments.js";
import { nodesStorageRouter } from "./routes/v1/nodes-storage.js";
import { adminTemplatesRouter } from "./routes/v1/admin-templates.js";
import { adminNodesRouter } from "./routes/v1/admin-nodes.js";
import { adminTrustRouter } from "./routes/v1/admin-trust.js";
import { adminOpsRouter } from "./routes/v1/admin-ops.js";
import { egressLogRouter } from "./routes/v1/egress-log.js";
import { oauthRouter } from "./routes/v1/oauth.js";
import { mountOAuth } from "./routes/oauth.js";
import { schemaGate } from "./lib/schema.js";
import { fail } from "./lib/http.js";
import { mcpHandler } from "./mcp/server.js";
import { maintenanceGate, maintenanceOn } from "./lib/maintenance.js";

export const API_VERSION = "1.1.0";

export type AppEnv<B extends object = Record<string, unknown>> = {
  Bindings: B;
  Variables: AuthVariables & RequestLogVariables;
};

export interface BuildAppOptions<B extends object> {
  /** Human-readable runtime name reported by /health. */
  runtime: "cloudflare-workers" | "node";
  /** Middleware that must run before anything else (e.g. binding bridges). */
  pre?: MiddlewareHandler<AppEnv<B>>[];
  /** Extra dependency probes for /health. Return "connected" or an error string. */
  checks?: () => Promise<Record<string, string>>;
  /** client/public/llms.txt and llms-full.txt, served at /llms.txt and /llms-full.txt (each runtime loads them its own way). */
  agentDocs?: { llmsTxt: string; llmsFullTxt: string };
}

export function buildApp<B extends object = Record<string, unknown>>(opts: BuildAppOptions<B>) {
  const app = new OpenAPIHono<AppEnv<B>>();

  for (const mw of opts.pre ?? []) app.use("*", mw);
  app.use("*", requestLog);
  app.use(
    "*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: [
        "Content-Type",
        "Authorization",
        "stripe-signature",
        "X-Node",
        "X-Node-Timestamp",
        "X-Node-Signature",
        "X-Internal-Key",
        "Idempotency-Key",
        "Mcp-Protocol-Version",
      ],
      exposeHeaders: ["X-Request-Id", "X-RateLimit-Limit", "X-RateLimit-Remaining", "Retry-After", "Idempotent-Replayed"],
    }),
  );
  applySecurity(app);

  // v1 work-pipeline tables + µCLD balance columns, once per isolate. A failure
  // is logged by ensureSchema and retried on the next request. A database of the other network (mainnet API on a
  // testnet database or the reverse) serves nothing: 503 until the binding is fixed.
  const schema: MiddlewareHandler = async (c, next) => {
    const gate = await schemaGate();
    if (gate === "mismatch") {
      return fail(c, "not_configured", "This API's database belongs to another network; it serves nothing until that is fixed.");
    }
    if (gate === "unverified") return fail(c, "not_configured", "This API cannot check its database yet; try again shortly.");
    await next();
  };
  app.use("/v1/*", schema);
  app.use("/oauth/*", schema);
  // Read-only switch for a cutover (lib/maintenance.ts): writes get 503 maintenance while it is on.
  app.use("*", maintenanceGate);

  app.openAPIRegistry.registerComponent("securitySchemes", "BearerAuth", {
    type: "http",
    scheme: "bearer",
    description:
      "Either a wallet session token (GET /v1/auth/nonce → sign → POST /v1/auth/login; ended by POST /v1/auth/logout) " +
      "or a developer API key cld_sk_… (POST /v1/keys) carrying the scope the route needs: read for GET and POST /v1/quote, jobs for " +
      "/v1/jobs writes, deployments for /v1/deployments and /v1/ipfs writes. Keys cannot manage keys, credits, " +
      "payments or provider state.",
  });

  app.get("/health", async (c) => {
    const services = opts.checks ? await opts.checks() : {};
    const degraded = Object.values(services).some((v) => v !== "connected");
    return c.json(
      {
        status: degraded ? "degraded" : "ok",
        version: API_VERSION,
        runtime: opts.runtime,
        timestamp: new Date().toISOString(),
        services,
        maintenance: await maintenanceOn(),
      },
      degraded ? 503 : 200,
    );
  });

  // Docs for AI agents (llmstxt.org): public and outside /v1, like /health — no auth, no rate limit.
  if (opts.agentDocs) {
    const { llmsTxt, llmsFullTxt } = opts.agentDocs;
    const text = { "Content-Type": "text/plain; charset=utf-8" };
    app.get("/llms.txt", (c) => c.body(llmsTxt, 200, text));
    app.get("/llms-full.txt", (c) => c.body(llmsFullTxt, 200, text));
  }

  // Remote MCP server (docs/MCP.md): outside /v1 like the docs above. It needs a bearer credential and calls back into
  // this app for every tool, so the /v1 routes' own auth, scopes, caps and rate limits apply (security.ts limits /mcp).
  app.all("/mcp", mcpHandler(app, API_VERSION));
  // OAuth sign-in for MCP clients (docs/MCP.md): discovery, registration, authorize, token, revoke. Consent is /v1/oauth.
  mountOAuth(app);

  // Routers available on every runtime.
  app.route("/v1", authRouter);
  app.route("/v1", templatesRouter);
  app.route("/v1", pouwRouter);
  app.route("/v1", paymentsRouter);
  app.route("/v1", refundsRouter);
  app.route("/v1", ipfsRouter);
  // v1 work pipeline (docs/BUILD_SPEC_V1.md §5)
  app.route("/v1", devRouter);
  app.route("/v1", accountRouter);
  app.route("/v1", keysRouter);
  app.route("/v1", jobsRouter);
  app.route("/v1", nodesRouter);
  app.route("/v1", workRouter);
  app.route("/v1", ledgerRouter);
  app.route("/v1", verifyFeedRouter);
  app.route("/v1", adminEpochsRouter);
  app.route("/v1", networkRouter);
  app.route("/v1", waitlistRouter);
  app.route("/v1", fleetsRouter);
  // V3 hosting (docs/V3_CONTRACT.md §4). Registered before the Node-only legacy Akash deployRouter,
  // so these answer /v1/deployments and /v1/deployments/{id} on both runtimes.
  app.route("/v1", deploymentsRouter);
  app.route("/v1", nodesDeploymentsRouter);
  app.route("/v1", nodesStorageRouter);
  app.route("/v1", adminTemplatesRouter);
  app.route("/v1", adminNodesRouter);
  app.route("/v1", adminTrustRouter);
  app.route("/v1", adminOpsRouter);
  app.route("/v1", egressLogRouter);
  app.route("/v1", oauthRouter);

  app.get("/v1/doc", (c) =>
    c.json(
      app.getOpenAPIDocument({
        openapi: "3.0.0",
        info: {
          title: "Cloudana API",
          version: API_VERSION,
          description:
            "Open compute network with Proof of Useful Work, run by one orchestrator. Wallet sign-in issues a JWT; " +
            "all responses use `{status:\"success\",…}` or `{status:\"error\",error:{code,message}}`.",
        },
        servers: [{ url: new URL(c.req.url).origin, description: opts.runtime }],
      }),
    ),
  );
  app.get("/v1/swagger", swaggerUI({ url: "/v1/doc" }));

  return app;
}
