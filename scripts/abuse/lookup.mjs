#!/usr/bin/env node
// Abuse desk, step 1 (docs/ABUSE.md): find what an abuse report is about. Read-only: it only runs SELECTs on the
// production D1 through wrangler (you must be logged in to the Cloudflare account: `npx wrangler login`).
//
//   node scripts/abuse/lookup.mjs <url | host | deployment id>
//       e.g. https://3e74ea69-f576-4317-8686-3c5f34b560f4.cloudana.run/phish.html
//   node scripts/abuse/lookup.mjs --node <node address> --at <ISO time, e.g. 2026-12-10T14:05:00Z>
//       which tenant deployments were running on that node then (for reports about the node's IP address)
//   CLOUDANA_INTERNAL_KEY=… node scripts/abuse/lookup.mjs --node <address> --at <ISO time> --dst <ip>[:port]
//       which deployment on that node connected to that destination within 5 minutes of that time: the node answers
//       from its egress log (agent ≥ 1.15.0; POST /v1/admin/nodes/{address}/egress-query). Without the key (the API's
//       INTERNAL_API_KEY, read from the environment only and never printed) it lists every deployment running then.
//
// It prints the deployment(s), the owner wallet, the node and the latest events. Nothing is changed (an egress query
// only reads the node's log); stopping a deployment is scripts/abuse/stop.mjs.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/api");
const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const ADDR = /^0x[0-9a-fA-F]{40}$/;

function usage(msg) {
  if (msg) console.error(msg);
  console.error("usage: lookup.mjs <url | host | deployment id>\n       lookup.mjs --node <0x… node address> --at <ISO time> [--dst <ip>[:port]]");
  process.exit(2);
}

/** One read-only query through wrangler; values are validated before they are put in the SQL. */
function query(sql) {
  const local = process.env.WRANGLER_JS ?? path.join(process.env.LOCALAPPDATA ?? "", "npm-cache/_npx/32026684e21afda6/node_modules/wrangler/bin/wrangler.js");
  const args = ["d1", "execute", "cloudana-db", "--remote", "--json", "--command", sql];
  const r = existsSync(local)
    ? spawnSync(process.execPath, [local, ...args], { cwd: API_DIR, encoding: "utf8" })
    : spawnSync("npx", ["wrangler", ...args], { cwd: API_DIR, encoding: "utf8", shell: process.platform === "win32" });
  const out = r.stdout ?? "";
  const start = out.indexOf("[\n");
  if (r.status !== 0 || start < 0) {
    console.error((r.stderr || out).trim().split("\n").slice(-5).join("\n"));
    process.exit(1);
  }
  return JSON.parse(out.slice(start))[0].results;
}

const when = (ms) => (ms ? new Date(ms).toISOString().replace(".000", "") : "—");

function show(id) {
  const [d] = query(
    "SELECT id, owner, name, kind, workstation, template_id, status, status_reason, node, created_at, started_at, stopped_at, " +
      `json_extract(spec_json, '$.image') AS image FROM deployments WHERE id = '${id}'`,
  );
  if (!d) return console.log(`${id}: no such deployment`);
  const [s] = query(`SELECT reason, suspended_at FROM account_suspensions WHERE address = '${d.owner}'`);
  console.log(`\nDeployment ${d.id}  (${d.workstation ? "machine/workstation" : d.kind}${d.template_id ? `, ${d.template_id}` : ""})`);
  console.log(`  status   ${d.status}${d.status_reason ? ` — ${d.status_reason}` : ""}`);
  console.log(`  owner    ${d.owner}${s ? `  [SUSPENDED ${when(s.suspended_at)}: ${s.reason}]` : ""}`);
  console.log(`  node     ${d.node ?? "—"}`);
  console.log(`  image    ${d.image ?? "—"}   name ${JSON.stringify(d.name)}`);
  console.log(`  created  ${when(d.created_at)}  started ${when(d.started_at)}  stopped ${when(d.stopped_at)}`);
  const others = query(`SELECT id, status FROM deployments WHERE owner = '${d.owner}' AND id <> '${id}' AND status IN ('queued','assigned','running','unreachable')`);
  if (others.length) console.log(`  owner's other live deployments: ${others.map((o) => `${o.id} (${o.status})`).join(", ")}`);
  for (const e of query(`SELECT at, level, message FROM deployment_events WHERE deployment_id = '${id}' ORDER BY at DESC LIMIT 8`)) {
    console.log(`    ${when(e.at)}  ${e.level.padEnd(5)} ${e.message}`);
  }
}

/** "1.2.3.4", "1.2.3.4:25", "2001:db8::1" or "[2001:db8::1]:443" → { ip, port? }; null when it is none of those. */
function parseDst(s) {
  const m = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(s) ?? (isIP(s) ? [s, s] : /^([^:]+):(\d{1,5})$/.exec(s));
  if (!m || !isIP(m[1]) || (m[2] !== undefined && Number(m[2]) > 65535)) return null;
  return { ip: m[1].toLowerCase(), ...(m[2] !== undefined && { port: Number(m[2]) }) };
}

