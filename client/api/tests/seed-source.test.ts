/**
 * The draw seed (fetchSeedSource): the chain is tried twice; when it stays unreachable the last block hash it returned
 * is used for up to 10 minutes (a real block hash, so the draw replays), and only then the flagged "local:" fallback.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { getD1, getKV } from "../src/lib/storage.js";
import { creditUcld } from "../src/services/balance.service.js";
import { announceNode, touchNode } from "../src/services/nodes.service.js";
import { SEED_CACHE_KEY, SEED_CACHE_MAX_AGE_MS, enqueueWorkJob, fetchSeedSource, getDrawRecord, replayDraw, runAssignment } from "../src/services/jobs.service.js";

const HASH_A = "0x" + "ab".repeat(32);
const HASH_B = "0x" + "cd".repeat(32);
const block = (hash: string) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { hash } }), { status: 200 });
const down = () => Promise.reject(new TypeError("fetch failed"));
const user = "0x" + "77".repeat(20);
const n = 16;
const rand = (k: number) => Array.from({ length: n * n }, (_, i) => ((i * k) % 37) - 18);
const nodes = ["0x" + "01".repeat(20), "0x" + "02".repeat(20)];
const payouts = ["0x" + "a1".repeat(20), "0x" + "b2".repeat(20)];

describe("fetchSeedSource", () => {
  beforeAll(async () => {
    await setupV1Db({ CHAIN_RPC_URL: "http://rpc.test", CLUSTER_N_MIN: "1" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("tries the chain a second time before falling back", async () => {
    const fetchMock = vi.fn().mockImplementationOnce(down).mockResolvedValueOnce(block(HASH_A));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchSeedSource()).toBe(HASH_A);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses the last good block hash when the chain stays down, and the draw still replays", async () => {
    const t0 = Date.now() + 120_000; // past the per-isolate store interval of the test above
    vi.spyOn(Date, "now").mockReturnValue(t0);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(block(HASH_B)));
    expect(await fetchSeedSource()).toBe(HASH_B);
    expect(JSON.parse((await getKV().get(SEED_CACHE_KEY))!)).toEqual({ hash: HASH_B, at: t0 });

    vi.spyOn(Date, "now").mockReturnValue(t0 + 9 * 60_000);
    const fetchMock = vi.fn().mockImplementation(down);
    vi.stubGlobal("fetch", fetchMock);
    const seed = await fetchSeedSource();
    expect(seed).toBe(HASH_B);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // A job drawn now is seeded with the cached hash: its record is replayable and replays.
    await creditUcld(user, 100_000);
    for (const [i, addr] of nodes.entries()) {
      await announceNode(addr, { cpuThreads: 8, ramGB: 16, gpus: [], os: "test" }, 100, ["matmul"], undefined, { agentVersion: "1.5.0" });
      await getD1().prepare("UPDATE nodes SET payout = ?, throughput_mmac_s = ? WHERE address = ?").bind(payouts[i], i + 1, addr).run();
      await touchNode(addr);
    }
    const q = await enqueueWorkJob({ owner: user, workType: "matmul", n, matrixA: rand(7919), matrixB: rand(104729) });
    if (!q.ok) throw new Error(q.message);
    await runAssignment();
    const draw = (await getDrawRecord(q.jobId))!;
    expect(draw.seedSource).toBe(HASH_B);
    expect(draw.node).not.toBeNull();
    expect(draw.replayable).toBe(true);
    expect(replayDraw(draw).ok).toBe(true);
  });

  it("falls back to local: when the cached hash is older than 10 minutes", async () => {
    const at = JSON.parse((await getKV().get(SEED_CACHE_KEY))!).at as number;
    vi.spyOn(Date, "now").mockReturnValue(at + SEED_CACHE_MAX_AGE_MS + 1);
    vi.stubGlobal("fetch", vi.fn().mockImplementation(down));
    expect(await fetchSeedSource()).toBe(`local:${at + SEED_CACHE_MAX_AGE_MS + 1}`);
  });

  it("falls back to local: when nothing was ever cached", async () => {
    await getKV().delete(SEED_CACHE_KEY);
    vi.stubGlobal("fetch", vi.fn().mockImplementation(down));
    expect(await fetchSeedSource()).toMatch(/^local:\d+$/);
  });
});
