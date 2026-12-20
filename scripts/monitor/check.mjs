// Uptime check for the public network endpoint (GET /v1/network) and the regions that must have a node online.
// Pure logic lives in evaluate(); run() fetches and exits non-zero on any problem, so a scheduled GitHub Actions
// run turns red and GitHub emails the repository's watchers. No dependencies (Node 20+ fetch, node:test).
//
//   node scripts/monitor/check.mjs                     # API reachability and last settled epoch age
//   MONITOR_REGIONS=us-east node scripts/monitor/check.mjs   # also: at least one node online in us-east
//   MONITOR_MIN_NODES=2 ...                            # also: at least 2 nodes online network-wide
//   MONITOR_MAX_EPOCH_AGE_MIN=180 ...                  # last settled epoch may be up to 180 min old (default 120)
//   MONITOR_NODES=0xabc…,0xdef… ...                     # also: each of these nodes online (GET /v1/network/nodes)
//   MONITOR_HEALTH_URLS=https://relay.cloudana.io/health,https://keeper.example/health ...
//                                                      # also: each URL answers 2xx (relay, gateway, keeper, standby)

/** @returns {{ ok: boolean, problems: string[], summary: string }} */
export function evaluate(body, { regions = [], minNodes = 0, maxEpochAgeMin = 120, now = Date.now() } = {}) {
  const problems = [];
  if (!body || body.status !== "success" || typeof body.nodesOnline !== "number") {
    return { ok: false, problems: ["GET /v1/network did not return a success body"], summary: "API: bad response" };
  }
  if (body.nodesOnline < minNodes) problems.push(`${body.nodesOnline} nodes online network-wide, want at least ${minNodes}`);
  // The v2 settlement contract is live and the keeper posts an epoch every hour, so a missing or old timestamp
  // means payouts have stopped settling.
  const settledAt = body.lastSettledEpochAt;
  const epochAgeMin = typeof settledAt === "number" ? Math.floor((now - settledAt) / 60_000) : null;
  if (epochAgeMin === null) problems.push("GET /v1/network has no lastSettledEpochAt: no epoch has settled on-chain");
  else if (epochAgeMin > maxEpochAgeMin) problems.push(`last epoch settled ${epochAgeMin} min ago, want at most ${maxEpochAgeMin}`);
  const byId = new Map((Array.isArray(body.regions) ? body.regions : []).map((r) => [r.id, r]));
  for (const id of regions) {
    const r = byId.get(id);
    const online = r && typeof r.nodesOnline === "number" ? r.nodesOnline : 0;
    if (online < 1) problems.push(`no node online in ${id}`);
  }
  const summary = [
    `nodes online: ${body.nodesOnline} (${minNodes > 0 ? `minimum ${minNodes}` : "no node minimum configured"})`,
    `last epoch settled: ${epochAgeMin === null ? "never" : `${epochAgeMin} min ago`}`,
    ...regions.map((id) => `${id}: ${byId.get(id)?.nodesOnline ?? 0}`),
  ].join(", ");
  return { ok: problems.length === 0, problems, summary };
}

/** Problems for watched nodes, from GET /v1/network/nodes: each must be listed and online. */
export function evaluateNodes(body, watched) {
  const list = body && Array.isArray(body.nodes) ? body.nodes : null;
  if (!list) return ["GET /v1/network/nodes did not return a node list"];
  const byAddr = new Map(list.map((n) => [String(n.address).toLowerCase(), n]));
  return watched.flatMap((a) => {
    const n = byAddr.get(a.toLowerCase());
    if (!n) return [`node ${a} is not listed (unbound or suspended)`];
    return n.online ? [] : [`node ${a} offline, last heartbeat ${n.lastHeartbeatAgoS ?? "never"} s ago`];
  });
}

export function parseRegions(value) {
  return String(value ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Problems for extra health URLs: each must answer 2xx. Two tries per URL, `retryMs` apart, so one dropped request
 * is not an alert. All URLs are checked at once.
 */
export async function checkHealthUrls(urls, { fetchFn = fetch, retryMs = 20_000, timeoutMs = 15_000 } = {}) {
  const one = async (url) => {
    let why = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
        await res.text().catch(() => undefined);
        if (res.ok) return null;
        why = `HTTP ${res.status}`;
      } catch (err) {
        why = err instanceof Error ? err.message : String(err);
      }
      if (attempt < 2) await new Promise((r) => setTimeout(r, retryMs));
    }
    return `${url} unhealthy: ${why}`;
  };
  return (await Promise.all(urls.map(one))).filter(Boolean);
}

async function run() {
  const base = (process.env.MONITOR_API_URL || "https://api.cloudana.io").replace(/\/+$/, "");
  const regions = parseRegions(process.env.MONITOR_REGIONS);
  const minNodes = Number.parseInt(process.env.MONITOR_MIN_NODES || "0", 10) || 0;
  const maxEpochAgeMin = Number.parseInt(process.env.MONITOR_MAX_EPOCH_AGE_MIN || "120", 10) || 120;
  let body = null;
  let lastError = "";
  // Two tries, 20 s apart, so one dropped request is not an alert.
  for (let attempt = 1; attempt <= 2 && !body; attempt++) {
    try {
      const res = await fetch(`${base}/v1/network`, { signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" } });
      if (res.ok) body = await res.json();
      else lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (!body && attempt < 2) await new Promise((r) => setTimeout(r, 20_000));
  }
  const result = body ? evaluate(body, { regions, minNodes, maxEpochAgeMin }) : { ok: false, problems: [`API unreachable: ${lastError}`], summary: "API: down" };
  const watched = parseRegions(process.env.MONITOR_NODES);
  if (body && watched.length) {
    let nodes = null;
    try {
      const res = await fetch(`${base}/v1/network/nodes`, { signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" } });
      if (res.ok) nodes = await res.json();
    } catch {}
    const problems = evaluateNodes(nodes, watched);
    result.problems.push(...problems);
    result.ok = result.problems.length === 0;
    result.summary += `, watched nodes online: ${watched.length - problems.length}/${watched.length}`;
  }
  const healthUrls = parseRegions(process.env.MONITOR_HEALTH_URLS);
  if (healthUrls.length) {
    const problems = await checkHealthUrls(healthUrls);
    result.problems.push(...problems);
    result.ok = result.problems.length === 0;
    result.summary += `, health URLs ok: ${healthUrls.length - problems.length}/${healthUrls.length}`;
  }
  console.log(result.summary);
  for (const p of result.problems) console.log(`::error::${p}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result.ok ? "OK" : "PROBLEM"}: ${result.summary}\n${result.problems.map((p) => `- ${p}`).join("\n")}\n`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) await run();
