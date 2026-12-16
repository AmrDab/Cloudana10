import { describe, expect, it } from "vitest";
import { isFramed, parseCapUsd, scopeWords, SCOPE_WORDS } from "./oauth-consent";

describe("scopeWords", () => {
  it("says each scope in plain words, read first, unknown ones dropped", () => {
    expect(scopeWords(["deployments", "read", "admin"])).toEqual([SCOPE_WORDS.read, SCOPE_WORDS.deployments]);
    expect(scopeWords([])).toEqual([]);
  });
});

describe("parseCapUsd", () => {
  it("blank is no cap; dollars and cents are a cap", () => {
    expect(parseCapUsd("")).toBeNull();
    expect(parseCapUsd("  ")).toBeNull();
    expect(parseCapUsd("10")).toBe(10);
    expect(parseCapUsd("0")).toBe(0);
    expect(parseCapUsd("2.50")).toBe(2.5);
  });

  it("anything else is invalid", () => {
    for (const bad of ["-1", "abc", "1e3", "1.234", "2000000", "$5"]) expect(parseCapUsd(bad), bad).toBeUndefined();
  });
});

describe("isFramed", () => {
  it("is true only inside a frame", () => {
    const w = {};
    expect(isFramed({ top: w, self: w })).toBe(false);
    expect(isFramed({ top: {}, self: w })).toBe(true);
  });
});
