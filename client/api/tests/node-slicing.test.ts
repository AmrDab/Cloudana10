import { describe, expect, it } from "vitest";
import { containerCap, hostReserve, MAX_CONTAINERS_PER_NODE, NODE_CAPACITY } from "../src/services/deployment-duties.service.js";

describe("hostReserve", () => {
  it("keeps 2 threads and 4 GB on a 32-thread, 32 GB server", () => {
    expect(hostReserve({ cpuThreads: 32, ramGB: 32 })).toEqual({ cpuMillis: 2000, memMb: 4096 });
  });
  it("keeps 1 thread and 2 GB on an 8-thread, 16 GB box", () => {
    expect(hostReserve({ cpuThreads: 8, ramGB: 16 })).toEqual({ cpuMillis: 1000, memMb: 2048 });
  });
  it("keeps at least 1 GB and never more than 4 GB of RAM", () => {
    expect(hostReserve({ cpuThreads: 4, ramGB: 4 })).toEqual({ cpuMillis: 0, memMb: 1024 });
    expect(hostReserve({ cpuThreads: 64, ramGB: 256 }).memMb).toBe(4096);
  });
  it("treats a missing manifest as nothing to offer", () => {
    expect(hostReserve(null)).toEqual({ cpuMillis: 0, memMb: 1024 });
  });
});

describe("containerCap", () => {
  it("is one per 2 GB of tenant RAM", () => {
    expect(containerCap(28 * 1024)).toBe(14);
  });
  it("never drops below the old floor of 5", () => {
    expect(containerCap(0)).toBe(NODE_CAPACITY.container);
    expect(containerCap(7 * 1024)).toBe(NODE_CAPACITY.container);
  });
  it("never goes above the ceiling", () => {
    expect(containerCap(1024 * 1024)).toBe(MAX_CONTAINERS_PER_NODE);
  });
});
