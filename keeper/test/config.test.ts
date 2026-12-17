import { describe, expect, it } from "vitest";
import { getAddress, keccak256, parseEther, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadConfig, type Env } from "../src/config";
import { baseAddresses } from "../src/generated/addresses.base";

const addr = (tag: string) => getAddress("0x" + keccak256(toHex(tag)).slice(26));
// throwaway keys made per test run: no key material lives in the repository
const posterKey = generatePrivateKey();
const vetoerKey = generatePrivateKey();
const settlement = addr("settlement");

const file = (over: Record<string, unknown> = {}) => ({
  chainId: 8453,
  verified: true,
  network: "base",
  contracts: { CLDTokenMainnet: addr("token"), CloudanaSettlementMainnet: settlement },
  roles: { safe: addr("safe"), guardian: addr("safe"), poster: privateKeyToAccount(posterKey).address, vetoer: privateKeyToAccount(vetoerKey).address },
  ...over,
});
const mainnetEnv = (over: Partial<Env> = {}): Env => ({
  API_URL: "https://api.example",
  CHAIN_ID: "8453",
  RPC_URL: "https://sepolia.base.org",
  RPC_URL_8453: "https://mainnet.base.org",
  POSTER_PRIVATE_KEY: posterKey,
  INTERNAL_API_KEY: "test-internal",
  VETOER_PRIVATE_KEY: vetoerKey,
  ...over,
});

describe("config: testnet (v2) is unchanged", () => {
  it("84532 uses RPC_URL and SETTLEMENT_ADDRESS, no vetoer, no addresses file", () => {
    const cfg = loadConfig(
      { API_URL: "https://api.example", CHAIN_ID: "84532", RPC_URL: "https://sepolia.base.org", SETTLEMENT_ADDRESS: settlement, POSTER_PRIVATE_KEY: posterKey, INTERNAL_API_KEY: "k", CLAIM_CHUNK: "250" },
      null,
    );
    expect(cfg).toMatchObject({ kind: "v2", chainId: 84532, rpcUrl: "https://sepolia.base.org", settlement, claimChunk: 250 });
    expect(cfg.vetoerKey).toBeUndefined();
  });

  it("accepts a key without the 0x prefix (as MetaMask exports it)", () => {
    const env = { API_URL: "x", CHAIN_ID: "84532", RPC_URL: "y", SETTLEMENT_ADDRESS: settlement, INTERNAL_API_KEY: "k" };
    expect(loadConfig({ ...env, POSTER_PRIVATE_KEY: ` ${posterKey.slice(2)}\n` }, null).posterKey).toBe(posterKey);
    expect(loadConfig({ ...env, POSTER_PRIVATE_KEY: posterKey }, null).posterKey).toBe(posterKey);
  });

  it("still requires its bindings", () => {
    expect(() => loadConfig({ API_URL: "x", CHAIN_ID: "84532", RPC_URL: "y", POSTER_PRIVATE_KEY: posterKey, INTERNAL_API_KEY: "k" }, null)).toThrow(/SETTLEMENT_ADDRESS/);
  });
});

describe("config: Base mainnet (8453)", () => {
  it("refuses to start without shared/addresses.base.json, with a clear message", () => {
    expect(() => loadConfig(mainnetEnv(), null)).toThrow(/shared\/addresses\.base\.json is not in this build.*Refusing to start on Base mainnet/);
  });

  it.skipIf(baseAddresses !== null)("the build has no addresses file yet, so the default config refuses 8453", () => {
    expect(() => loadConfig(mainnetEnv())).toThrow(/Refusing to start on Base mainnet/);
  });

  it("takes the settlement from the file, the mainnet RPC and both keys", () => {
    const cfg = loadConfig(mainnetEnv({ POSTER_MIN_BALANCE_ETH: "0.01" }), file());
    expect(cfg).toMatchObject({ kind: "mainnet", chainId: 8453, rpcUrl: "https://mainnet.base.org", settlement, vetoerKey, minBalanceWei: parseEther("0.01") });
    expect(loadConfig(mainnetEnv(), file()).minBalanceWei).toBe(parseEther("0.005"));
  });

  it("refuses an unverified file, a file for another chain, or one without the addresses", () => {
    expect(() => loadConfig(mainnetEnv(), file({ verified: false }))).toThrow(/verified != true/);
    expect(() => loadConfig(mainnetEnv(), file({ chainId: 84532 }))).toThrow(/is for chain 84532/);
    expect(() => loadConfig(mainnetEnv(), file({ contracts: {} }))).toThrow(/lacks contracts.CloudanaSettlementMainnet/);
  });

  it("never falls back to the testnet RPC_URL", () => {
    expect(() => loadConfig(mainnetEnv({ RPC_URL_8453: undefined }), file())).toThrow(/RPC_URL_8453/);
  });

  it("requires the vetoer secret", () => {
    expect(() => loadConfig(mainnetEnv({ VETOER_PRIVATE_KEY: undefined }), file())).toThrow(/VETOER_PRIVATE_KEY/);
  });

  it("refuses keys that do not hold the deployed roles (e.g. the testnet poster key left in place), without printing keys", () => {
    const other = generatePrivateKey();
    let msg = "";
    try { loadConfig(mainnetEnv({ POSTER_PRIVATE_KEY: other }), file()); } catch (e: any) { msg = e.message; }
    expect(msg).toMatch(/POSTER_PRIVATE_KEY is for 0x[0-9a-fA-F]{40}, but the mainnet poster is/);
    expect(msg).not.toContain(other.slice(2));
    expect(() => loadConfig(mainnetEnv({ VETOER_PRIVATE_KEY: posterKey }), file())).toThrow(/VETOER_PRIVATE_KEY is for/);
  });

  it("refuses one key for both roles, and a bad WATCH_UNVERIFIED_PASSES", () => {
    const me = privateKeyToAccount(posterKey).address;
    const same = file({ roles: { poster: me, vetoer: me } });
    expect(() => loadConfig(mainnetEnv({ VETOER_PRIVATE_KEY: posterKey }), same)).toThrow(/same key/);
    expect(() => loadConfig(mainnetEnv({ WATCH_UNVERIFIED_PASSES: "0" }), file())).toThrow(/WATCH_UNVERIFIED_PASSES/);
    expect(loadConfig(mainnetEnv({ WATCH_UNVERIFIED_PASSES: "5" }), file()).unverifiedPasses).toBe(5);
  });

  it("refuses a SETTLEMENT_ADDRESS that disagrees with the file", () => {
    expect(() => loadConfig(mainnetEnv({ SETTLEMENT_ADDRESS: addr("other") }), file())).toThrow(/differs from shared\/addresses.base.json/);
    expect(loadConfig(mainnetEnv({ SETTLEMENT_ADDRESS: settlement.toLowerCase() }), file()).settlement).toBe(settlement);
  });
});

describe("generated addresses module", () => {
  it("is in sync with shared/addresses.base.json (run `npm run sync-addresses` in keeper/ after the deploy writes it)", async () => {
    // node built-ins through `any`: the keeper is typed for Workers (no @types/node)
    const fs: any = await import(/* @vite-ignore */ "node:fs" as string);
    const shared = new URL("../../shared/addresses.base.json", (import.meta as any).url);
    const expected = fs.existsSync(shared) ? JSON.parse(fs.readFileSync(shared, "utf8")) : null;
    expect(baseAddresses).toEqual(expected);
  });
});
