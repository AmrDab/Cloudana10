/**
 * STORAGE_KEK rotation: with STORAGE_KEK_OLD set, values sealed under the old key still open (webhook secrets; pending
 * storage copies are handed out under the key their root was made with), and POST /v1/admin/rekey moves every value to
 * STORAGE_KEK, idempotently. Keys are generated per run.
 */
import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { createHmac, randomBytes } from "node:crypto";
import { buildApp } from "../src/app.js";
import { getD1 } from "../src/lib/storage.js";
import { resetEnv } from "../src/config/env.js";
import { memoryArtifacts, setArtifactStore } from "../src/lib/artifacts.js";
import { sendTestEvent, setWebhook } from "../src/services/webhooks.service.js";
import { downloadCopy, encryptCopy, masterKey, type CopyKeyRef } from "../src/services/storage.service.js";
import { merkleRoot } from "../../../shared/storage-proof.js";

const INTERNAL = randomBytes(32).toString("hex");
const newKek = () => randomBytes(32).toString("base64");
let app: ReturnType<typeof buildApp>;

function useKeys(current: string | undefined, old?: string) {
  if (current === undefined) delete process.env.STORAGE_KEK;
  else process.env.STORAGE_KEK = current;
  if (old === undefined) delete process.env.STORAGE_KEK_OLD;
  else process.env.STORAGE_KEK_OLD = old;
  resetEnv();
}
const rekey = async (key = INTERNAL) => app.request("/v1/admin/rekey", { method: "POST", headers: { "X-Internal-Key": key, "cf-connecting-ip": "10.79.0.1" } });

/** The secret the webhook test send signs with, recovered from its signature, or the delivery error. */
async function signsWith(owner: string, secret: string): Promise<boolean | string> {
  let header: string | null = null;
  let body = "";
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    header = new Headers(init.headers).get("Cloudana-Signature");
    body = String(init.body);
    return new Response("ok");
  });
  const r = await sendTestEvent(owner);
  if (!r?.ok) return r?.error ?? "no webhook";
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header!)!;
  return v1 === createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
}

beforeAll(async () => {
  await setupV1Db({ INTERNAL_API_KEY: INTERNAL, DEV_MODE: "false" });
  app = buildApp({ runtime: "node" });
});
beforeEach(async () => {
  await getD1().prepare("DELETE FROM account_webhooks").run();
  await getD1().prepare("DELETE FROM storage_copies").run();
});
afterEach(() => {
  vi.unstubAllGlobals();
  setArtifactStore(null);
  useKeys(undefined);
});

describe("webhook secrets", () => {
  it("open under STORAGE_KEK_OLD during the rotation, and are moved by /v1/admin/rekey", async () => {
    const [k1, k2] = [newKek(), newKek()];
    useKeys(k1);
    const owners = Array.from({ length: 3 }, (_, i) => "0x" + String(i + 1).repeat(40));
    const secrets: string[] = [];
    for (const o of owners) secrets.push((await setWebhook(o, "https://hooks.example.com/x"))!.secret!);

    // The key changed, the old one is gone: nothing opens.
    useKeys(k2);
    expect(await signsWith(owners[0], secrets[0])).toMatch(/cannot be opened/);
    // During the rotation: the old key still opens it.
    useKeys(k2, k1);
    expect(await signsWith(owners[0], secrets[0])).toBe(true);

    // One webhook registered after the switch is already under the new key.
    const late = "0x" + "9".repeat(40);
    const lateSecret = (await setWebhook(late, "https://hooks.example.com/y"))!.secret!;

    const res = await rekey();
    expect(res.status).toBe(200);
    expect((await res.json()).webhooks).toEqual({ current: 1, rekeyed: 3, unopenable: 0 });
    // Idempotent.
    expect((await (await rekey()).json()).webhooks).toEqual({ current: 4, rekeyed: 0, unopenable: 0 });

    // STORAGE_KEK_OLD can go: every secret opens under the new key alone, unchanged.
    useKeys(k2);
    for (const [i, o] of owners.entries()) expect(await signsWith(o, secrets[i])).toBe(true);
    expect(await signsWith(late, lateSecret)).toBe(true);
  });

  it("counts what neither key opens; needs the internal key and STORAGE_KEK", async () => {
    useKeys(newKek());
    await setWebhook("0x" + "4".repeat(40), "https://hooks.example.com/z");
    useKeys(newKek(), newKek());
    expect((await (await rekey()).json()).webhooks).toEqual({ current: 0, rekeyed: 0, unopenable: 1 });
    expect((await rekey("wrong".repeat(8))).status).toBe(401);
    useKeys(undefined);
    expect((await rekey()).status).toBe(503);
  });
});

