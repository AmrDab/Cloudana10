#!/usr/bin/env node
// Testnet invite list: invited wallets skip the per-IP and per-ASN caps of POST /v1/dev/credits (still once per wallet
// per day), so a beta group on one office network or ISP can all claim test credits. Edits the production D1 through
// wrangler (you must be logged in to the Cloudflare account: `npx wrangler login`). No secrets are read or printed.
//
//   node scripts/testnet-invites.mjs add <0x… wallet> [note]
//   node scripts/testnet-invites.mjs remove <0x… wallet>
//   node scripts/testnet-invites.mjs list
//
// The note may hold letters, digits, spaces and . _ @ - (at most 80 characters).
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../client/api");
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const NOTE = /^[A-Za-z0-9 ._@-]{0,80}$/;

function usage(msg) {
  if (msg) console.error(msg);
  console.error("usage: testnet-invites.mjs add <0x… wallet> [note] | remove <0x… wallet> | list");
  process.exit(2);
}

/** wrangler.js: WRANGLER_JS, else a copy in the npx cache (run `npx wrangler --version` once to put one there). */
function wranglerJs() {
  if (process.env.WRANGLER_JS) return process.env.WRANGLER_JS;
  const npx = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "npm-cache", "_npx") : path.join(os.homedir(), ".npm", "_npx");
  for (const dir of existsSync(npx) ? readdirSync(npx) : []) {
    const js = path.join(npx, dir, "node_modules", "wrangler", "bin", "wrangler.js");
    if (existsSync(js)) return js;
  }
  return null;
}

/** One statement on the production D1. Every value in `sql` was validated above; no shell is involved. */
function execute(sql) {
  const args = ["d1", "execute", "cloudana-db", "--remote", "--json", "--command", sql];
  const js = wranglerJs();
  const r = js
    ? spawnSync(process.execPath, [js, ...args], { cwd: API_DIR, encoding: "utf8" })
    : process.platform === "win32"
      ? usage("wrangler not found: run `npx wrangler --version` once, or set WRANGLER_JS to wrangler/bin/wrangler.js")
      : spawnSync("npx", ["wrangler", ...args], { cwd: API_DIR, encoding: "utf8" });
  const out = r.stdout ?? "";
  const start = out.indexOf("[\n");
  if (r.status !== 0 || start < 0) {
    console.error((r.stderr || out).trim().split("\n").slice(-5).join("\n"));
    process.exit(1);
  }
  return JSON.parse(out.slice(start))[0];
}

const [cmd, wallet, ...rest] = process.argv.slice(2);
const w = wallet?.toLowerCase();

if (cmd === "add") {
  if (!ADDR.test(wallet ?? "")) usage("the wallet must be 0x followed by 40 hex digits");
  const note = rest.join(" ").trim();
  if (!NOTE.test(note)) usage("the note may hold only letters, digits, spaces and . _ @ - (at most 80 characters)");
  execute(
    `INSERT INTO testnet_invites (wallet, note, added_at) VALUES ('${w}', ${note ? `'${note}'` : "NULL"}, ${Date.now()}) ` +
      "ON CONFLICT(wallet) DO UPDATE SET note = excluded.note",
  );
  console.log(`invited ${w}${note ? ` (${note})` : ""}`);
} else if (cmd === "remove") {
  if (!ADDR.test(wallet ?? "") || rest.length) usage("the wallet must be 0x followed by 40 hex digits");
  const r = execute(`DELETE FROM testnet_invites WHERE wallet = '${w}'`);
  console.log(r.meta?.changes ? `removed ${w}` : `${w} was not on the list`);
} else if (cmd === "list") {
  if (wallet) usage();
  const rows = execute("SELECT wallet, note, added_at FROM testnet_invites ORDER BY added_at").results;
  for (const r of rows) console.log(`${r.wallet}  ${new Date(r.added_at).toISOString().slice(0, 10)}  ${r.note ?? ""}`);
  console.log(`${rows.length} invited wallet(s)`);
} else {
  usage();
}
