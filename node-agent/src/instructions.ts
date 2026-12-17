/**
 * Signed instructions from the API (docs/IMPL_SPEC_2026-10.md "Node instruction signing").
 *
 * The API signs every heartbeat body that carries work with INSTRUCTION_SIGNING_KEY:
 *   digest = keccak256(canonicalJSON({ nodeAddress, ts, nonce, body }))   body = { assignment, deployments }
 *   sig    = personal_sign(digest bytes)
 * The agent accepts an instruction only when the recovered signer is one of the pinned addresses, |ts − now| ≤ 60 s and
 * the nonce was not seen before (LRU). Anything else — including an unsigned response — is ignored, so a
 * compromised or spoofed API cannot hand this machine containers to run.
 *
 * The signer that signs instructions (client/api/src/services/instruction-signing.service.ts) must produce the
 * same canonical JSON: object keys sorted recursively, undefined values dropped, arrays in order.
 */
import { keccak256, recoverMessageAddress, stringToBytes } from "viem";

/**
 * Address of the API's instruction key (GET /v1/nodes/instruction-key), pinned at build time; set 2026-10-18 when the
 * owner generated INSTRUCTION_SIGNING_KEY. CLOUDANA_INSTRUCTION_SIGNER overrides it (e.g. a local test API) and takes
 * a comma-separated list, so a key rotation can pin the old and the new signer side by side.
 */
export const DEFAULT_INSTRUCTION_SIGNER: string | null = "0x90ece35D6877658e9F3dAd7251b3b5654dd2a247";

/**
 * Parse a comma-separated signer list (CLOUDANA_INSTRUCTION_SIGNER). null when it is empty or any entry is not a
 * 20-byte hex address; the zero address (what an unset/garbage key recovers to in some paths) is never a valid pin.
 */
export function parseSigners(raw: string | null | undefined): string[] | null {
  const list = (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) return null;
  for (const a of list) if (!/^0x[0-9a-fA-F]{40}$/.test(a) || /^0x0{40}$/.test(a)) return null;
  return [...new Map(list.map((a) => [a.toLowerCase(), a])).values()];
}

export const INSTRUCTION_WINDOW_MS = 60_000;

export interface SignedEnvelope {
  ts?: unknown;
  nonce?: unknown;
  sig?: unknown;
}

export function canonicalJSON(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJSON(obj[k])}`).join(",")}}`;
}

export function instructionDigest(nodeAddress: string, ts: number, nonce: string, body: unknown): `0x${string}` {
  return keccak256(stringToBytes(canonicalJSON({ nodeAddress: nodeAddress.toLowerCase(), ts, nonce, body })));
}

/** Remembers the last `max` nonces (insertion order; oldest evicted first). */
export class NonceLru {
  private seen = new Set<string>();
  constructor(private max = 4096) {}
  /** true when the nonce is new (and now recorded); false when it was seen before. */
  add(nonce: string): boolean {
    if (this.seen.has(nonce)) return false;
    this.seen.add(nonce);
    if (this.seen.size > this.max) this.seen.delete(this.seen.values().next().value as string);
    return true;
  }
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

/**
 * Verify an instruction envelope for this node. `body` is exactly what was signed ({ assignment, deployments }).
 * `signers`: the pinned address, or a list (valid when signed by any of them).
 * On success the nonce is recorded, so a verbatim replay fails afterwards.
 */
export async function verifyInstruction(
  env: SignedEnvelope,
  nodeAddress: string,
  body: unknown,
  signers: string | readonly string[],
  seen: NonceLru,
  now = Date.now(),
): Promise<VerifyResult> {
  const { ts, nonce, sig } = env;
  if (typeof sig !== "string" || typeof nonce !== "string" || typeof ts !== "number") return { ok: false, reason: "unsigned" };
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) return { ok: false, reason: "malformed signature" };
  if (!/^[0-9a-f]{16,64}$/i.test(nonce)) return { ok: false, reason: "malformed nonce" };
  if (!Number.isFinite(ts) || Math.abs(now - ts) > INSTRUCTION_WINDOW_MS) return { ok: false, reason: "stale timestamp" };
  const pinned = (typeof signers === "string" ? [signers] : signers).map((a) => a.toLowerCase());
  let valid = false;
  try {
    const recovered = await recoverMessageAddress({
      message: { raw: instructionDigest(nodeAddress, ts, nonce, body) },
      signature: sig as `0x${string}`,
    });
    valid = pinned.includes(recovered.toLowerCase());
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "wrong signer" };
  if (!seen.add(nonce.toLowerCase())) return { ok: false, reason: "replayed nonce" };
  return { ok: true };
}
