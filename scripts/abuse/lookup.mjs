#!/usr/bin/env node
// Abuse desk, step 1 (docs/ABUSE.md): find what an abuse report is about. Read-only: it only runs SELECTs on the
// production D1 through wrangler (you must be logged in to the Cloudflare account: `npx wrangler login`).
//
//   node scripts/abuse/lookup.mjs <url | host | deployment id>
//       e.g. https://3e74ea69-f576-4317-8686-3c5f34b560f4.cloudana.run/phish.html
//   node scripts/abuse/lookup.mjs --node <node address> --at <ISO time, e.g. 2026-12-10T14:05:00Z>
//       which tenant deployments were running on that node then (for reports about the node's IP address)
//
// It prints the deployment(s), the owner wallet, the node and the latest events. Nothing is changed; stopping a
// deployment is scripts/abuse/stop.mjs.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../client/api");
const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const ADDR = /^0x[0-9a-fA-F]{40}$/;

function usage(msg) {
  if (msg) console.error(msg);
  console.error("usage: lookup.mjs <url | host | deployment id>\n       lookup.mjs --node <0x… node address> --at <ISO time>");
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

const argv = process.argv.slice(2);
if (argv[0] === "--node") {
  const node = (argv[1] ?? "").toLowerCase();
  const at = Date.parse(argv[argv.indexOf("--at") + 1] ?? "");
  if (!ADDR.test(node) || argv.indexOf("--at") < 0 || Number.isNaN(at)) usage("--node needs a 0x address and --at an ISO time");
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
