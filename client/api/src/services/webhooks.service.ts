/**
 * Spend webhooks (docs/SPEND_CAPS.md "Webhooks").
 *
 * An owner registers one https URL (wallet session only). Events go into an outbox (webhook_events) where they are
 * raised — spend-caps.service at 80 % and 100 % of a cap, deployment-duties.service when billing stops a deployment —
 * and the cron (every minute) delivers them, so a slow or failing receiver never blocks or fails billing. A cap alert
 * carries a once_key (type, cap, month): the row is the record that it was sent, so each is sent at most once a month.
 *
 * Delivery: POST JSON { id, type, createdAt, data } with `Cloudana-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of
 * "<t>.<body>" keyed with the secret>`, a 5 s timeout and no redirects followed. A failed delivery is retried once on
 * the next tick, then dropped with a warning in the log. The secret is shown once, when the webhook is created. The
 * API must have it to sign, so it is stored sealed, not hashed: AES-256-GCM under a key derived from STORAGE_KEK
 * (storage.service masterKey, HKDF label "cloudana/webhook-secret"), bound to the owner's address. Without STORAGE_KEK
 * (and outside DEV_MODE) no webhook can be registered.
 */
import { createHmac, randomBytes } from "node:crypto";
import { getD1 } from "../lib/storage.js";
import { normalizeAddress } from "../lib/eth.js";
import { log } from "../lib/logger.js";
import { masterKey, oldMasterKey } from "./storage.service.js";
import type { WebhookTransport } from "../lib/public-https.js";

export type WebhookEventType = "spend_cap.80" | "spend_cap.100" | "key_cap.80" | "key_cap.100" | "deployment.stopped" | "webhook.test";

export const WEBHOOK_URL_MAX = 2048;
const TIMEOUT_MS = 5_000;
const MAX_ATTEMPTS = 2;
const BATCH = 25;
/** Delivered or dropped rows are kept this long: a cap alert's row is what stops it being sent twice in a month. */
const KEEP_MS = 62 * 86_400_000;

export interface Webhook {
  url: string;
  createdAt: number;
  updatedAt: number;
}

// Names that resolve inside a network, not on the internet (RFC 6761, 6762, 8375 and common private suffixes).
const PRIVATE_SUFFIXES = ["localhost", "localdomain", "local", "internal", "intranet", "lan", "home", "corp", "home.arpa", "arpa", "test", "invalid", "example", "onion"];

const utf8 = (s: string) => new TextEncoder().encode(s);
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");

async function sealingKey(master: Uint8Array | null): Promise<CryptoKey | null> {
  if (!master) return null;
  const ikm = await crypto.subtle.importKey("raw", master, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8("cloudana/webhook-secret") },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** "v1.<iv>.<ciphertext>" (base64url), bound to the owner; null without a key-encryption key. */
async function sealSecret(owner: string, secret: string): Promise<string | null> {
  const key = await sealingKey(await masterKey());
  if (!key) return null;
  const iv = randomBytes(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(owner) }, key, utf8(secret)));
  return `v1.${b64(iv)}.${b64(ct)}`;
}

/** Opens `sealed` under one key-encryption key; null when that key does not open it. */
async function openWith(master: Uint8Array | null, owner: string, sealed: string): Promise<string | null> {
  const [v, iv, ct] = sealed.split(".");
  const key = v === "v1" && iv && ct ? await sealingKey(master) : null;
  if (!key) return null;
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(iv, "base64url"), additionalData: utf8(owner) }, key, Buffer.from(ct, "base64url"));
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

/**
 * The secret sealSecret sealed, or null when it cannot be opened (no key, another key, another owner). Tries STORAGE_KEK,
 * then STORAGE_KEK_OLD during a rotation.
 */
async function openSecret(owner: string, sealed: string): Promise<string | null> {
  return (await openWith(await masterKey(), owner, sealed)) ?? (await openWith(oldMasterKey(), owner, sealed));
}

export interface SecretRekeyCounts {
  /** Already sealed under STORAGE_KEK. */
  current: number;
  /** Opened with STORAGE_KEK_OLD and sealed again under STORAGE_KEK. */
  rekeyed: number;
  /** Opened by neither key: the owner must register the webhook again. */
  unopenable: number;
}

