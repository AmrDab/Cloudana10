// Checks a restored copy of the API database: SQLite integrity, every table of schema.sql present, row counts.
// Exit 1 on any problem. Run inside the API image (Node 22, node:sqlite), see backup-drill.sh and promote.sh:
//   node db-check.mjs <database.sqlite> <schema.sql>
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const [dbPath, schemaPath] = process.argv.slice(2);
if (!dbPath || !schemaPath) {
  console.error("usage: node db-check.mjs <database.sqlite> <schema.sql>");
  process.exit(2);
}

const db = new DatabaseSync(dbPath, { readOnly: true });
const problems = [];

const integrity = db.prepare("PRAGMA integrity_check").all().map((r) => Object.values(r)[0]);
if (integrity.join() !== "ok") problems.push(`integrity_check: ${integrity.slice(0, 5).join("; ")}`);

const expected = [...readFileSync(schemaPath, "utf8").matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)/gi)].map((m) => m[1]);
const present = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
const missing = [...new Set(expected)].filter((t) => !present.has(t));
if (missing.length) problems.push(`tables missing (schema.sql): ${missing.join(", ")}`);

const meta = present.has("schema_meta") ? db.prepare("SELECT * FROM schema_meta").all() : [];
console.log(`database: ${dbPath}`);
if (meta.length) console.log(`schema_meta: ${JSON.stringify(meta)}`);
console.log("rows per table:");
for (const name of [...present].filter((n) => !n.startsWith("sqlite_")).sort()) {
  const { n } = db.prepare(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`).get();
  console.log(`  ${name.padEnd(40)} ${n}`);
}
db.close();

for (const p of problems) console.error(`PROBLEM: ${p}`);
console.log(problems.length ? "db-check: FAILED" : "db-check: ok");
process.exit(problems.length ? 1 : 0);
