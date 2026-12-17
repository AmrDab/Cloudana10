/**
 * scripts/selfhost/gen-secrets.mjs (the owner runs it on server A) and the KEY=VALUE format set-api-secrets.mjs
 * --from-file reads. Only the exported functions are exercised here, on temporary files; the scripts' main never runs.
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { keccak256 as viemKeccak, toHex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
// @ts-expect-error plain .mjs scripts, no type declarations
import { addressOf, generateSecrets, keccak256, writeSecretsFile } from "../../../scripts/selfhost/gen-secrets.mjs";
// @ts-expect-error plain .mjs scripts, no type declarations
import { formatEnvFile, parseEnvFile } from "../../../scripts/selfhost/env-file.mjs";

const dir = mkdtempSync(path.join(tmpdir(), "cloudana-secrets-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("gen-secrets", () => {
  it("Keccak-256 matches viem for lengths around the 136-byte block", () => {
    for (const n of [0, 1, 55, 135, 136, 137, 271, 272, 300]) {
      const b = randomBytes(n);
      expect(toHex(keccak256(b) as Uint8Array)).toBe(viemKeccak(b));
    }
  });

  it("derives the same checksummed address as viem from a secp256k1 key", () => {
    for (let i = 0; i < 4; i++) {
      const key = ("0x" + randomBytes(32).toString("hex")) as `0x${string}`;
      expect(addressOf(key)).toBe(privateKeyToAddress(key));
    }
  });

  it("generates the five secrets in the formats set-api-secrets.mjs and the env schema expect", () => {
    const s = new Map<string, string>(generateSecrets());
    expect([...s.keys()]).toEqual(["INSTRUCTION_SIGNING_KEY", "JWT_SECRET", "STORAGE_KEK", "RELAY_TICKET_SECRET", "INTERNAL_API_KEY"]);
    expect(s.get("INSTRUCTION_SIGNING_KEY")).toMatch(/^0x[0-9a-f]{64}$/);
    expect(s.get("JWT_SECRET")).toMatch(/^[0-9a-f]{96}$/);
    expect(Buffer.from(s.get("STORAGE_KEK")!, "base64")).toHaveLength(32);
    expect(s.get("RELAY_TICKET_SECRET")).toMatch(/^[0-9a-f]{64}$/);
    expect(s.get("INTERNAL_API_KEY")).toMatch(/^[0-9a-f]{64}$/);
    expect(new Map(generateSecrets()).get("JWT_SECRET")).not.toBe(s.get("JWT_SECRET"));
  });

  it("writes a new 0600 file, returns only the signer address, and refuses to overwrite", () => {
    const file = path.join(dir, "secrets.env");
    const address = writeSecretsFile(file);
    const parsed: Map<string, string> = parseEnvFile(readFileSync(file, "utf8"));
    expect(parsed.size).toBe(5);
    expect(address).toBe(privateKeyToAddress(parsed.get("INSTRUCTION_SIGNING_KEY") as `0x${string}`));
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const before = readFileSync(file, "utf8");
    expect(() => writeSecretsFile(file)).toThrow(/EEXIST/);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("env-file", () => {
  it("round-trips, skipping comments and blank lines; values are literal", () => {
    const text = formatEnvFile([["A_KEY", "x=y=="], ["B", "abc"]], ["header"]);
    expect(text).toBe("# header\nA_KEY=x=y==\nB=abc\n");
    expect([...parseEnvFile(`${text}\r\n\n# c\n  C=1  \n`)]).toEqual([["A_KEY", "x=y=="], ["B", "abc"], ["C", "1"]]);
  });

  it("refuses malformed lines and repeated names without echoing values", () => {
    const secret = randomBytes(8).toString("hex");
    for (const bad of [`lower=${secret}`, `NOEQUALS${secret}`, `A=${secret}\nA=${secret}`]) {
      let message = "";
      try {
        parseEnvFile(bad);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/^line \d+:/);
      expect(message).not.toContain(secret);
    }
    expect(() => formatEnvFile([["A", "x\ny"]])).toThrow();
  });

  it("reads a file the way set-api-secrets --from-file does", () => {
    const file = path.join(dir, "manual.env");
    writeFileSync(file, "# by hand\nJWT_SECRET=" + "a".repeat(96) + "\n");
    expect(parseEnvFile(readFileSync(file, "utf8")).get("JWT_SECRET")).toBe("a".repeat(96));
  });
});
