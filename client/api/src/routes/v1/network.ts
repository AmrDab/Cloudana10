/** GET /v1/network — live network numbers for the site. Public. */
import { createRoute, z } from "@hono/zod-openapi";
import { getD1 } from "../../lib/storage.js";
import { getEnv } from "../../config/env.js";
import { ok } from "../../lib/http.js";
import { epochOf, lastSettledEpochAt } from "../../services/ledger.service.js";
import { getPriceQuote } from "../../services/pricing.service.js";
import { BEATS_PER_HOUR, hourOf, uptimeByNode } from "../../services/node-stats.service.js";
import { signPublic } from "../../services/public-signing.service.js";
import { REGIONS, effectiveRegionSql } from "../../services/regions.js";
import { SignatureSchema } from "./ledger.js";
import { createRouter, json, responses } from "./_openapi.js";

export const networkRouter = createRouter();

const int = z.number().int();
const networkRoute = createRoute({
  method: "get",
  path: "/network",
  tags: ["Network"],
  responses: responses({
    200: json(
      z.object({
        status: z.literal("success"),
        nodesOnline: int,
        nodesBound: int,
        jobsQueued: int,
        jobsDone: int,
        certificates: int,
        mintedUcld: int,
        burnedUcld: int,
        verifiersToday: int,
        epoch: int,
        priceNcldPerTmac: int.openapi({ description: "Current quote converted to nano-CLD per tera-MAC at usdPerCld; locked until priceExpiresAt" }),
        priceExpiresAt: z.number(),
        baseFeeUcld: int,
        priceNusdPerTmac: int.openapi({ description: "Current quote in nano-dollars per tera-MAC (prices are quoted in USD, settled in CLD)" }),
        baseFeeUsd: z.number(),
        usdPerCld: z.number().openapi({ description: "Reference rate the quote converts at (testnet: a fixed $0.10)" }),
        prices: z
          .object({
            hostingUsdPerHour: z.number(),
            cpuUsdPerHour: z.number(),
            memUsdPerGbHour: z.number(),
            storageUsdPerGbHour: z.number(),
            volumeUsdPerGbHour: z.number(),
            gpuUsdPerHour: z.object({ standard: z.number(), large: z.number(), h100: z.number() }),
            interruptibleDiscount: z.number(),
          })
          .openapi({ description: "Hourly price table in US dollars (docs/PRICES_USD.md); a deployment's CLD price is fixed at create" }),
        lastSettledEpochAt: z.number().nullable(),
        deploymentsRunning: int,
        gpusOnline: int.openapi({ description: "GPUs in manifests of online, bound nodes that advertise the gpu capability" }),
        workstationsRunning: int,
        regions: z
          .array(
            z.object({
              id: z.string(),
              label: z.string(),
              nodesOnline: int,
              threadsFree: int.optional(),
              memFreeMb: int.optional(),
            }),
          )
          .openapi({
            description:
              "Regions with at least one bound node (docs/REGIONS.md), in list order; an id is what spec.placement.region takes. " +
              "threadsFree (threads − 1-min load) and memFreeMb sum the online nodes' last usage reports; absent when none reported.",
          }),
        endpoints: z
          .object({ api: z.array(z.string()), relay: z.array(z.string()) })
          .optional()
          .openapi({
            description:
              "Public API and relay URLs in order of preference (API_URLS, RELAY_URLS); nodes and clients fail over along them. " +
              "Absent when the operator publishes none.",
          }),
        signature: SignatureSchema,
      }),
      "Network stats",
    ),
  }),
});