/** Exact attribution: ask the node's egress log (window at ± 5 min) and wait for its answer. null = no answer. */
async function egressLookup(node, at, dst, key) {
  const API = process.env.CLOUDANA_API ?? "https://api.cloudana.io";
  const headers = { "content-type": "application/json", "x-internal-key": key };
  const res = await fetch(`${API}/v1/admin/nodes/${node}/egress-query`, {
    method: "POST",
    headers,
    body: JSON.stringify({ from: at - 5 * 60_000, to: at + 5 * 60_000, dst: dst.ip, ...(dst.port !== undefined && { dport: dst.port }) }),
  });
  const created = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.log(`egress query refused (${res.status}): ${created?.error?.message ?? "no message"}`);
    return null;
  }
  process.stdout.write(`egress query ${created.id}: waiting for the node's answer (its next heartbeats, up to 10 min) `);
  for (;;) {
    await new Promise((r) => setTimeout(r, 5_000));
    const q = await (await fetch(`${API}/v1/admin/egress-queries/${created.id}`, { headers })).json().catch(() => ({}));
    if (q.state === "pending") {
      process.stdout.write(".");
      continue;
    }
    console.log("");
    if (q.state !== "answered") {
      console.log(`no answer (${q.state ?? q?.error?.message ?? "unknown"}): the node was offline or failed`);
      return null;
    }
    return q;
  }
}

const argv = process.argv.slice(2);
if (argv[0] === "--node") {
  const node = (argv[1] ?? "").toLowerCase();
  const at = Date.parse(argv[argv.indexOf("--at") + 1] ?? "");
  if (!ADDR.test(node) || argv.indexOf("--at") < 0 || Number.isNaN(at)) usage("--node needs a 0x address and --at an ISO time");
  const dst = argv.includes("--dst") ? parseDst(argv[argv.indexOf("--dst") + 1] ?? "") : undefined;
  if (dst === null) usage("--dst needs an IP address, optionally with :port (IPv6 as [addr]:port)");
  const key = process.env.CLOUDANA_INTERNAL_KEY;
  if (dst && key) {
    const target = `${dst.ip}${dst.port !== undefined ? ` port ${dst.port}` : ""}`;
    const q = await egressLookup(node, at, dst, key);
    if (q) {
      // The node's attributions are its claim; `verified` = Cloudana's records put that deployment on this node then.
      const NONE = "(a container that is not a deployment)";
      const groups = { verified: new Map(), unverified: new Map() };
      for (const m of q.matches) {
        const byDep = m.verified ? groups.verified : groups.unverified;
        const k = m.dep ?? NONE;
        const e = byDep.get(k) ?? { n: 0, first: m.t, last: m.t, ports: new Set() };
        e.n++;
        e.first = Math.min(e.first, m.t);
        e.last = Math.max(e.last, m.t);
        e.ports.add(`${m.proto}/${m.dport}`);
        byDep.set(k, e);
      }
      const line = ([dep, e]) => console.log(`  ${dep}: ${e.n} connection(s), ${when(e.first)} – ${when(e.last)}, ${[...e.ports].join(", ")}`);
      console.log(`Connections from ${node} to ${target} between ${when(q.from)} and ${when(q.to)}${q.truncated ? " (first 500 connections only)" : ""}:`);
      console.log(`VERIFIED: the deployment ran on this node then by Cloudana's records (actionable): ${groups.verified.size || "none"}`);
      [...groups.verified].forEach(line);
      if (groups.unverified.size) {
        console.log("UNVERIFIED: the node's claim only, not matched by Cloudana's records (not actionable alone; a re-placed or resumed deployment's earlier run also shows here, check its events):");
        [...groups.unverified].forEach(line);
      }
      for (const dep of groups.verified.keys()) show(dep);
    } else console.log("No answer from the node's egress log.");
    // Always: what Cloudana's records say ran on the node in the same window.
    const from = at - 5 * 60_000;
    const to = at + 5 * 60_000;
    const rows = query(
      `SELECT id, owner, status, started_at, stopped_at FROM deployments WHERE node = '${node}' AND started_at IS NOT NULL ` +
        `AND started_at <= ${to} AND (stopped_at IS NULL OR stopped_at >= ${from}) ORDER BY started_at`,
    );
    console.log(`\n${rows.length} deployment(s) running on ${node} between ${when(from)} and ${when(to)} by Cloudana's records:`);
    for (const r of rows) console.log(`  ${r.id}  ${r.status.padEnd(11)} owner ${r.owner}  started ${when(r.started_at)}  stopped ${when(r.stopped_at)}`);
    process.exit(0);
  } else if (dst) {
    console.log("CLOUDANA_INTERNAL_KEY is not set: listing every deployment running then. With the key, the node's egress log names the exact deployment.");
  }
  // Running then: started before `at` and not stopped before it.
  const rows = query(
    `SELECT id FROM deployments WHERE node = '${node}' AND started_at IS NOT NULL AND started_at <= ${at} ` +
      `AND (stopped_at IS NULL OR stopped_at >= ${at}) ORDER BY started_at`,
  );
  console.log(`${rows.length} deployment(s) running on ${node} at ${when(at)}`);
  for (const r of rows) show(r.id);
} else {
  const m = UUID.exec(argv[0] ?? "");
  if (!m) usage("no deployment id found in that argument (a <id>.cloudana.run URL or the id itself)");
  show(m[1].toLowerCase());
}
