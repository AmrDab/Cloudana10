/**
 * Operator switches (X-Internal-Key, never a user session):
 *
 * POST /v1/admin/maintenance {on}  — read-only mode for a cutover (lib/maintenance.ts); GET /health reports it.
 * POST /v1/admin/rekey             — KEK rotation: every value sealed under STORAGE_KEK_OLD is moved to STORAGE_KEK
 *                                    (webhook secrets, pending storage copies' roots). Idempotent; run it until nothing
 *                                    is left over, then unset STORAGE_KEK_OLD.
 */
import { createRoute, z } from "@hono/zod-openapi";
import { fail, ok } from "../../lib/http.js";
import { setMaintenance } from "../../lib/maintenance.js";
import { masterKey, rekeyPendingCopies } from "../../services/storage.service.js";
import { rekeyWebhookSecrets } from "../../services/webhooks.service.js";
import { requireInternalKey } from "./admin-epochs.js";
import { createRouter, json, responses } from "./_openapi.js";

export const adminOpsRouter = createRouter();
const TAGS = ["Admin"];
const int = z.number().int();

const maintenanceRoute = createRoute({
  method: "post",
  path: "/admin/maintenance",
  tags: TAGS,
  description:
    "Maintenance mode on or off. While on, every non-GET/HEAD request except admin routes and node heartbeats answers 503 " +
    "maintenance, the keeper's epochs close/posted/settled are refused and the cron runs no job. Each API isolate sees a " +
    "change within 5 s; wait about 60 s (one cron pass) before a final export.",
  middleware: [requireInternalKey] as const,
  request: { body: { required: true, content: { "application/json": { schema: z.object({ on: z.boolean() }) } } } },
  responses: responses({ 200: json(z.object({ status: z.literal("success"), maintenance: z.boolean() }), "Stored") }, 400, 401, 503),
});

adminOpsRouter.openapi(maintenanceRoute, async (c) => {
  const { on } = c.req.valid("json");
  await setMaintenance(on);
  return ok(c, { maintenance: on });
});

const Counts = z.object({ current: int, rekeyed: int, unopenable: int });
const rekeyRoute = createRoute({
  method: "post",
  path: "/admin/rekey",
  tags: TAGS,
  description:
    "Moves every KEK-sealed value to STORAGE_KEK: webhook secrets sealed under STORAGE_KEK_OLD are sealed again, and pending " +
    "storage copies never downloaded get their root under the new key (copies downloaded but not yet held are counted " +
    "inFlight; run again later). Idempotent. 503 not_configured without STORAGE_KEK. On large tables run it on the Node " +
    "API (a Worker request has a subrequest limit).",
  middleware: [requireInternalKey] as const,
  responses: responses(
    {
      200: json(
        z.object({ status: z.literal("success"), webhooks: Counts, storageCopies: Counts.extend({ inFlight: int }) }),
        "Counts per kind; nothing left when every unopenable and inFlight is 0",
      ),
    },
    401,
    503,
  ),
});

adminOpsRouter.openapi(rekeyRoute, async (c) => {
  if (!(await masterKey())) return fail(c, "not_configured", "STORAGE_KEK is not set");
  const webhooks = await rekeyWebhookSecrets();
  const storageCopies = await rekeyPendingCopies();
  return ok(c, { webhooks, storageCopies });
});