const STATS_SQL = `SELECT
  (SELECT COUNT(*) FROM nodes WHERE last_seen >= ?1 AND state <> 'suspended') AS nodesOnline,
  (SELECT COUNT(*) FROM nodes WHERE payout IS NOT NULL) AS nodesBound,
  (SELECT COUNT(*) FROM work_jobs WHERE status IN ('queued','assigned')) AS jobsQueued,
  (SELECT COUNT(*) FROM work_jobs WHERE status = 'done') AS jobsDone,
  (SELECT COUNT(*) FROM work_jobs WHERE status = 'done' AND cert_z IS NOT NULL) AS certificates,
  (SELECT COALESCE(SUM(amount_ucld), 0) FROM reward_entries WHERE lane IN ('A','B','treasury') AND status != 'clawed') AS mintedUcld,
  (SELECT COALESCE(SUM(w.price_ucld), 0) FROM work_jobs w WHERE w.status = 'done'
     AND EXISTS (SELECT 1 FROM reward_entries r WHERE r.job_id = w.id AND r.status != 'clawed'))
    + (SELECT COALESCE(SUM(b.fee_ucld), 0) FROM deployment_bills b
         WHERE EXISTS (SELECT 1 FROM reward_entries r WHERE r.job_id = b.id AND r.status != 'clawed')) AS burnedUcld,
  (SELECT COUNT(DISTINCT session) FROM verify_verdicts WHERE created_at >= ?2) AS verifiersToday,
  (SELECT COUNT(*) FROM deployments WHERE status = 'running') AS deploymentsRunning,
  (SELECT COALESCE(SUM(json_array_length(json_extract(n.manifest_json, '$.gpus'))), 0) FROM nodes n
    WHERE n.last_seen >= ?1 AND n.payout IS NOT NULL AND n.manifest_json IS NOT NULL
      AND EXISTS (SELECT 1 FROM json_each(n.work_types) w WHERE w.value = 'gpu')) AS gpusOnline,
  (SELECT COUNT(*) FROM deployments WHERE status = 'running' AND workstation = 1) AS workstationsRunning`;

// Per region, over bound nodes: online ones (as nodesOnline above), and the free capacity their usage reports show.
// A report counts while its node is online and it is within USAGE_FRESH_SECONDS (?2). SUM over no reports is NULL, so
// a region without any leaves the field out.
const ONLINE = "(n.last_seen >= ?1 AND n.state <> 'suspended')";
const REPORTED = `${ONLINE} AND n.usage_at >= ?2`;
/**
 * The agent reports usage once a minute, on the heartbeat after it was collected (node-agent USAGE_MS), so a report can
 * be ~75 s old: longer than the online window (45 s off mainnet). Two reports' worth keeps it from blinking out between them.
 */
const USAGE_FRESH_SECONDS = 150;
const REGIONS_SQL = `SELECT ${effectiveRegionSql("n")} AS region,
  SUM(${ONLINE}) AS nodesOnline,
  SUM(CASE WHEN ${REPORTED} AND json_extract(n.usage_json, '$.threads') IS NOT NULL AND json_extract(n.usage_json, '$.load1') IS NOT NULL
    THEN MAX(0, json_extract(n.usage_json, '$.threads') - json_extract(n.usage_json, '$.load1')) END) AS threadsFree,
  SUM(CASE WHEN ${REPORTED} AND json_extract(n.usage_json, '$.memTotalMb') IS NOT NULL AND json_extract(n.usage_json, '$.memUsedMb') IS NOT NULL
    THEN MAX(0, json_extract(n.usage_json, '$.memTotalMb') - json_extract(n.usage_json, '$.memUsedMb')) END) AS memFreeMb
FROM nodes n WHERE n.payout IS NOT NULL GROUP BY 1`;

type RegionRow = { region: string | null; nodesOnline: number; threadsFree: number | null; memFreeMb: number | null };
/** The regions with bound nodes, in REGIONS order (rows for a region not on the list are dropped). */
const regionsOf = (rows: RegionRow[]) =>
  REGIONS.flatMap(({ id, label }) => {
    const r = rows.find((x) => x.region === id);
    if (!r) return [];
    return [{
      id,
      label,
      nodesOnline: r.nodesOnline ?? 0,
      ...(r.threadsFree !== null && { threadsFree: Math.floor(r.threadsFree) }),
      ...(r.memFreeMb !== null && { memFreeMb: Math.floor(r.memFreeMb) }),
    }];
  });

