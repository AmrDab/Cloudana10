/**
 * Automatic agent updates (node-agent/README.md "Automatic updates"): RECOMMENDED_AGENT_VERSION is offered as the
 * signed heartbeat key `agentUpdate` only to nodes that announced `auto-update` and run an older agent; never a lower
 * version, never to agents that would not verify the key, never when unset or malformed. The agent's own verifier
 * accepts the body; without the key (a tampered response) the signature fails.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { nodeSigningMessage } from "../src/middleware/node-auth.js";
import { AUTO_UPDATE_CAPABILITY, agentUpdateFor, recommendedAgentVersion } from "../src/services/instruction-signing.service.js";
import { NonceLru, verifyInstruction } from "../../../node-agent/src/instructions.ts";

const SIGNING_KEY = generatePrivateKey();
const SIGNER = privateKeyToAccount(SIGNING_KEY).address;
let app: ReturnType<typeof buildApp>;
let seq = 0;

async function signed(node: PrivateKeyAccount, path: string, payload: unknown = {}) {
  const body = JSON.stringify(payload);
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString("hex");
  const signature = await node.signMessage({ message: nodeSigningMessage("POST", path, ts, body, nonce) });
  return app.request(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "X-Node": node.address, "X-Node-Timestamp": ts, "X-Nonce": nonce, "X-Node-Signature": signature,
      "cf-connecting-ip": `10.72.${Math.floor(seq / 250) % 250}.${seq++ % 250}`,
    },
    body,
  });
}

async function node(workTypes: string[], agentVersion: string) {
  const n = privateKeyToAccount(generatePrivateKey());
  const res = await signed(n, "/v1/nodes/announce", {
    manifest: { cpuThreads: 8, ramGB: 16, gpus: [], os: "linux" },
    benchmarkMmacPerSec: 100,
    workTypes,
    publicHost: "127.0.0.1",
    agentVersion,
  });
  expect(res.status).toBe(200);
  await getD1().prepare("UPDATE nodes SET payout = ?, last_seen = ? WHERE address = ?").bind("0x" + "f".repeat(40), Date.now(), n.address.toLowerCase()).run();
  return n;
}

async function beat(n: PrivateKeyAccount, agentVersion: string) {
  const res = await signed(n, "/v1/nodes/heartbeat", { agentVersion });
  expect(res.status).toBe(200);
  return res.json();
}

/** The body agent 1.16.0 verifies (node-agent/src/index.ts): optional keys only when present. */
const agentBody = (hb: any) => ({
  assignment: hb.assignment ?? null,
  deployments: hb.deployments,
  ...(Array.isArray(hb.storage) ? { storage: hb.storage } : {}),
  ...(Array.isArray(hb.egress) ? { egress: hb.egress } : {}),
  ...(hb.agentUpdate && typeof hb.agentUpdate === "object" ? { agentUpdate: hb.agentUpdate } : {}),
});

beforeAll(async () => {
  await setupV1Db({ DEV_MODE: "true", INSTRUCTION_SIGNING_KEY: SIGNING_KEY });
  app = buildApp({ runtime: "node" });
});

afterEach(() => {
  delete process.env.RECOMMENDED_AGENT_VERSION;
});

describe("agentUpdate", () => {
  it("goes signed to an auto-update node on an older agent; the agent's verifier accepts it and a stripped body fails", async () => {
    process.env.RECOMMENDED_AGENT_VERSION = "1.16.0";
    const n = await node(["matmul", "hosting", AUTO_UPDATE_CAPABILITY], "1.15.0");
    const row = await getD1().prepare("SELECT work_types FROM nodes WHERE address = ?").bind(n.address.toLowerCase()).first<{ work_types: string }>();
    expect(JSON.parse(row!.work_types)).toContain(AUTO_UPDATE_CAPABILITY); // announce keeps the capability

    const hb = await beat(n, "1.15.0");
    expect(hb.agentUpdate).toEqual({ version: "1.16.0" });
    expect(await verifyInstruction(hb, n.address, agentBody(hb), SIGNER, new NonceLru())).toEqual({ ok: true });
    const { agentUpdate: _dropped, ...without } = agentBody(hb);
    expect((await verifyInstruction(hb, n.address, without, SIGNER, new NonceLru())).ok).toBe(false);
    // A pushed version the API did not sign fails too.
    expect((await verifyInstruction(hb, n.address, { ...agentBody(hb), agentUpdate: { version: "6.6.6" } }, SIGNER, new NonceLru())).ok).toBe(false);
  });

  it("is never offered at or above the recommendation, nor without the capability, nor when unset or malformed", async () => {
    process.env.RECOMMENDED_AGENT_VERSION = "1.16.0";
    const capable = await node(["matmul", AUTO_UPDATE_CAPABILITY], "1.16.0");
    expect("agentUpdate" in (await beat(capable, "1.16.0"))).toBe(false); // same version
    expect("agentUpdate" in (await beat(capable, "1.17.2"))).toBe(false); // newer: never a downgrade
    expect((await beat(capable, "1.9.9")).agentUpdate).toEqual({ version: "1.16.0" }); // numeric order, not string order

    // An agent without the capability (≤ 1.15.0, or opted out) would fail to verify the key: its body stays as it was.
    const old = await node(["matmul", "hosting"], "1.15.0");
    const hb = await beat(old, "1.15.0");
    expect("agentUpdate" in hb).toBe(false);
    expect(Object.keys(hb).filter((k) => ["assignment", "deployments", "storage", "egress", "agentUpdate"].includes(k)).sort()).toEqual(["assignment", "deployments"]);

    for (const v of ["", "latest", "v1.17.0", "1.17", "1.17.0-rc1", " 1.17.0x"]) {
      process.env.RECOMMENDED_AGENT_VERSION = v;
      expect("agentUpdate" in (await beat(capable, "1.0.0")), JSON.stringify(v)).toBe(false);
    }
    delete process.env.RECOMMENDED_AGENT_VERSION;
    expect("agentUpdate" in (await beat(capable, "1.0.0"))).toBe(false);
  });

  it("agentUpdateFor and recommendedAgentVersion", () => {
    process.env.RECOMMENDED_AGENT_VERSION = " 1.16.0 ";
    expect(recommendedAgentVersion()).toBe("1.16.0");
    const caps = JSON.stringify(["matmul", AUTO_UPDATE_CAPABILITY]);
    expect(agentUpdateFor("1.15.3", caps)).toEqual({ version: "1.16.0" });
    expect(agentUpdateFor("1.16.0", caps)).toBeNull();
    expect(agentUpdateFor("2.0.0", caps)).toBeNull();
    expect(agentUpdateFor(null, caps)).toBeNull();
    expect(agentUpdateFor("garbage", caps)).toBeNull();
    expect(agentUpdateFor("1.15.0", JSON.stringify(["matmul"]))).toBeNull();
    expect(agentUpdateFor("1.15.0", null)).toBeNull();
    expect(agentUpdateFor("1.15.0", "not json")).toBeNull();
  });
});
