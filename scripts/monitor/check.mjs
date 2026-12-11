// Uptime check for the public network endpoint (GET /v1/network) and the regions that must have a node online.
// Pure logic lives in evaluate(); run() fetches and exits non-zero on any problem, so a scheduled GitHub Actions
// run turns red and GitHub emails the repository's watchers. No dependencies (Node 20+ fetch, node:test).
//
//   node scripts/monitor/check.mjs                     # API reachability only
//   MONITOR_REGIONS=us-east node scripts/monitor/check.mjs   # also: at least one node online in us-east
//   MONITOR_MIN_NODES=2 ...                            # also: at least 2 nodes online network-wide

/** @returns {{ ok: boolean, problems: string[], summary: string }} */
export function evaluate(body, { regions = [], minNodes = 0 } = {}) {
  const problems = [];
  if (!body || body.status !== "success" || typeof body.nodesOnline !== "number") {
    return { ok: false, problems: ["GET /v1/network did not return a success body"], summary: "API: bad response" };
  }
  if (body.nodesOnline < minNodes) problems.push(`${body.nodesOnline} nodes online network-wide, want at least ${minNodes}`);
  const byId = new Map((Array.isArray(body.regions) ? body.regions : []).map((r) => [r.id, r]));
  for (const id of regions) {
    const r = byId.get(id);
    const online = r && typeof r.nodesOnline === "number" ? r.nodesOnline : 0;
    if (online < 1) problems.push(`no node online in ${id}`);
  }
  const summary = [
    `nodes online: ${body.nodesOnline}`,
    ...regions.map((id) => `${id}: ${byId.get(id)?.nodesOnline ?? 0}`),
  ].join(", ");
  return { ok: problems.length === 0, problems, summary };
}

export function parseRegions(value) {
  return String(value ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function run() {
  const base = (process.env.MONITOR_API_URL || "https://api.cloudana.io").replace(/\/+$/, "");
  const regions = parseRegions(process.env.MONITOR_REGIONS);
  const minNodes = Number.parseInt(process.env.MONITOR_MIN_NODES || "0", 10) || 0;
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
  const result = body ? evaluate(body, { regions, minNodes }) : { ok: false, problems: [`API unreachable: ${lastError}`], summary: "API: down" };
  console.log(result.summary);
  for (const p of result.problems) console.log(`::error::${p}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result.ok ? "OK" : "PROBLEM"}: ${result.summary}\n${result.problems.map((p) => `- ${p}`).join("\n")}\n`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) await run();
