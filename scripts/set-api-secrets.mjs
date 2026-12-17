// Runbook step 2: sets the API's three owner secrets (INSTRUCTION_SIGNING_KEY, JWT_SECRET, STORAGE_KEK) on cloudana-api.
// Each value is generated here and handed straight to wrangler â€” never printed, never typed, never pasted.
//
//   node scripts/set-api-secrets.mjs                  the ones not set yet (an existing secret is never replaced)
//   node scripts/set-api-secrets.mjs STORAGE_KEK      just the ones named, if not set yet
//   node scripts/set-api-secrets.mjs --rotate JWT_SECRET   replace an existing one â€” read docs/OWNER_RUNBOOK.md step 2
//                                                     first: a new INSTRUCTION_SIGNING_KEY cuts off every pinned node,
//                                                     a new STORAGE_KEK makes stored copies unverifiable
//   DRY_RUN=1 node scripts/set-api-secrets.mjs        shows what would be sent (lengths only), changes nothing
//   node scripts/set-api-secrets.mjs --from-file <path> [--rotate] [NAME…]
//                                                     the values in a KEY=VALUE file instead of new ones (self-hosting:
//                                                     scripts/selfhost/gen-secrets.mjs wrote it), so the Worker and the
//                                                     servers share them; also takes RELAY_TICKET_SECRET and
//                                                     INTERNAL_API_KEY. Values are piped, never printed; the same
//                                                     already-set and --rotate rules apply.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { parseEnvFile } from "./selfhost/env-file.mjs";

const SECRETS = {
  INSTRUCTION_SIGNING_KEY: () => "0x" + randomBytes(32).toString("hex"), // 66 chars
  JWT_SECRET: () => randomBytes(48).toString("hex"), // 96 chars
  STORAGE_KEK: () => randomBytes(32).toString("base64"), // 44 chars
};

const apiDir = fileURLToPath(new URL("../client/api/", import.meta.url));
const cached = path.join(process.env.LOCALAPPDATA ?? "", "npm-cache", "_npx", "32026684e21afda6", "node_modules", "wrangler", "bin", "wrangler.js");
const wrangler = existsSync(cached)
  ? { cmd: process.execPath, args: [cached] }
  : { cmd: process.platform === "win32" ? "npx.cmd" : "npx", args: ["wrangler"] };

const args = process.argv.slice(2);
const fileAt = args.indexOf("--from-file");
const filePath = fileAt >= 0 ? args[fileAt + 1] : null;
if (fileAt >= 0 && (!filePath || filePath.startsWith("--"))) {
  console.error("--from-file needs a path, e.g. --from-file /etc/cloudana/secrets.env");
  process.exit(1);
}
// From a file: its values (only these names; anything else in it is not an API Worker secret and is skipped by name).
const FILE_NAMES = [...Object.keys(SECRETS), "RELAY_TICKET_SECRET", "INTERNAL_API_KEY"];
let fromFile = null;
if (filePath) {
  try {
    fromFile = parseEnvFile(readFileSync(filePath, "utf8"));
  } catch (err) {
    console.error(`${filePath}: ${err.message}`);
    process.exit(1);
  }
  for (const n of fromFile.keys()) if (!FILE_NAMES.includes(n)) console.log(`${n} (in the file) is not an API secret — skipped.`);
  for (const [n, v] of fromFile) if (FILE_NAMES.includes(n) && !v) {
    console.error(`${n} is empty in ${filePath}`);
    process.exit(1);
  }
}
const known = fromFile ? FILE_NAMES.filter((n) => fromFile.has(n)) : Object.keys(SECRETS);

const rotate = args.includes("--rotate");
const asked = args.filter((a, i) => a !== "--rotate" && a !== "--from-file" && !(fileAt >= 0 && i === fileAt + 1));
if (rotate && asked.length === 0) {
  console.error("--rotate needs the secret name(s) to replace, e.g. --rotate JWT_SECRET");
  process.exit(1);
}
const unknown = asked.filter((n) => !known.includes(n));
if (unknown.length) {
  console.error(`Unknown secret(s): ${unknown.join(", ")}. Known${fromFile ? " (in the file)" : ""}: ${known.join(", ")}`);
  process.exit(1);
}
const names = asked.length ? asked : known;

/** Names already set on cloudana-api (wrangler prints a JSON list). */
function existing() {
  const out = execFileSync(wrangler.cmd, [...wrangler.args, "secret", "list"], {
    cwd: apiDir,
    shell: wrangler.cmd.endsWith(".cmd"),
    stdio: ["ignore", "pipe", "inherit"],
  }).toString();
  return new Set(JSON.parse(out.slice(out.indexOf("["))).map((s) => s.name));
}
const already = existing();

for (const name of names) {
  if (already.has(name) && !rotate) {
    console.log(`${name} is already set â€” left as it is. (To replace it on purpose: --rotate ${name}; read the runbook first.)`);
    continue;
  }
  const value = fromFile ? fromFile.get(name) : SECRETS[name]();
  if (process.env.DRY_RUN) {
    console.log(`[dry run] ${name}: would send ${value.length} characters to wrangler`);
    continue;
  }
  console.log(`\nSetting ${name}â€¦`);
  execFileSync(wrangler.cmd, [...wrangler.args, "secret", "put", name], {
    cwd: apiDir,
    input: value,
    stdio: ["pipe", "inherit", "inherit"],
    shell: wrangler.cmd.endsWith(".cmd"),
  });
}

if (!process.env.DRY_RUN && !fromFile && names.includes("INSTRUCTION_SIGNING_KEY") && (!already.has("INSTRUCTION_SIGNING_KEY") || rotate)) {
  console.log("\nDone. Open https://api.cloudana.io/v1/nodes/instruction-key in a minute and send Claude the 0x address it shows.");
}
