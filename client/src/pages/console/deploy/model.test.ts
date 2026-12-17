import { describe, expect, it } from "vitest";
import { needsGpu } from "./model";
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
