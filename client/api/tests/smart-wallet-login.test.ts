/**
 * Smart-wallet sign-in (routes/v1/auth.ts): a plain wallet's signature is checked offline; any other goes to the
 * chain (viem's public client verifyMessage: ERC-1271, ERC-6492), time-boxed, only when an RPC is configured. The
 * nonce is spent before the check either way. The chain client is mocked here.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";

const chain = vi.hoisted(() => ({ verifyMessage: vi.fn(), created: [] as unknown[] }));
vi.mock("viem", async (importOriginal) => {
  const real = await importOriginal<typeof import("viem")>();
  return {
    ...real,
    createPublicClient: (opts: unknown) => {
      chain.created.push(opts);
      return { verifyMessage: chain.verifyMessage };
    },
  };
});

import { setupV1Db } from "./helpers/v1-db.js";
import { buildApp } from "../src/app.js";
import { resetEnv } from "../src/config/env.js";

let app: ReturnType<typeof buildApp>;
let seq = 0;
const call = (path: string, init: RequestInit = {}) => {
  const h = new Headers(init.headers);
  h.set("cf-connecting-ip", `192.0.2.${++seq % 250}`);
  return app.request(path, { ...init, headers: h });
};
const SMART_WALLET = "0x" + "5".repeat(40);
async function nonce(address: string): Promise<string> {
  const res = await call(`/v1/auth/nonce?address=${address}`);
  return (await res.json()).message as string;
}
const login = (address: string, message: string, signature: string) =>
  call("/v1/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ address, message, signature }) });
/** A well-formed signature by some other key: not the smart wallet's own (it has none), so only the chain can say. */
const ownerSigns = (message: string) => privateKeyToAccount(generatePrivateKey()).signMessage({ message });
const withRpc = (url: string | undefined) => {
  if (url) process.env.CHAIN_RPC_URL = url;
  else delete process.env.CHAIN_RPC_URL;
  delete process.env.RPC_URL;
  resetEnv();
};

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true" });
  app = buildApp({ runtime: "node" });
});
beforeEach(() => {
  chain.verifyMessage.mockReset();
  chain.created.length = 0;
  withRpc("https://rpc.example.org");
});
afterEach(() => vi.useRealTimers());

describe("POST /v1/auth/login", () => {
  it("a plain wallet signs in offline: the chain is never asked", async () => {
    const eoa = privateKeyToAccount(generatePrivateKey());
    const message = await nonce(eoa.address);
    const res = await login(eoa.address, message, await eoa.signMessage({ message }));
    expect(res.status).toBe(200);
    expect((await res.json()).address).toBe(eoa.address.toLowerCase());
    expect(chain.verifyMessage).not.toHaveBeenCalled();
  });

  it("a smart wallet signs in when the chain says its signature is valid (ERC-1271 / ERC-6492)", async () => {
    chain.verifyMessage.mockResolvedValue(true);
    const message = await nonce(SMART_WALLET);
    const signature = await ownerSigns(message);
    const res = await login(SMART_WALLET, message, signature);
    expect(res.status).toBe(200);
    expect((await res.json()).address).toBe(SMART_WALLET);
    expect(chain.verifyMessage).toHaveBeenCalledWith({ address: SMART_WALLET, message, signature });
    expect(chain.created[0]).toMatchObject({ chain: { id: 84532 } });
  });

  it("is refused when the wallet contract rejects the signature, and the nonce is spent", async () => {
    chain.verifyMessage.mockResolvedValue(false);
    const message = await nonce(SMART_WALLET);
    const signature = await ownerSigns(message);
    expect((await login(SMART_WALLET, message, signature)).status).toBe(401);
    chain.verifyMessage.mockResolvedValue(true);
    const again = await login(SMART_WALLET, message, signature);
    expect(again.status).toBe(401);
    expect((await again.json()).error.message).toMatch(/already-used/);
  });

  it("answers 503 when the chain cannot be read, and the nonce is still spent", async () => {
    chain.verifyMessage.mockRejectedValue(new Error("HTTP request failed"));
    const message = await nonce(SMART_WALLET);
    const signature = await ownerSigns(message);
    const res = await login(SMART_WALLET, message, signature);
    expect(res.status).toBe(503);
    expect((await res.json()).error.message).toMatch(/new sign-in message/);
    expect((await login(SMART_WALLET, message, signature)).status).toBe(401);
  });

  it("gives up on a chain that does not answer within 5 s (503)", async () => {
    chain.verifyMessage.mockReturnValue(new Promise(() => undefined));
    const message = await nonce(SMART_WALLET);
    const signature = await ownerSigns(message);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = login(SMART_WALLET, message, signature);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await pending).status).toBe(503);
  });

  it("without CHAIN_RPC_URL or RPC_URL only plain wallets sign in", async () => {
    withRpc(undefined);
    chain.verifyMessage.mockResolvedValue(true);
    const message = await nonce(SMART_WALLET);
    expect((await login(SMART_WALLET, message, await ownerSigns(message))).status).toBe(401);
    expect(chain.created).toHaveLength(0);
    const eoa = privateKeyToAccount(generatePrivateKey());
    const m2 = await nonce(eoa.address);
    expect((await login(eoa.address, m2, await eoa.signMessage({ message: m2 }))).status).toBe(200);
  });
});
