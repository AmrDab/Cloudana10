import { describe, expect, it } from "vitest";
import { hashId } from "./use-hash-scroll";

describe("hashId", () => {
  it("names the element a deep link points at", () => {
    expect(hashId("#security")).toBe("security");
    expect(hashId("#faq")).toBe("faq");
    expect(hashId("#caf%C3%A9")).toBe("café");
    expect(hashId("#100%")).toBe("100%"); // not a valid escape: kept as written
  });

  it("is null without a hash", () => {
    expect(hashId("")).toBeNull();
    expect(hashId("#")).toBeNull();
  });
});
