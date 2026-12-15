import { describe, expect, it } from "vitest";
import { regionOption } from "./region";
import { placementOf, type FleetPinState } from "./fleet";

const pin = (fleetId: string | null, error: string | null = null) => ({ fleetId, error }) as FleetPinState;

describe("regions in the forms", () => {
  it("an option shows the label, nodes online and free capacity only when reported", () => {
    expect(regionOption({ id: "us-east", label: "US East · Virginia", nodesOnline: 2, threadsFree: 14, memFreeMb: 7 * 1024 + 500 })).toBe(
      "US East · Virginia · 2 online · 14 threads, 7 GB free",
    );
    expect(regionOption({ id: "uk", label: "UK · London", nodesOnline: 1 })).toBe("UK · London · 1 online");
  });

  it("placement carries the fleet pin and the region; anywhere and no pin send none", () => {
    expect(placementOf(pin(null))).toEqual({});
    expect(placementOf(pin(null), "")).toEqual({});
    expect(placementOf(pin(null), "eu-west")).toEqual({ placement: { region: "eu-west" } });
    expect(placementOf(pin("flt_0123456789abcdef"))).toEqual({ placement: { fleetId: "flt_0123456789abcdef" } });
    expect(placementOf(pin("flt_0123456789abcdef"), "uk")).toEqual({ placement: { fleetId: "flt_0123456789abcdef", region: "uk" } });
    expect(placementOf(pin("flt_bad", "A fleet id is…"), "uk")).toEqual({ placement: { region: "uk" } }); // an invalid pin is never sent
  });
});
