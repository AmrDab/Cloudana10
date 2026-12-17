/**
 * A minimal MaxMind DB (MMDB v2) writer for tests: IPv4-only tree, 24-bit records, maps/strings/uints/arrays. Enough to
 * build a GeoIP2-shaped file (country, continent, subdivisions, autonomous_system_number) that mmdb-lib reads like the
 * DB-IP Lite or GeoLite2 files.
 */
type Value = string | number | Value[] | { [k: string]: Value };

function control(type: number, size: number): number[] {
  const out: number[] = [];
  const ext = type > 7;
  let sizeBits: number;
  const tail: number[] = [];
  if (size < 29) sizeBits = size;
  else if (size < 285) (sizeBits = 29), tail.push(size - 29);
  else (sizeBits = 30), tail.push(((size - 285) >> 8) & 0xff, (size - 285) & 0xff);
  out.push(((ext ? 0 : type) << 5) | sizeBits);
  if (ext) out.push(type - 7);
  return [...out, ...tail];
}

function uintBytes(n: number): number[] {
  const out: number[] = [];
  for (let v = BigInt(n); v > 0n; v >>= 8n) out.unshift(Number(v & 0xffn));
  return out;
}

function encode(v: Value): number[] {
  if (typeof v === "string") {
    const b = [...new TextEncoder().encode(v)];
    return [...control(2, b.length), ...b];
  }
  if (typeof v === "number") {
    const b = uintBytes(v);
    return [...control(v <= 0xffffffff ? 6 : 9, b.length), ...b];
  }
  if (Array.isArray(v)) return [...control(11, v.length), ...v.flatMap(encode)];
  const entries = Object.entries(v);
  return [...control(7, entries.length), ...entries.flatMap(([k, x]) => [...encode(k), ...encode(x)])];
}

/** `networks`: [cidr ("10.0.0.0/8"), record] pairs (non-overlapping). */
export function buildMmdb(networks: Array<[string, Record<string, Value>]>, databaseType = "Test-City"): Uint8Array {
  // Tree: nodes[i] = [left, right]; a child is a node index, or { data } for a leaf, or null (no data).
  type Child = number | { data: number } | null;
  const nodes: Child[][] = [[null, null]];
  const data: number[] = [];
  for (const [cidr, rec] of networks) {
    const [ip, bitsStr] = cidr.split("/");
    const bits = Number(bitsStr);
    const addr = ip.split(".").reduce((a, o) => (a << 8n) | BigInt(o), 0n);
    const offset = data.length;
    data.push(...encode(rec));
    let node = 0;
    for (let i = 0; i < bits; i++) {
      const bit = Number((addr >> BigInt(31 - i)) & 1n);
      if (i === bits - 1) {
        nodes[node][bit] = { data: offset };
        break;
      }
      let next = nodes[node][bit];
      if (typeof next !== "number") {
        nodes.push([null, null]);
        next = nodes.length - 1;
        nodes[node][bit] = next;
      }
      node = next;
    }
  }
  const count = nodes.length;
  const record = (c: Child) => (c === null ? count : typeof c === "number" ? c : count + 16 + c.data);
  const tree: number[] = [];
  for (const [l, r] of nodes) for (const v of [record(l), record(r)]) tree.push((v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff);
  const meta = encode({
    node_count: count,
    record_size: 24,
    ip_version: 4,
    database_type: databaseType,
    languages: ["en"],
    binary_format_major_version: 2,
    binary_format_minor_version: 0,
    build_epoch: Math.floor(Date.now() / 1000),
    description: { en: "test" },
  });
  const marker = [0xab, 0xcd, 0xef, ...new TextEncoder().encode("MaxMind.com")];
  return new Uint8Array([...tree, ...new Array(16).fill(0), ...data, ...marker, ...meta]);
}
