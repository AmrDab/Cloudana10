/** Sealed secrets from the CLI: what is sealed (shared/sealed.ts v2, bound to the deployment, to the node's checked key) and what is sent. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { open, publicKeyOf, sealedEnvAad, volumeKeyAad } from "../../shared/sealed.js";
import { addressOf, collectSecrets, sealFor } from "../src/secrets.js";
import { run } from "../src/cli.js";

const PRIV = "11".repeat(32);
const PUB = publicKeyOf(PRIV);
const NODE = addressOf(PUB);
const TOKEN = "coder-agent-token-0123456789";

describe("collectSecrets", () => {
  it("takes KEY=VALUE pairs (the value may hold =) and names read from the environment", () => {
    expect(collectSecrets(["A=1", "B=x=y"], ["TOK"], { TOK: "t" })).toEqual({ A: "1", B: "x=y", TOK: "t" });
  });
  it("refuses a bad key, a repeated one, a pair without =, and an unset variable", () => {
    expect(() => collectSecrets(["1A=x"], [], {})).toThrow(/letters, digits and _/);
    expect(() => collectSecrets(["A=1"], ["A"], { A: "2" })).toThrow(/given twice/);
    expect(() => collectSecrets(["A"], [], {})).toThrow(/want KEY=VALUE/);
    expect(() => collectSecrets([], ["TOK"], {})).toThrow(/not set/);
  });
});

describe("sealFor", () => {
  it("derives a node address from its key (private key 1 is 0x7e5f…5bdf)", () => {
    expect(addressOf(publicKeyOf("00".repeat(31) + "01"))).toBe("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
    expect(() => addressOf("02" + "00".repeat(32))).toThrow(/uncompressed/);
  });
  it("seals to the node's key, bound to the deployment: it opens there and under no other deployment's aad", () => {
    const s = sealFor("dep-1", NODE, PUB, { CODER_AGENT_TOKEN: TOKEN });
    expect(s.node).toBe(NODE);
    expect(JSON.parse(open(PRIV, s.sealedEnv, sealedEnvAad("dep-1")))).toEqual({ CODER_AGENT_TOKEN: TOKEN });
    expect(() => open(PRIV, s.sealedEnv, sealedEnvAad("dep-2"))).toThrow();
    expect(() => open("22".repeat(32), s.sealedEnv, sealedEnvAad("dep-1"))).toThrow();
  });
  it("refuses a key that does not derive to the node the API names, and a deployment with no node yet", () => {
    expect(() => sealFor("dep-1", "0x" + "ab".repeat(20), PUB, { A: "1" })).toThrow(/does not belong to node/);
    expect(() => sealFor("dep-1", null, undefined, { A: "1" })).toThrow(/no node yet/);
  });
  it("is the API's and the agent's format: the CLI's shared/sealed.ts opens the API's golden payload (client/api tests/machines.test.ts)", () => {
    const golden =
      "AgRGbX/K5WPlywmg0YcLtYA0SARheHmhSUnPIihfG64/J2coF2w8ZDH47tpFONw3yGXieE86nnfQRPM+QHeX4SeKMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMznwGn6DISiLMaVRE1uA14dwv8bpJsZDxmVK0/keSlIu2V6TGt4/q9ElUEfolH9HN3H4fjStNtCQ/tyEv9LTqrhdz2g3NUusVRg4wAWr4Isck=";
    expect(open(PRIV, golden, volumeKeyAad("golden"))).toBe("ab".repeat(32));
  });
});

describe("cloudana secrets set / start --secret", () => {
  const KEY = "cld_sk_" + "b".repeat(40);
  let server: Server;
  let api = "";
  const seen: { method: string; url: string; body: any }[] = [];
  let polls = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        seen.push({ method: req.method!, url: req.url!, body: raw ? JSON.parse(raw) : undefined });
        const json = (status: number, obj: unknown) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(obj));
        };
        const ws = (id: string, status: string, node: string | null, templateId = "coder-workspace") => ({
          id, name: "ws", kind: "workstation", status, url: null, node, templateId,
        });
        if (req.method === "GET" && req.url === "/v1/templates/coder-workspace") return json(200, { status: "success", data: { id: "coder-workspace", secretEnv: ["CODER_AGENT_TOKEN"] } });
        if (req.method === "GET" && req.url === "/v1/deployments/ws-3") {
          // Queued twice (no node, no key), then assigned to NODE.
          polls++;
          return polls < 3
            ? json(200, { status: "success", deployment: ws("ws-3", "queued", null), events: [] })
            : json(200, { status: "success", deployment: ws("ws-3", "assigned", NODE), events: [], nodePubkey: PUB });
        }
        if (req.method === "GET" && req.url === "/v1/deployments/ws-4") return json(200, { status: "success", deployment: ws("ws-4", "stopped", NODE), events: [], nodePubkey: PUB });
        // An API that hands out a key that is not its node's.
        if (req.method === "GET" && req.url === "/v1/deployments/ws-5") return json(200, { status: "success", deployment: ws("ws-5", "stopped", "0x" + "cd".repeat(20)), events: [], nodePubkey: PUB });
        if (req.method === "PATCH" && req.url === "/v1/deployments/ws-3/secrets") return json(200, { status: "success" });
        if (req.method === "POST" && req.url === "/v1/deployments/ws-4/start") return json(200, { status: "success", deploymentStatus: "assigned" });
        json(500, { status: "error", error: { code: "internal", message: "unexpected" } });
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    api = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => server.close());

  function io() {
    const out: string[] = [];
    const err: string[] = [];
    const env = { CLOUDANA_API: api, CLOUDANA_API_KEY: KEY, CODER_AGENT_TOKEN: TOKEN };
    return { out, err, io: { log: (l: string) => out.push(l), error: (l: string) => err.push(l), sleep: async () => undefined, env } };
  }

  it("secrets set waits for a node, checks the template's keys, seals the value from the environment and PATCHes it", async () => {
    const t = io();
    expect(await run(["secrets", "set", "ws-3", "--secret-env", "CODER_AGENT_TOKEN"], t.io)).toBe(0);
    expect(polls).toBe(3);
    const patch = seen.find((s) => s.method === "PATCH")!;
    expect(patch.body.node).toBe(NODE);
    expect(JSON.parse(open(PRIV, patch.body.sealedEnv, sealedEnvAad("ws-3")))).toEqual({ CODER_AGENT_TOKEN: TOKEN });
    expect(t.out.at(-1)).toBe(`sealed CODER_AGENT_TOKEN to node ${NODE} for ws-3`);
    expect(JSON.stringify([t.out, t.err])).not.toContain(TOKEN);
  });

  it("start --secret-env seals to the node that keeps the volume and sends it with the start", async () => {
    const t = io();
    expect(await run(["start", "ws-4", "--secret-env", "CODER_AGENT_TOKEN"], t.io)).toBe(0);
    const post = seen.find((s) => s.method === "POST" && s.url === "/v1/deployments/ws-4/start")!;
    expect(post.body.node).toBe(NODE);
    expect(JSON.parse(open(PRIV, post.body.sealedEnv, sealedEnvAad("ws-4")))).toEqual({ CODER_AGENT_TOKEN: TOKEN });
    expect(t.out).toEqual(["starting ws-4 again on its node (first hour held); secrets replaced: CODER_AGENT_TOKEN"]);
    expect(JSON.stringify(t.out)).not.toContain(TOKEN);
  });

  it("refuses a key the template does not take, a node key that is not the node's, and nothing to seal; sends nothing", async () => {
    const before = seen.filter((s) => s.method !== "GET").length;
    const wrong = io();
    expect(await run(["start", "ws-4", "--secret", "CODER_TOKEN=x"], wrong.io)).toBe(1);
    expect(wrong.err[0]).toBe("the coder-workspace template takes CODER_AGENT_TOKEN sealed, not CODER_TOKEN");
    const swapped = io();
    expect(await run(["start", "ws-5", "--secret-env", "CODER_AGENT_TOKEN"], swapped.io)).toBe(1);
    expect(swapped.err[0]).toMatch(/does not belong to node 0xcdcd/);
    const none = io();
    expect(await run(["secrets", "set", "ws-3"], none.io)).toBe(2);
    expect(seen.filter((s) => s.method !== "GET").length).toBe(before);
  });
});