networkRouter.openapi(networkRoute, async (c) => {
  const env = getEnv();
  const now = Date.now();
  const [row, quote, settledAt, regionRows] = await Promise.all([
    getD1().prepare(STATS_SQL).bind(now - env.NODE_ACTIVE_SECONDS * 1000, now - 86_400_000).first<Record<string, number>>(),
    getPriceQuote(now),
    lastSettledEpochAt(),
    getD1()
      .prepare(REGIONS_SQL)
      .bind(now - env.NODE_ACTIVE_SECONDS * 1000, now - Math.max(env.NODE_ACTIVE_SECONDS, USAGE_FRESH_SECONDS) * 1000)
      .all<RegionRow>(),
  ]);
  const stats = {
    nodesOnline: row?.nodesOnline ?? 0,
    nodesBound: row?.nodesBound ?? 0,
    jobsQueued: row?.jobsQueued ?? 0,
    jobsDone: row?.jobsDone ?? 0,
    certificates: row?.certificates ?? 0,
    mintedUcld: row?.mintedUcld ?? 0,
    burnedUcld: row?.burnedUcld ?? 0,
    verifiersToday: row?.verifiersToday ?? 0,
    epoch: epochOf(now),
    priceNcldPerTmac: quote.priceNcldPerTmac,
    priceExpiresAt: quote.expiresAt,
    baseFeeUcld: quote.baseFeeUcld,
    priceNusdPerTmac: quote.priceNusdPerTmac,
    baseFeeUsd: quote.baseFeeUsd,
    usdPerCld: quote.usdPerCld,
    prices: {
      hostingUsdPerHour: env.PRICE_HOSTING_USD_PER_HOUR,
      cpuUsdPerHour: env.PRICE_CPU_USD_PER_HOUR,
      memUsdPerGbHour: env.PRICE_MEM_USD_PER_GB_HOUR,
      storageUsdPerGbHour: env.PRICE_STORAGE_USD_PER_GB_HOUR,
      volumeUsdPerGbHour: env.PRICE_VOLUME_USD_PER_GB_HOUR,
      gpuUsdPerHour: { standard: env.PRICE_GPU_STANDARD_USD_PER_HOUR, large: env.PRICE_GPU_LARGE_USD_PER_HOUR, h100: env.PRICE_GPU_H100_USD_PER_HOUR },
      interruptibleDiscount: env.INTERRUPTIBLE_DISCOUNT,
    },
    lastSettledEpochAt: settledAt,
    deploymentsRunning: row?.deploymentsRunning ?? 0,
    gpusOnline: row?.gpusOnline ?? 0,
    workstationsRunning: row?.workstationsRunning ?? 0,
    regions: regionsOf(regionRows.results ?? []),
    // Signed with the rest, so a node can trust endpoints it learns from a mirror.
    ...((env.API_URLS || env.RELAY_URLS) && { endpoints: { api: env.API_URLS ?? [], relay: env.RELAY_URLS ?? [] } }),
  };
  // Signed so mirrors and dashboards can prove what the orchestrator claimed at signedAt.
  return ok(c, { ...stats, signature: await signPublic(stats, now) });
});

const HEARTBEAT_HOURS = 24;
const share = z.number().nullable();
const nodesRoute = createRoute({
  method: "get",
  path: "/network/nodes",
  tags: ["Network"],
  description:
    "Live heartbeat of every bound, non-suspended node: online now, seconds since its last heartbeat (agents beat every 15 s), " +
    `uptime shares, and the share of expected beats in each of the last ${HEARTBEAT_HOURS} hours (oldest first). ` +
    "No payout wallet, IP, agent version or tenant data. Signed like /network.",
  responses: responses({
    200: json(
      z.object({
        status: z.literal("success"),
        nodes: z.array(
          z.object({
            address: z.string(),
            region: z.string().nullable(),
            verified: z.boolean().openapi({ description: "In a verified fleet (docs/TRUST_TIERS.md)" }),
            online: z.boolean(),
            lastHeartbeatAgoS: int.nullable(),
            uptime: z.object({ h24: share, d7: share, d30: share }),
            hours: z.array(z.number()),
          }),
        ),
        signature: SignatureSchema,
      }),
      "Node heartbeats",
    ),
  }),
});