describe("pending storage copies", () => {
  const NODE = "0x" + "5".repeat(40);
  const plain = new TextEncoder().encode(JSON.stringify({ n: 2, matrixA: [1, 2, 3, 4] }).repeat(3000)); // > one 64 KiB leaf

  async function placeUnder(kek: string, fetches = 0): Promise<CopyKeyRef & { root: string }> {
    useKeys(kek);
    const c: CopyKeyRef = { id: crypto.randomUUID(), object_id: `jobs/${crypto.randomUUID()}.json`, copy_idx: 0, nonce: randomBytes(8).toString("hex") };
    const root = await merkleRoot(await encryptCopy(plain, c, (await masterKey())!));
    await getD1()
      .prepare("INSERT INTO storage_copies (id, object_id, copy_idx, node, nonce, root, state, fetches, assigned_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)")
      .bind(c.id, c.object_id, c.copy_idx, NODE, c.nonce, root, fetches, Date.now())
      .run();
    return { ...c, root };
  }
  const rootOf = async (id: string) => (await getD1().prepare("SELECT root FROM storage_copies WHERE id = ?").bind(id).first<{ root: string }>())!.root;

  it("a copy placed before the rotation is handed out under the key its root describes", async () => {
    const store = memoryArtifacts();
    setArtifactStore(store);
    const [k1, k2] = [newKek(), newKek()];
    const copy = await placeUnder(k1);
    await store.put(copy.object_id, plain);
    useKeys(k2, k1);
    const r = await downloadCopy(NODE, copy.id);
    expect(r.ok).toBe(true);
    if (r.ok) expect(await merkleRoot(r.body)).toBe(copy.root);
  });

  it("rekey gives never-downloaded copies their root under the new key; downloaded ones wait", async () => {
    const store = memoryArtifacts();
    setArtifactStore(store);
    const [k1, k2] = [newKek(), newKek()];
    const fresh = await placeUnder(k1);
    const fetched = await placeUnder(k1, 1);
    const gone = await placeUnder(k1);
    await store.put(fresh.object_id, plain);
    await store.put(fetched.object_id, plain);
    const current = await placeUnder(k2);
    await store.put(current.object_id, plain);

    useKeys(k2, k1);
    expect((await (await rekey()).json()).storageCopies).toEqual({ current: 1, rekeyed: 1, inFlight: 1, unopenable: 1 });
    expect((await (await rekey()).json()).storageCopies).toEqual({ current: 2, rekeyed: 0, inFlight: 1, unopenable: 1 });
    expect(await rootOf(gone.id)).toBe(gone.root);
    expect(await rootOf(fetched.id)).toBe(fetched.root);

    // Without the old key, the re-rooted copy downloads with a ciphertext matching its stored root.
    useKeys(k2);
    const r = await downloadCopy(NODE, fresh.id);
    expect(r.ok).toBe(true);
    if (r.ok) expect(await merkleRoot(r.body)).toBe(await rootOf(fresh.id));
    expect(await rootOf(fresh.id)).not.toBe(fresh.root);
  });
});
