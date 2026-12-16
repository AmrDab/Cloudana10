/** Admin epochs API client (IMPL_SPEC_2026-10 "Admin epochs API"). All calls send `x-internal-key`. */
import type { Hex } from "viem";
import type { ApiLeaf } from "./tree";

export type EpochPayload = {
  epoch: number;
  root: Hex;
  feesBurnedUcld: string | number;
  totalLaneAUcld: string | number;
  totalLaneBUcld: string | number;
  treasuryUcld: string | number;
  /** Mainnet only: sum of the leaves' refunds of unspent escrow. Missing means 0; non-zero on v2 is refused. */
  totalRefundUcld?: string | number;
  leaves: ApiLeaf[];
  status: "closed" | "posted" | string;
  /** Chain the API computed this epoch for (per epoch, or once at the top of the response). Required on 8453. */
  chainId?: number;
};

/**
 * Why the keeper must not act on these payloads, or null. A payload for another chain is always refused; a missing
 * chainId is refused when `required` (Base mainnet), so a testnet API can never drive the mainnet keeper.
 */
export function chainIdProblem(payloads: EpochPayload[], expected: number | undefined, required: boolean): string | null {
  for (const p of payloads) {
    if (p.chainId === undefined || p.chainId === null) {
      if (required) return `the API's epoch ${p.epoch} has no chainId (required on chain ${expected})`;
      continue;
    }
    if (expected !== undefined && Number(p.chainId) !== expected) {
      return `the API's epoch ${p.epoch} is for chain ${p.chainId}, but this keeper runs chain ${expected}`;
    }
  }
  return null;
}

/** A chainId given once at the top of a response applies to each epoch that has none of its own. */
const withChainId = (r: { epochs?: EpochPayload[]; chainId?: number }): EpochPayload[] =>
  (r.epochs ?? []).map((e) => (r.chainId !== undefined && e.chainId === undefined ? { ...e, chainId: r.chainId } : e));

export interface Api {
  /** POST /v1/admin/epochs/close -> newly closed epochs. */
  close(): Promise<EpochPayload[]>;
  /** GET /v1/admin/epochs?status=... */
  list(status: "closed" | "posted"): Promise<EpochPayload[]>;
  posted(epoch: number, root: Hex, txHash: Hex): Promise<void>;
  settled(epoch: number, txHash: Hex): Promise<void>;
  vetoed(epoch: number, reason: string, txHash?: Hex): Promise<void>;
}

export function createApi(baseUrl: string, internalKey: string, fetchFn: typeof fetch = fetch): Api {
  const base = baseUrl.replace(/\/$/, "");
  async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const res = await fetchFn(`${base}/v1${path}`, {
      method,
      headers: { "content-type": "application/json", "x-internal-key": internalKey },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`API ${res.status} ${method} /v1${path}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }
  return {
    async close() {
      return withChainId(await call<{ epochs?: EpochPayload[]; chainId?: number }>("POST", "/admin/epochs/close", {}));
    },
    async list(status) {
      return withChainId(await call<{ epochs?: EpochPayload[]; chainId?: number }>("GET", `/admin/epochs?status=${status}`));
    },
    async posted(epoch, root, txHash) {
      await call("POST", `/admin/epochs/${epoch}/posted`, { root, txHash });
    },
    async settled(epoch, txHash) {
      await call("POST", `/admin/epochs/${epoch}/settled`, { txHash });
    },
    async vetoed(epoch, reason, txHash) {
      await call("POST", `/admin/epochs/${epoch}/vetoed`, txHash ? { reason, txHash } : { reason });
    },
  };
}
