// Self-hosted Cloudana, phase 0 (the owner runs this on server A; Claude never runs it and never sees the values):
// generates the API's secrets into a new root-only env file and prints only the instruction signer's public address.
//
//   node scripts/selfhost/gen-secrets.mjs /etc/cloudana/secrets.env
//
// The file is created with mode 0600 and never overwritten (pick a new path to generate again). Formats match
// scripts/set-api-secrets.mjs and scripts/set-relay-secrets.mjs, so the same file can be sent to the Worker with
//   node scripts/set-api-secrets.mjs --from-file /etc/cloudana/secrets.env --rotate <NAME…>
// Values: INSTRUCTION_SIGNING_KEY (0x + 64 hex, a secp256k1 key), JWT_SECRET (96 hex), STORAGE_KEK (base64 of 32 bytes),
// RELAY_TICKET_SECRET and INTERNAL_API_KEY (64 hex each). No dependencies: node:crypto, plus Keccak-256 below.
import { createECDH, randomBytes } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { formatEnvFile } from "./env-file.mjs";

// ── Keccak-256 (Ethereum's hash; not NIST SHA3-256, which pads differently) ─────────────────────────────────────────
const MASK = (1n << 64n) - 1n;
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
// Rotation offsets r[x][y], stored at index x + 5y.
const ROT_XY = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]];
const ROT = Array.from({ length: 25 }, (_, i) => ROT_XY[i % 5][Math.floor(i / 5)]);
const rotl = (v, n) => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & MASK);

function keccakF(s) {
  for (let round = 0; round < 24; round++) {
    const c = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1);
      for (let y = 0; y < 25; y += 5) s[x + y] ^= d;
    }
    const b = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], ROT[x + 5 * y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x + 5 * y] = b[x + 5 * y] ^ (~b[((x + 1) % 5) + 5 * y] & MASK & b[((x + 2) % 5) + 5 * y]);
    s[0] ^= RC[round];
  }
}

export function keccak256(bytes) {
  const rate = 136;
  const padded = new Uint8Array(Math.floor(bytes.length / rate + 1) * rate);
  padded.set(bytes);
  padded[bytes.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const s = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let k = 7; k >= 0; k--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + k]);
      s[i] ^= lane;
    }
    keccakF(s);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) for (let k = 0; k < 8; k++) out[i * 8 + k] = Number((s[i] >> BigInt(8 * k)) & 0xffn);
  return out;
}

const hex = (b) => Buffer.from(b).toString("hex");

/** The EIP-55 checksummed Ethereum address of a 0x-prefixed secp256k1 private key. */
export function addressOf(privateKeyHex) {
  const ecdh = createECDH("secp256k1");
  ecdh.setPrivateKey(Buffer.from(privateKeyHex.replace(/^0x/, ""), "hex"));
  const pub = ecdh.getPublicKey(null, "uncompressed"); // 0x04 ‖ X ‖ Y
  const lower = hex(keccak256(pub.subarray(1)).subarray(12));
  const h = hex(keccak256(new TextEncoder().encode(lower)));
  return "0x" + [...lower].map((ch, i) => (parseInt(h[i], 16) >= 8 ? ch.toUpperCase() : ch)).join("");
}

/** A valid secp256k1 private key (setPrivateKey refuses 0 and values ≥ the group order; retry, vanishingly rare). */
function signingKey() {
  for (;;) {
    const k = "0x" + randomBytes(32).toString("hex");
    try {
      addressOf(k);
      return k;
    } catch {
      /* out of range: draw again */
    }
  }
}

export function generateSecrets() {
  return [
    ["INSTRUCTION_SIGNING_KEY", signingKey()],
    ["JWT_SECRET", randomBytes(48).toString("hex")],
    ["STORAGE_KEK", randomBytes(32).toString("base64")],
    ["RELAY_TICKET_SECRET", randomBytes(32).toString("hex")],
    ["INTERNAL_API_KEY", randomBytes(32).toString("hex")],
  ];
}

/** Writes fresh secrets to `path` (created 0600; refuses an existing file) and returns the signer's address only. */
export function writeSecretsFile(path) {
  const secrets = generateSecrets();
  const text = formatEnvFile(secrets, [`Cloudana API secrets, generated ${new Date().toISOString()}. Root only; never print or copy into chat.`]);
  const fd = openSync(path, "wx", 0o600); // "wx": fails if the file exists
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  return addressOf(secrets[0][1]);
}

function main() {
  const path = process.argv[2];
  if (!path || process.argv.length > 3) {
    console.error("usage: node scripts/selfhost/gen-secrets.mjs <new file, e.g. /etc/cloudana/secrets.env>");
    process.exit(1);
  }
  let address;
  try {
    address = writeSecretsFile(path);
  } catch (err) {
    console.error(err?.code === "EEXIST" ? `${path} already exists: nothing was changed (choose a new path).` : `could not write ${path}: ${err?.message ?? err}`);
    process.exit(1);
  }
  console.log(`Wrote 5 secrets to ${path} (mode 0600).`);
  console.log(`Instruction signer address (public; nodes pin it): ${address}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
