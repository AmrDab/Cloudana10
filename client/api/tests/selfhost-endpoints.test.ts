/**
 * Endpoint lists (API_URLS, RELAY_URLS): GET /v1/network publishes `endpoints` only when set (production output is
 * unchanged without them); the relay ticket carries `urls` with `url` its first entry.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { randomBytes } from "node:crypto";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { getEnv, resetEnv } from "../src/config/env.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";

let app: ReturnType<typeof buildApp>;
let seq = 0;
const call = (path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.78.0.${++seq % 250}`);
  return app.request(path, { ...init, headers });
};
function setEnv(vars: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnv();
}

async function ticket(node: PrivateKeyAccount) {
  const path = "/v1/nodes/relay/ticket";
  const body = "{}";
  const ts = String(Date.now());
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const signature = await node.signMessage({ message: nodeSigningMessage("POST", path, ts, body, nonce) });
  return call(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Node": node.address, "X-Node-Timestamp": ts, "X-Nonce": nonce, "X-Node-Signature": signature }, body });
}

beforeAll(async () => {
  await setupV1Db({ RELAY_TICKET_SECRET: randomBytes(32).toString("hex") });
  app = buildApp({ runtime: "node" });
});
afterEach(() => setEnv({ API_URLS: undefined, RELAY_URLS: undefined }));

describe("GET /v1/network endpoints", () => {
  it("is absent without API_URLS / RELAY_URLS", async () => {
    const body = await (await call("/v1/network")).json();
    expect(body.status).toBe("success");
    expect(body).not.toHaveProperty("endpoints");
  });

  it("lists both, in order, signed with the rest", async () => {
    setEnv({ API_URLS: "https://api.example.org, https://api2.example.org", RELAY_URLS: "wss://relay.example.org/connect,wss://relay2.example.org/connect" });
    const body = await (await call("/v1/network")).json();
    expect(body.endpoints).toEqual({
      api: ["https://api.example.org", "https://api2.example.org"],
      relay: ["wss://relay.example.org/connect", "wss://relay2.example.org/connect"],
    });
    expect(body).toHaveProperty("signature");
  });

  it("one list alone leaves the other empty; a bad entry is refused at start-up", () => {
    setEnv({ API_URLS: "https://api.example.org" });
    expect(getEnv().API_URLS).toEqual(["https://api.example.org"]);
    expect(getEnv().RELAY_URLS).toBeUndefined();
    setEnv({ RELAY_URLS: "https://not-a-websocket.example.org" });
    expect(() => getEnv()).toThrow(/RELAY_URLS/);
    setEnv({ RELAY_URLS: undefined, API_URLS: "ftp://x.example.org" });
    expect(() => getEnv()).toThrow(/API_URLS/);
  });
});

describe("POST /v1/nodes/relay/ticket urls", () => {
  it("adds urls (url = the first) with RELAY_URLS; without it only url = RELAY_URL", async () => {
    const node = privateKeyToAccount(generatePrivateKey());
    const announce = "/v1/nodes/announce";
    const body = JSON.stringify({ manifest: { cpuThreads: 8, ramGB: 16, gpus: [], os: "linux" }, benchmarkMmacPerSec: 100, workTypes: ["matmul"] });
    const ts = String(Date.now());
    const nonce = crypto.randomUUID().replace(/-/g, "");
    const signature = await node.signMessage({ message: nodeSigningMessage("POST", announce, ts, body, nonce) });
    expect((await call(announce, { method: "POST", headers: { "Content-Type": "application/json", "X-Node": node.address, "X-Node-Timestamp": ts, "X-Nonce": nonce, "X-Node-Signature": signature }, body })).status).toBe(200);
    await getD1().prepare("UPDATE nodes SET payout = ? WHERE address = ?").bind("0x" + "e".repeat(40), node.address.toLowerCase()).run();

    const plain = await (await ticket(node)).json();
    expect(plain.url).toBe(getEnv().RELAY_URL);
    expect(plain).not.toHaveProperty("urls");

    setEnv({ RELAY_URLS: "wss://relay-a.example.org/connect, wss://relay-b.example.org/connect" });
    const listed = await (await ticket(node)).json();
    expect(listed).toMatchObject({ status: "success", url: "wss://relay-a.example.org/connect", urls: ["wss://relay-a.example.org/connect", "wss://relay-b.example.org/connect"] });
    expect(typeof listed.ticket).toBe("string");
  });
});