networkRouter.openapi(nodesRoute, async (c) => {
  const now = Date.now();
  const cur = hourOf(now);
  const db = getD1();
  const [rows, beats, uptime] = await Promise.all([
    db
      .prepare(
        `SELECT n.address, ${effectiveRegionSql("n")} AS region, (f.verified_at IS NOT NULL) AS verified, n.last_seen ` +
          "FROM nodes n LEFT JOIN fleets f ON f.id = n.fleet_id " +
          "WHERE n.payout IS NOT NULL AND n.state <> 'suspended' ORDER BY n.last_seen DESC",
      )
      .all<{ address: string; region: string | null; verified: number; last_seen: number | null }>(),
    db
      .prepare("SELECT u.address, u.hour, u.beats FROM node_uptime u JOIN nodes n ON n.address = u.address WHERE n.payout IS NOT NULL AND u.hour > ?")
      .bind(cur - HEARTBEAT_HOURS)
      .all<{ address: string; hour: number; beats: number }>(),
    uptimeByNode(null, now),
  ]);
  const cutoff = now - getEnv().NODE_ACTIVE_SECONDS * 1000;
  const nodes = (rows.results ?? []).map((n) => {
    const mine = (beats.results ?? []).filter((b) => b.address === n.address);
    return {
      address: n.address,
      region: n.region,
      verified: n.verified === 1,
      online: (n.last_seen ?? 0) >= cutoff,
      lastHeartbeatAgoS: n.last_seen ? Math.max(0, Math.round((now - n.last_seen) / 1000)) : null,
      uptime: uptime.get(n.address) ?? { h24: null, d7: null, d30: null },
      // The current hour counts pro rata, so a fully live node reads ~1 in every cell.
      hours: Array.from({ length: HEARTBEAT_HOURS }, (_, i) => {
        const hour = cur - HEARTBEAT_HOURS + 1 + i;
        const expected = hour === cur ? ((now % 3_600_000) / 3_600_000) * BEATS_PER_HOUR : BEATS_PER_HOUR;
        const got = mine.find((b) => b.hour === hour)?.beats ?? 0;
        return expected > 0 ? Math.round(Math.min(1, got / expected) * 100) / 100 : 0;
      }),
    };
  });
  c.header("Cache-Control", "public, max-age=30");
  return ok(c, { nodes, signature: await signPublic({ nodes }, now) });
});

const RECENT_LIMIT = 12;
const recentRoute = createRoute({
  method: "get",
  path: "/network/recent",
  tags: ["Network"],
  description: `The last ${RECENT_LIMIT} verified public jobs, newest first. No owner or payer information.`,
  responses: responses(
    {
      200: json(
        z.object({
          status: z.literal("success"),
          jobs: z.array(
            z.object({
              id: z.string(),
              n: int,
              workType: z.string(),
              node: z.string().nullable(),
              z: z.string().nullable(),
              priceUcld: int,
              finishedAt: z.number(),
            }),
          ),
        }),
        "Recent jobs",
      ),
    },
    429,
  ),
});

networkRouter.openapi(recentRoute, async (c) => {
  const rows = await getD1()
    .prepare(
      "SELECT id, n, work_type, node, cert_z, price_ucld, completed_at FROM work_jobs " +
        "WHERE status = 'done' AND public = 1 ORDER BY completed_at DESC LIMIT ?",
    )
    .bind(RECENT_LIMIT)
    .all<{ id: string; n: number; work_type: string; node: string | null; cert_z: string | null; price_ucld: number; completed_at: number }>();
  return ok(c, {
    jobs: (rows.results ?? []).map((r) => ({
      id: r.id,
      n: r.n,
      workType: r.work_type,
      node: r.node,
      z: r.cert_z,
      priceUcld: r.price_ucld,
      finishedAt: r.completed_at,
    })),
  });
});