/** KEK rotation: every webhook secret not sealed under STORAGE_KEK is opened with STORAGE_KEK_OLD and sealed again. Idempotent. */
export async function rekeyWebhookSecrets(batch = 100): Promise<SecretRekeyCounts> {
  const counts: SecretRekeyCounts = { current: 0, rekeyed: 0, unopenable: 0 };
  const master = await masterKey();
  if (!master) return counts;
  const old = oldMasterKey();
  const db = getD1();
  let after = "";
  for (;;) {
    const rows =
      (await db.prepare("SELECT owner, secret FROM account_webhooks WHERE owner > ? ORDER BY owner LIMIT ?").bind(after, batch).all<{ owner: string; secret: string }>())
        .results ?? [];
    if (rows.length === 0) break;
    after = rows[rows.length - 1].owner;
    for (const r of rows) {
      if ((await openWith(master, r.owner, r.secret)) !== null) {
        counts.current++;
        continue;
      }
      const secret = await openWith(old, r.owner, r.secret);
      const sealed = secret === null ? null : await sealSecret(r.owner, secret);
      if (sealed === null) {
        counts.unopenable++;
        continue;
      }
      // Guarded on the value read, so a webhook replaced meanwhile keeps its new secret.
      const res = await db.prepare("UPDATE account_webhooks SET secret = ? WHERE owner = ? AND secret = ?").bind(sealed, r.owner, r.secret).run();
      if ((res.meta?.changes ?? 0) > 0) counts.rekeyed++;
    }
  }
  return counts;
}

/**
 * Null when `raw` may be a webhook URL; otherwise why not. The name is not resolved here, so a public name whose DNS
 * points at a private address is not caught here: the Worker's fetch cannot reach private networks, and the Node runtime
 * delivers through lib/public-https.ts, which checks every resolved address at connect time.
 */
export function webhookUrlProblem(raw: string): string | null {
  if (raw.length > WEBHOOK_URL_MAX) return `url: at most ${WEBHOOK_URL_MAX} characters`;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "url: not a valid URL";
  }
  if (u.protocol !== "https:") return "url: must be https";
  if (u.username || u.password) return "url: must not carry a user name or password";
  // The parser drops an explicit :443, so any port left is another one.
  if (u.port) return "url: use the default https port (443)";
  // The URL parser has already turned 0x7f000001, 2130706433 and the like into dotted IPv4.
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return "url: use a host name, not an IP address";
  // 127.0.0.1.nip.io and its kind resolve to the address they spell.
  if (/(^|[.-])\d{1,3}([.-]\d{1,3}){3}([.-]|$)/.test(host)) return "url: use a host name that does not spell an IP address";
  if (!host.includes(".") || PRIVATE_SUFFIXES.some((s) => host === s || host.endsWith("." + s))) return "url: use a public host name";
  return null;
}

export async function getWebhook(owner: string): Promise<Webhook | null> {
  const row = await getD1()
    .prepare("SELECT url, created_at, updated_at FROM account_webhooks WHERE owner = ?")
    .bind(normalizeAddress(owner))
    .first<{ url: string; created_at: number; updated_at: number }>();
  return row ? { url: row.url, createdAt: row.created_at, updatedAt: row.updated_at } : null;
}

/**
 * Register the owner's webhook, or change its URL. A new one gets a signing secret, returned here only; changing the URL
 * keeps the secret (DELETE, then PUT, for a new one). The URL must pass webhookUrlProblem. Null when no secret can be
 * sealed (STORAGE_KEK unset).
 */
export async function setWebhook(owner: string, url: string, now = Date.now()): Promise<{ webhook: Webhook; secret: string | null } | null> {
  const who = normalizeAddress(owner);
  const db = getD1();
  const updated = await db.prepare("UPDATE account_webhooks SET url = ?, updated_at = ? WHERE owner = ?").bind(url, now, who).run();
  if ((updated.meta?.changes ?? 0) > 0) {
    const w = (await getWebhook(who))!;
    return { webhook: w, secret: null };
  }
  const secret = "whsec_" + randomBytes(32).toString("base64url");
  const sealed = await sealSecret(who, secret);
  if (!sealed) return null;
  const r = await db
    .prepare("INSERT INTO account_webhooks (owner, url, secret, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(owner) DO NOTHING")
    .bind(who, url, sealed, now, now)
    .run();
  // Lost a race with a concurrent PUT: that one created it (and showed its secret); this one only sets the URL.
  if ((r.meta?.changes ?? 0) === 0) return setWebhook(who, url, now);
  return { webhook: { url, createdAt: now, updatedAt: now }, secret };
}

/** True when a webhook was removed; its undelivered events are dropped. */
export async function deleteWebhook(owner: string, now = Date.now()): Promise<boolean> {
  const who = normalizeAddress(owner);
  const db = getD1();
  const r = await db.prepare("DELETE FROM account_webhooks WHERE owner = ?").bind(who).run();
  await db.prepare("UPDATE webhook_events SET done_at = ? WHERE owner = ? AND done_at IS NULL").bind(now, who).run();
  return (r.meta?.changes ?? 0) > 0;
}

/**
 * Put an event in the outbox for the cron to deliver — only when the owner has a webhook. With `onceKey`, an event
 * already queued under that key is not queued again (the cap alerts: one per cap and month).
 */
export async function queueEvent(owner: string, type: WebhookEventType, data: Record<string, unknown>, onceKey: string | null, now = Date.now()): Promise<void> {
  const who = normalizeAddress(owner);
  await getD1()
    .prepare(
      "INSERT OR IGNORE INTO webhook_events (id, owner, type, once_key, data_json, created_at) " +
        "SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM account_webhooks WHERE owner = ?)",
    )
    .bind(crypto.randomUUID(), who, type, onceKey, JSON.stringify(data), now, who)
    .run();
}

