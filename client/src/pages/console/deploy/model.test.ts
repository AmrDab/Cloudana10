import { describe, expect, it } from "vitest";
import { needsGpu, priceEstimate, sdlGpu } from "./model";
import { DEFAULT_PRICES } from "@/lib/prices";
import type { Template } from "@/components/console/data";

const sdl = (resources: string) => ({ deploy: `profiles:\n  compute:\n    app:\n      resources:\n${resources}` }) as Template;

describe("templates that need a GPU", () => {
  it("is any profile asking for gpu units above zero", () => {
    expect(needsGpu(sdl("        cpu:\n          units: 4\n        gpu:\n          units: 1\n          attributes:\n            vendor:\n              nvidia:\n"))).toBe(true);
    expect(needsGpu(sdl('        gpu:\n          units: "8"\n'))).toBe(true);
    expect(needsGpu(sdl("        gpu:\n          units: 0\n    other:\n      resources:\n        gpu:\n          units: 2\n"))).toBe(true);
    expect(needsGpu(sdl("        gpu:\n          units: 0\n"))).toBe(false);
    expect(needsGpu(sdl("        cpu:\n          units: 4\n        memory:\n          size: 8Gi\n"))).toBe(false);
    expect(needsGpu({ deploy: "" } as Template)).toBe(false);
  });
});

describe("the GPU request read from a template's SDL", () => {
  const nvidia = (models: string) => `        gpu:\n          units: 1\n          attributes:\n            vendor:\n              nvidia:\n${models}`;

  it("is units alone: standard, no VRAM floor", () => {
    expect(sdlGpu(sdl('        cpu:\n          units: 4\n        gpu:\n          units: "2"\n').deploy)).toEqual({ count: 2, class: "standard" });
    // Commented-out models are not a list.
    expect(sdlGpu(sdl(nvidia("                # - model: h100\n")).deploy)).toEqual({ count: 1, class: "standard" });
  });

  it("takes the VRAM floor from ram, which also makes a 40 GB+ card large", () => {
    expect(sdlGpu(sdl(nvidia("                - model: rtx3090 #or e.g. rtx3070\n                  ram: 24Gi\n                  interface: pcie\n")).deploy)).toEqual({ count: 1, minVramGb: 24, class: "standard" });
    expect(sdlGpu(sdl(nvidia("                - model: someday9000\n                  ram: 48Gi\n")).deploy)).toEqual({ count: 1, minVramGb: 48, class: "large" });
  });

  it("names the tier from the models, the lowest one listed when they mix", () => {
    expect(sdlGpu(sdl(nvidia("                - model: h200nvl\n")).deploy)).toEqual({ count: 1, class: "h100" });
    expect(sdlGpu(sdl(nvidia("                - model: a40\n")).deploy)?.class).toBe("large");
    expect(sdlGpu(sdl(nvidia("                - model: a4000\n")).deploy)?.class).toBe("standard");
    expect(sdlGpu(sdl(nvidia("                - model: h100\n                  ram: 80Gi\n                - model: a100\n                  ram: 80Gi\n")).deploy)).toEqual({ count: 1, minVramGb: 80, class: "large" });
    expect(sdlGpu(sdl(nvidia("                - model: a100\n                - model: h100\n                - model: rtx4090\n")).deploy)).toEqual({ count: 1, class: "standard" });
    // The floor is the smallest ram among the chosen tier's entries, and none when one of them gives no ram.
    expect(sdlGpu(sdl(nvidia("                - model: pro6000we\n                  ram: 96Gi\n                - model: a100\n                  ram: 40Gi\n                - model: a100\n                  ram: 64Gi\n")).deploy)).toEqual({ count: 1, minVramGb: 40, class: "large" });
    expect(sdlGpu(sdl(nvidia("                - model: a100\n                  ram: 80Gi\n                - model: a6000\n")).deploy)).toEqual({ count: 1, class: "large" });
  });

  it("is the first profile asking for one, and none without a GPU", () => {
    expect(sdlGpu(sdl("        gpu:\n          units: 0\n    other:\n      resources:\n        gpu:\n          units: 8\n          attributes:\n            vendor:\n              nvidia:\n                - model: h200\n").deploy)).toEqual({ count: 8, class: "h100" });
    expect(sdlGpu(sdl("        gpu:\n          units: 0\n").deploy)).toBeUndefined();
    expect(sdlGpu(sdl("        cpu:\n          units: 4\n        memory:\n          size: 8Gi\n").deploy)).toBeUndefined();
    expect(sdlGpu("")).toBeUndefined();
  });

  it("is priced at its tier per GPU-hour", () => {
    const r = { cpu: 2000, memMb: 2048, storageMb: 10 * 1024 };
    const cpuOnly = priceEstimate(DEFAULT_PRICES, "container", r);
    expect(priceEstimate(DEFAULT_PRICES, "container", r, { count: 2, class: "large" })).toBeCloseTo(cpuOnly + 2 * 1.2, 10);
  });
});
