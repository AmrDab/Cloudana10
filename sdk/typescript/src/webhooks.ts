/**
 * Spend webhook signatures (docs/SPEND_CAPS.md "Webhooks"). Each delivery carries
 * `Cloudana-Signature: t=<unix seconds>,v1=<hex>`, where v1 = HMAC-SHA256(secret, "<t>.<raw body>").
 * Web Crypto only, so it runs on Node ≥ 20 (18 with --experimental-global-webcrypto), Bun, Deno, Workers and browsers.
 */

export interface VerifyOptions {
  /** Refuse a timestamp further than this from now, in seconds. Default 300. */
  toleranceSec?: number;
  /** The current time in Unix seconds (for tests). Default: the clock. */
  now?: number;
}

const encoder = new TextEncoder();

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("Web Crypto is not available: use Node ≥ 20 (or Node 18 with --experimental-global-webcrypto)");
  return s;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Compares in time that depends only on the length. */
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * True when `signatureHeader` is a valid Cloudana-Signature for `rawBody` under `secret` and its timestamp is within
 * `toleranceSec` of now. Pass the body exactly as received (before any JSON parsing). Never throws on bad input.
 */
export async function verify(secret: string, signatureHeader: string | null | undefined, rawBody: string | Uint8Array, opts: VerifyOptions = {}): Promise<boolean> {
  if (!secret || !signatureHeader) return false;
  let t: string | undefined;
  const v1: Uint8Array[] = [];
  for (const part of signatureHeader.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1") {
      const bytes = hexToBytes(v);
      if (bytes && bytes.length === 32) v1.push(bytes);
    }
  }
  if (!t || !/^\d{1,12}$/.test(t) || v1.length === 0) return false;
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(t)) > (opts.toleranceSec ?? 300)) return false;

  const body = typeof rawBody === "string" ? encoder.encode(rawBody) : rawBody;
  const prefix = encoder.encode(`${t}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix, 0);
  signed.set(body, prefix.length);
  const s = subtle();
  const key = await s.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const want = new Uint8Array(await s.sign("HMAC", key, signed));
  let ok = false;
  for (const sig of v1) ok = constantTimeEqual(want, sig) || ok;
  return ok;
}

export const webhooks = { verify };