/** The Cloudana-Signature header for `body` sent at unix second `t`. */
export function signatureHeader(secret: string, t: number, body: string): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

export type DeliveryResult = { ok: boolean; status?: number; error?: string };

async function post(url: string, secret: string, event: { id: string; type: string; createdAt: number; data: unknown }): Promise<DeliveryResult> {
  const body = JSON.stringify(event);
  const headers = { "Content-Type": "application/json", "User-Agent": "Cloudana-Webhooks/1", "Cloudana-Signature": signatureHeader(secret, Math.floor(Date.now() / 1000), body) };
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    if (transport) {
      const { status } = await transport(url, { headers, body, signal });
      return { ok: status >= 200 && status < 300, status };
    }
    const res = await fetch(url, { method: "POST", redirect: "manual", signal, headers, body });
    await res.body?.cancel().catch(() => undefined);
    return { ok: res.status >= 200 && res.status < 300, status: res.status };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "BlockedDestination") return { ok: false, error: "the URL does not resolve to a public address" };
    return { ok: false, error: name === "TimeoutError" || name === "AbortError" ? `no answer within ${TIMEOUT_MS / 1000} s` : "could not connect" };
  }
}

/** How deliveries are sent; unset → fetch (the Worker, which cannot reach private networks). */
let transport: WebhookTransport | null = null;

/** Node start-up: deliveries go through lib/public-https.ts (public addresses only, checked at connect time). */
export function setWebhookTransport(t: WebhookTransport | null): void {
  transport = t;
}

/** POST /v1/account/webhook/test: one `webhook.test` event, sent now (not queued). Null when no webhook is set. */
export async function sendTestEvent(owner: string, now = Date.now()): Promise<DeliveryResult | null> {
  const who = normalizeAddress(owner);
  const row = await getD1().prepare("SELECT url, secret FROM account_webhooks WHERE owner = ?").bind(who).first<{ url: string; secret: string }>();
  if (!row) return null;
  const secret = await openSecret(who, row.secret);
  if (!secret) return { ok: false, error: UNSEALABLE };
  return post(row.url, secret, { id: crypto.randomUUID(), type: "webhook.test", createdAt: now, data: { message: "Cloudana webhook test" } });
}

const UNSEALABLE = "the signing secret cannot be opened (STORAGE_KEK changed or unset): delete the webhook and register it again";

interface Due {
  id: string;
  owner: string;
  type: string;
  data_json: string;
  created_at: number;
  attempts: number;
  url: string;
  secret: string;
}

/** Cron: deliver what is due (each claimed first, so two ticks never send it twice), retry a failure once, prune old rows. */
export async function deliverWebhooks(now = Date.now()): Promise<number> {
  const db = getD1();
  const due = await db
    .prepare(
      "SELECT e.id, e.owner, e.type, e.data_json, e.created_at, e.attempts, w.url, w.secret FROM webhook_events e JOIN account_webhooks w ON w.owner = e.owner " +
        "WHERE e.done_at IS NULL ORDER BY e.created_at LIMIT ?",
    )
    .bind(BATCH)
    .all<Due>();
  let delivered = 0;
  await Promise.all(
    (due.results ?? []).map(async (e) => {
      const claimed = await db.prepare("UPDATE webhook_events SET attempts = attempts + 1 WHERE id = ? AND attempts = ? AND done_at IS NULL").bind(e.id, e.attempts).run();
      if ((claimed.meta?.changes ?? 0) === 0) return;
      const secret = await openSecret(e.owner, e.secret);
      const r = secret ? await post(e.url, secret, { id: e.id, type: e.type, createdAt: e.created_at, data: JSON.parse(e.data_json) }) : { ok: false, error: UNSEALABLE };
      const attempt = e.attempts + 1;
      if (r.ok) {
        delivered++;
        await db.prepare("UPDATE webhook_events SET delivered_at = ?, done_at = ? WHERE id = ?").bind(Date.now(), Date.now(), e.id).run();
        return;
      }
      // The host only: a webhook URL's path or query often carries the receiver's own token.
      log.api.warn(`[webhooks] ${e.type} ${e.id} to ${new URL(e.url).host} failed (attempt ${attempt} of ${MAX_ATTEMPTS}): ${r.status ?? r.error}`);
      if (attempt >= MAX_ATTEMPTS) await db.prepare("UPDATE webhook_events SET done_at = ? WHERE id = ?").bind(Date.now(), e.id).run();
    }),
  );
  if (now % 3_600_000 < 60_000) await db.prepare("DELETE FROM webhook_events WHERE done_at IS NOT NULL AND created_at < ?").bind(now - KEEP_MS).run();
  return delivered;
}
