import { describe, expect, it } from "vitest";
import { BATCH_SECONDS, createFlow, exitFor, SPLIT, stepFlow } from "./flow-sim";

/** A small seeded generator, so every run of these tests sees the same traffic. */
function seeded(seed: number): () => number {
  return () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
}

describe("exitFor", () => {
  it("splits a fee 86 / 12 / 2", () => {
    expect(SPLIT[0] + SPLIT[1] + SPLIT[2]).toBeCloseTo(1);
    expect(exitFor(0)).toBe(0);
    expect(exitFor(0.859)).toBe(0);
    expect(exitFor(0.86)).toBe(1);
    expect(exitFor(0.979)).toBe(1);
    expect(exitFor(0.98)).toBe(2);
    expect(exitFor(0.999)).toBe(2);
  });
});

describe("stepFlow", () => {
  it("gives work only to machines that are online, and takes at most one offline at a time", () => {
    const rng = seeded(7);
    const f = createFlow(rng);
    let drops = 0;
    let landed = 0;
    for (let i = 0; i < 6000; i++) {
      const wasOn = f.machines.map((m) => m.on);
      stepFlow(f, 0.02, rng);
      f.machines.forEach((m, k) => {
        if (wasOn[k] && !m.on) drops++;
        if (m.hit === 1) {
          landed++;
          expect(m.on).toBe(true);
        }
      });
      expect(f.machines.filter((m) => !m.on).length).toBeLessThanOrEqual(1);
    }
    expect(drops).toBeGreaterThan(5);
    expect(landed).toBeGreaterThan(100);
  });

  it("holds pay on the settlement plate until the batch is released", () => {
    const rng = seeded(11);
    const f = createFlow(rng);
    let releases = 0;
    for (let i = 0; i < 4000; i++) {
      const batch = f.batch;
      const leaving = f.dots.filter((p) => p.exit >= 0).length;
      const parked = f.dots.filter((p) => p.parked).length;
      stepFlow(f, 0.02, rng);
      if (f.batch === batch) {
        // No release: nothing new may leave the plate.
        expect(f.dots.filter((p) => p.exit >= 0).length).toBeLessThanOrEqual(leaving);
      } else {
        releases++;
        if (parked > 0) expect(f.dots.filter((p) => p.parked).length).toBeLessThan(parked + 1);
      }
    }
    expect(releases).toBe(Math.floor((4000 * 0.02) / BATCH_SECONDS));
  });

  it("sends fees out in the proportion of the split", () => {
    const rng = seeded(3);
    const f = createFlow(rng);
    for (let i = 0; i < 60000; i++) stepFlow(f, 0.02, rng);
    const total = f.exits[0] + f.exits[1] + f.exits[2];
    expect(total).toBeGreaterThan(3000);
    expect(f.exits[0] / total).toBeCloseTo(0.86, 1);
    expect(f.exits[1] / total).toBeCloseTo(0.12, 1);
    expect(f.exits[2] / total).toBeLessThan(0.04);
  });
});
