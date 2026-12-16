/**
 * Mainnet mode (tasks/todo.md M3): CHAIN_ID 8453 or CHAIN_NETWORK "base" forces the mainnet values, whatever the
 * environment says; testnet keeps every value as configured. The fresh-database guard: mainnet-guard.test.ts.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { getEnv, isMainnet, MAINNET_OVERRIDES, resetEnv } from "../src/config/env.js";
import { getKV } from "../src/lib/storage.js";
import { buildApp } from "../src/app.js";
import { generateToken } from "../src/middleware/auth.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { bestFitGraceMs, BEST_FIT_GRACE_MS } from "../src/services/deployment-duties.service.js";
import { DEPOSIT_CURSOR_KEY, runDepositWatcher } from "../src/services/deposit-watcher.service.js";
import { laneBBudget, scheduleAllowanceUcld, setAllowanceSource } from "../src/services/chain-allowance.service.js";

const KEYS = ["CHAIN_ID", "CHAIN_NETWORK", "GENESIS_TIMESTAMP", "SETTLEMENT_ADDRESS", "CHAIN_RPC_URL", ...Object.keys(MAINNET_OVERRIDES)];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  setAllowanceSource(null);
  resetEnv();
});

const withEnv = (vars: Record<string, string>) => {
  Object.assign(process.env, vars);
  resetEnv();
  return getEnv();
};

const TESTNET_VALUES = {
  TESTNET_CREDITS: "true", DEV_MODE: "true", STRIPE_ENABLED: "true", EPOCH_SECONDS: "3600", VEST_B_SECONDS: "3600",
  CLUSTER_N_MIN: "3", CLUSTER_S_CAP: "0.5", NODE_ACTIVE_SECONDS: "45", RELAY_FRESH_SECONDS: "45",
};

describe("mainnet config", () => {
  it("testnet keeps every configured value", () => {
    const env = withEnv(TESTNET_VALUES);
    expect(isMainnet(env)).toBe(false);
    expect(env).toMatchObject({ TESTNET_CREDITS: true, DEV_MODE: true, STRIPE_ENABLED: true, EPOCH_SECONDS: 3600, VEST_B_SECONDS: 3600, CLUSTER_N_MIN: 3, CLUSTER_S_CAP: 0.5, NODE_ACTIVE_SECONDS: 45 });
    expect(bestFitGraceMs()).toBe(BEST_FIT_GRACE_MS);
  });

  it("CHAIN_ID 8453 forces test credits, DEV_MODE and cards off, daily epochs, a 7-day vest, N_MIN 5 / S_CAP 0.34, 30 s beats", () => {
    const env = withEnv({ ...TESTNET_VALUES, CHAIN_ID: "8453" });
    expect(isMainnet(env)).toBe(true);
    expect(env).toMatchObject({
      CHAIN_ID: 8453, CHAIN_NETWORK: "base", TESTNET_CREDITS: false, DEV_MODE: false, STRIPE_ENABLED: false, EPOCH_SECONDS: 86_400,
      VEST_B_SECONDS: 604_800, CLUSTER_N_MIN: 5, CLUSTER_S_CAP: 0.34, NODE_ACTIVE_SECONDS: 90, RELAY_FRESH_SECONDS: 90,
    });
    expect(bestFitGraceMs()).toBe(60_000);
  });

  it("CHAIN_NETWORK base alone is mainnet; a half-switched pair is refused", () => {
    expect(withEnv({ CHAIN_NETWORK: "base" }).CHAIN_ID).toBe(8453);
    delete process.env.CHAIN_NETWORK;
    expect(() => withEnv({ CHAIN_NETWORK: "base", CHAIN_ID: "84532" })).toThrow(/CHAIN_ID/);
    expect(() => withEnv({ CHAIN_NETWORK: "baseSepolia", CHAIN_ID: "8453" })).toThrow(/CHAIN_NETWORK/);
  });
});

describe("mainnet subsidy budget: the chain's allowance(epoch), else the schedule", () => {
  const WEI = 10n ** 12n;

  it("the schedule: 4 % of 100M genesis a year for years 0–3, halving every 4 years, 1 % floor, per daily epoch", () => {
    const genesis = 1_800_000_000;
    const day = 86_400;
    const epochAt = (years: number) => Math.floor((genesis + years * 365 * day) / day) + 1;
    expect(scheduleAllowanceUcld(epochAt(0), genesis, day)).toBe(10_958_904_109); // 4M CLD / 365
    expect(scheduleAllowanceUcld(epochAt(3), genesis, day)).toBe(10_958_904_109);
    expect(scheduleAllowanceUcld(epochAt(4), genesis, day)).toBe(5_479_452_054); // 2M / 365
    expect(scheduleAllowanceUcld(epochAt(8), genesis, day)).toBe(2_739_726_027); // 1M / 365, the floor
    expect(scheduleAllowanceUcld(epochAt(40), genesis, day)).toBe(2_739_726_027);
    expect(scheduleAllowanceUcld(Math.floor(genesis / day) - 5, genesis, day)).toBe(10_958_904_109); // before genesis: year 0
  });

  it("uses the whole chain allowance (the env budget is ignored), falls back to GENESIS_TIMESTAMP, else refuses", async () => {
    await setupV1Db({ CHAIN_ID: "8453", EPOCH_SUBSIDY_BUDGET_UCLD: "1000" });
    setAllowanceSource(async () => 5_000_000n * WEI);
    expect(await laneBBudget(20_000)).toBe(5_000_000);
    setAllowanceSource(async () => {
      throw new Error("rpc down");
    });
    await expect(laneBBudget(20_000)).rejects.toThrow(/GENESIS_TIMESTAMP/);
    withEnv({ GENESIS_TIMESTAMP: String(20_000 * 86_400) });
    expect(await laneBBudget(20_000)).toBe(10_958_904_109);
    setAllowanceSource(null);
    expect(await laneBBudget(20_000)).toBe(10_958_904_109); // no chain configured: the schedule
  });
});

describe("mainnet routes", () => {
  let ipSeq = 0;
  const call = (app: ReturnType<typeof buildApp>, path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", `10.9.0.${ipSeq++ % 250}`);
    return app.request(path, { ...init, headers });
  };

  it("/v1/dev/credits is 404 on mainnet even with DEV_MODE and TESTNET_CREDITS set", async () => {
    await setupV1Db({ CHAIN_ID: "8453", DEV_MODE: "true", TESTNET_CREDITS: "true" });
    const app = buildApp({ runtime: "node" });
    const jwt = await generateToken("0x" + "d7".repeat(20));
    const res = await call(app, "/v1/dev/credits", { method: "POST", headers: { Authorization: `Bearer ${jwt}` } });
    expect(res.status).toBe(404);
  });

  it("refund routes are 404 on testnet", async () => {
    await setupV1Db({ DEV_MODE: "true" });
    const app = buildApp({ runtime: "node" });
    const auth = { Authorization: `Bearer ${await generateToken("0x" + "d8".repeat(20))}`, "Content-Type": "application/json" };
    expect((await call(app, "/v1/payments/refunds", { headers: auth })).status).toBe(404);
    expect((await call(app, "/v1/payments/refunds", { method: "POST", headers: auth, body: JSON.stringify({ amountUcld: 1 }) })).status).toBe(404);
  });

  async function heartbeat(app: ReturnType<typeof buildApp>, node: PrivateKeyAccount) {
    const signed = async (path: string, payload: unknown) => {
      const body = JSON.stringify(payload);
      const ts = String(Date.now());
      const nonce = randomBytes(16).toString("hex");
      const signature = await node.signMessage({ message: nodeSigningMessage("POST", path, ts, body, nonce) });
      return call(app, path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Node": node.address, "X-Node-Timestamp": ts, "X-Nonce": nonce, "X-Node-Signature": signature },
        body,
      });
    };
    const announced = await signed("/v1/nodes/announce", {
      manifest: { cpuThreads: 8, ramGB: 16, gpus: [], os: "test" },
      benchmarkMmacPerSec: 100,
      workTypes: ["matmul"],
      pubkey: node.publicKey.slice(2),
      agentVersion: "1.5.0",
    });
    expect(announced.status).toBe(200);
    const res = await signed("/v1/nodes/heartbeat", { agentVersion: "1.5.0" });
    expect(res.status).toBe(200);
    return res.json();
  }

  it("the heartbeat tells mainnet agents to beat every 30 s; testnet's answer has no such field", async () => {
    await setupV1Db({ CHAIN_ID: "8453" });
    expect((await heartbeat(buildApp({ runtime: "node" }), privateKeyToAccount(generatePrivateKey()))).heartbeatSeconds).toBe(30);
    for (const k of ["CHAIN_ID", "CHAIN_NETWORK"]) delete process.env[k];
    await setupV1Db({});
    expect((await heartbeat(buildApp({ runtime: "node" }), privateKeyToAccount(generatePrivateKey())))).not.toHaveProperty("heartbeatSeconds");
  });

  it("the deposit watcher keeps a mainnet cursor apart from testnet's", async () => {
    await setupV1Db({ CHAIN_ID: "8453" });
    await getKV().put(DEPOSIT_CURSOR_KEY, "999999"); // a Sepolia cursor in a shared namespace
    const res = await runDepositWatcher({ latestBlock: async () => 120n, deposits: async () => [] });
    expect(res.cursor).toBe("110"); // first mainnet run: the head minus confirmations, not the Sepolia block
    expect(await getKV().get(`${DEPOSIT_CURSOR_KEY}:8453`)).toBe("110");
    expect(await getKV().get(DEPOSIT_CURSOR_KEY)).toBe("999999");
  });
});
