// KEY=VALUE secret files (scripts/selfhost/gen-secrets.mjs writes them, scripts/set-api-secrets.mjs --from-file reads
// them). One assignment per line; blank lines and lines starting with # are skipped; the value is everything after the
// first "=", taken literally (no quotes, no expansion), which is also what Docker Compose's env_file reads.

/** Map of name → value. Throws on a malformed line or a repeated name, naming the line only (never a value). */
export function parseEnvFile(text) {
  const out = new Map();
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!m) throw new Error(`line ${i + 1}: expected NAME=VALUE`);
    if (out.has(m[1])) throw new Error(`line ${i + 1}: ${m[1]} appears twice`);
    out.set(m[1], m[2]);
  });
  return out;
}

/** The file text for [name, value] pairs, after a comment header. */
export function formatEnvFile(entries, header = []) {
  for (const [name, value] of entries) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || /[\r\n]/.test(value)) throw new Error(`cannot write ${name}`);
  }
  return [...header.map((h) => `# ${h}`), ...entries.map(([n, v]) => `${n}=${v}`), ""].join("\n");
}
