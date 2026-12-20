/**
 * #212: a job's hold and the job itself land in one batch (never a hold without its job), and the hourly
 * reconciliation flags any owner whose held balance does not add up to their live jobs and deployments.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { getD1 } from "../src/lib/storage.js";
import { creditUcld, getBalanceUcld, heldMismatches } from "../src/services/balance.service.js";
import { enqueueWorkJob } from "../src/services/jobs.service.js";
import { reportHeldMismatches } from "../src/services/deployment-duties.service.js";

const n = 16; // fee = 1001 µCLD (job-ceiling.test.ts)
const M = Array.from({ length: n * n }, (_, i) => (i % 7) - 3);
let seq = 0;
const owner = async (credits: number) => {
  const addr = "0x" + (++seq).toString(16).padStart(40, "a");
  if (credits) await creditUcld(addr, credits);
  return addr;
};
const jobs = async (addr: string) => (await getD1().prepare("SELECT COUNT(*) AS n FROM work_jobs WHERE owner = ?").bind(addr).first<{ n: number }>())!.n;
const failAt = (when: string) => getD1().exec(`CREATE TRIGGER fail_step ${when} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
const mine = async (addr: string) => (await heldMismatches()).filter((m) => m.address === addr);

beforeAll(async () => {
  await setupV1Db();
});
afterEach(async () => {
  await getD1().exec("DROP TRIGGER IF EXISTS fail_step");
});

describe("job enqueue is one batch (#212)", () => {
  it("queues the job and holds its price together", async () => {
    const addr = await owner(2000);
    const r = await enqueueWorkJob({ owner: addr, workType: "matmul", n, matrixA: M, matrixB: M });
    expect(r).toMatchObject({ ok: true, priceUcld: 1001, balanceUcld: 999 });
    expect(await jobs(addr)).toBe(1);
    expect(await getBalanceUcld(addr)).toEqual({ balanceUcld: 999, heldUcld: 1001 });
    expect(await mine(addr)).toEqual([]);
  });

  it.each([
    ["the job insert", "BEFORE INSERT ON work_jobs"],
    ["the hold", "BEFORE UPDATE ON balances"],
  ])("a failure at %s leaves neither a job nor a hold", async (_step, when) => {
    const addr = await owner(2000);
    await failAt(when);
    await expect(enqueueWorkJob({ owner: addr, workType: "matmul", n, matrixA: M, matrixB: M })).rejects.toThrow(/injected failure/);
    expect(await jobs(addr)).toBe(0);
    expect(await getBalanceUcld(addr)).toEqual({ balanceUcld: 2000, heldUcld: 0 });
    expect(await mine(addr)).toEqual([]);
  });

  it("without the funds: no job, nothing held", async () => {
    const addr = await owner(1000);
    expect(await enqueueWorkJob({ owner: addr, workType: "matmul", n, matrixA: M, matrixB: M })).toMatchObject({ ok: false, code: "unprocessable" });
    expect(await jobs(addr)).toBe(0);
    expect(await getBalanceUcld(addr)).toEqual({ balanceUcld: 1000, heldUcld: 0 });
  });
});

describe("held-balance reconciliation (#212)", () => {
  it("passes a clean state and flags an orphaned hold and a hold missing from the pool, correcting nothing", async () => {
    const clean = await owner(5000);
    expect((await enqueueWorkJob({ owner: clean, workType: "matmul", n, matrixA: M, matrixB: M })).ok).toBe(true);
    expect(await heldMismatches()).toEqual([]);
    expect(await reportHeldMismatches()).toBe(0);

    // An orphaned hold: the pool holds 7 µCLD that no job or deployment is for.
    const orphan = await owner(5000);
    await getD1().prepare("UPDATE balances SET balance_ucld = balance_ucld - 7, held_ucld = held_ucld + 7 WHERE address = ?").bind(orphan).run();
    // A deployment holding an hour its owner's pool does not (no balances row at all).
    const missing = await owner(0);
    await getD1()
      .prepare("INSERT INTO deployments (id, owner, name, kind, spec_json, price_ucld_per_hour, status, held_ucld, created_at) VALUES (?, ?, 'x', 'static', '{}', 50, 'running', 50, ?)")
      .bind(crypto.randomUUID(), missing, Date.now())
      .run();

    expect(await heldMismatches()).toEqual(
      [
        { address: orphan, heldUcld: 7, expectedUcld: 0 },
        { address: missing, heldUcld: 0, expectedUcld: 50 },
      ].sort((a, b) => a.address.localeCompare(b.address)),
    );
    expect(await reportHeldMismatches()).toBe(2);
    expect(await getBalanceUcld(orphan)).toEqual({ balanceUcld: 4993, heldUcld: 7 }); // detection only
  });
});
