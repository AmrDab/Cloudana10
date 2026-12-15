import { describe, expect, it } from "vitest";
import { UnauthorizedProviderError } from "viem";
import { isUnauthorized } from "./wallet-errors";

describe("isUnauthorized", () => {
  it("finds 4100 on viem's error and when wrapped", () => {
    const e = new UnauthorizedProviderError(new Error("not authorized"));
    expect(isUnauthorized(e)).toBe(true);
    expect(isUnauthorized(new Error("wrapped", { cause: e }))).toBe(true);
  });
  it("ignores other failures", () => {
    expect(isUnauthorized(new Error("user rejected", { cause: { code: 4001 } }))).toBe(false);
    expect(isUnauthorized(undefined)).toBe(false);
  });
});
