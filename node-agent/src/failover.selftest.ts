// Failover selftest: API URL list (parsing, failover order, stickiness, 4xx not failing over, a fresh signature per
// attempt, going back to the first URL), learned endpoints (configured origin only, https/wss only, cap), and relay
// URL lists (ticket `urls`, `url`, default; next URL with a fresh ticket on a failed connect). No network needed.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { AllUnreachable, ApiPool, MAX_URLS, RETRY_PRIMARY_MS, parseApiList } from "./api-pool.ts";
import { RelayClient, relayUrls } from "./relay.ts";
import { signRequest } from "./signing.ts";
import { PING, PONG } from "../../shared/relay-protocol.ts";

let passed = 0;
function check(cond: unknown, msg: string) {
  if (!cond) {
    console.error(`✗ failover selftest failed: ${msg}`);
    process.exit(1);
  }
  passed++;
}
function throws(fn: () => unknown, re: RegExp, msg: string) {
  try {
    fn();
  } catch (err) {
    return check(re.test((err as Error).message), `${msg} (got "${(err as Error).message}")`);
  }
  check(false, `${msg} (did not throw)`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: () => string, ms = 8000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) check(false, `timed out waiting for ${what()}`);
    await sleep(5);
  }
}

const A = "https://a.example";
const B = "https://b.example";
const C = "https://c.example";

/** A fake fetch: per base URL, "down" (throws) or the status code it answers with. */
function fakeNet(behaviour: Record<string, "down" | number>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const b = behaviour[new URL(url).origin];
    if (b === undefined || b === "down") throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ status: b < 400 ? "success" : "error" }), { status: b });
  }) as unknown as typeof fetch;
  return { calls, fetchFn, behaviour };
}

async function main() {
  // ── Parsing CLOUDANA_API / --api ──────────────────────────────────────────────────────────────────────
  check(parseApiList("https://api.cloudana.io").join() === "https://api.cloudana.io", "single URL unchanged");
  check(parseApiList(` ${A}/ , ${B}//,${A}, `).join() === `${A},${B}`, "comma list: trimmed, trailing slashes dropped, duplicates removed");
  check(parseApiList("http://127.0.0.1:8787,http://localhost:1/x").length === 2, "plain http allowed for localhost");
  throws(() => parseApiList(`${A},http://api.example`), /must be https/, "one plain-http remote entry refuses the list");
  throws(() => parseApiList("ftp://x"), /must be https/, "other schemes refused");
  throws(() => parseApiList(" , "), /no API URL/, "empty list refused");

  // ── Failover order and stickiness ─────────────────────────────────────────────────────────────────────
  let now = 1_000_000;
  const net = fakeNet({ [A]: "down", [B]: 503, [C]: 200 });
  const logs: string[] = [];
  const pool = new ApiPool([A, B, C], { fetch: net.fetchFn, now: () => now, log: (m) => logs.push(m) });
  let r = await pool.fetch("/v1/x", () => ({ method: "GET" }));
  check(net.calls.map((c) => c.url).join() === `${A}/v1/x,${B}/v1/x,${C}/v1/x`, "network error and 5xx fail over in order");
  check(r.res.status === 200 && r.base === C && pool.current() === C && logs.some((l) => l.includes(C)), "the URL that answered becomes current");
  net.calls.length = 0;
  net.behaviour[A] = 200; // the first URL is back, but it is not tried before RETRY_PRIMARY_MS
  r = await pool.fetch("/v1/x", () => ({ method: "GET" }));
  check(net.calls.length === 1 && r.base === C, "sticks with the working URL");

  // A 4xx is an answer: no failover.
  net.calls.length = 0;
  net.behaviour[C] = 404;
  r = await pool.fetch("/v1/x", () => ({ method: "GET" }));
  check(net.calls.length === 1 && r.res.status === 404 && pool.current() === C, "4xx does not fail over");
  net.behaviour[C] = 401;
  r = await pool.fetch("/v1/x", () => ({ method: "GET" }));
  check(r.res.status === 401 && pool.current() === C, "401 does not fail over either");
  net.behaviour[C] = 200;

  // Back to the first URL after RETRY_PRIMARY_MS.
  now += RETRY_PRIMARY_MS;
  net.calls.length = 0;
  r = await pool.fetch("/v1/x", () => ({ method: "GET" }));
  check(net.calls[0].url.startsWith(A) && r.base === A && pool.current() === A, "after 10 min the first URL is tried again and kept");
  // Primary down again → C; then still down after 10 min → tried, falls through to the next in order.
  net.behaviour[A] = "down";
  net.behaviour[B] = "down";
  await pool.fetch("/v1/x", () => ({ method: "GET" }));
  check(pool.current() === C, "primary down → fails over again");
  now += RETRY_PRIMARY_MS;
  net.calls.length = 0;
  r = await pool.fetch("/v1/x", () => ({ method: "GET" }));
  check(net.calls.map((c) => new URL(c.url).origin).join() === `${A},${B},${C}` && r.base === C, "retry of the first URL falls through in order");
  net.calls.length = 0;
  await pool.fetch("/v1/x", () => ({ method: "GET" }));
  check(net.calls.length === 1 && net.calls[0].url.startsWith(C), "and the retry is not repeated before the next 10 min");

  // All 5xx → the last 5xx answer; all down → AllUnreachable.
  const all5 = new ApiPool([A, B], { fetch: fakeNet({ [A]: 502, [B]: 500 }).fetchFn });
  r = await all5.fetch("/v1/x", () => ({}));
  check(r.res.status === 500 && r.base === B, "every URL 5xx → the last 5xx answer is returned");
  const dead = new ApiPool([A, B], { fetch: fakeNet({}).fetchFn });
  let threw: unknown = null;
  await dead.fetch("/v1/x", () => ({})).catch((e) => (threw = e));
  check(threw instanceof AllUnreachable, "every URL down → AllUnreachable");

  // A signed request is signed afresh per attempt: new nonce each time.
  const node = privateKeyToAccount(generatePrivateKey());
  const signedNet = fakeNet({ [A]: "down", [B]: 503, [C]: 200 });
  const signedPool = new ApiPool([A, B, C], { fetch: signedNet.fetchFn });
  await signedPool.fetch("/v1/nodes/heartbeat", async () => ({ method: "POST", headers: { ...(await signRequest(node, "POST", "/v1/nodes/heartbeat", "{}")) }, body: "{}" }));
  const nonces = signedNet.calls.map((c) => (c.init.headers as Record<string, string>)["X-Nonce"]);
  check(nonces.length === 3 && new Set(nonces).size === 3 && nonces.every((n) => /^[0-9a-f]{32}$/.test(n)), "every attempt carries its own single-use nonce");

  // ── Learned endpoints ─────────────────────────────────────────────────────────────────────────────────
  const lp = new ApiPool([A, B], { fetch: fakeNet({ [A]: 200 }).fetchFn });
  check(!lp.learn("https://evil.example", { api: [C] }) && lp.urls().join() === `${A},${B}`, "endpoints from a non-configured origin ignored");
  check(lp.learn(A, { api: [C, "http://d.example", `${A}/`, "javascript:alert(1)", "https://u:p@e.example", 42], relay: ["wss://r.example/connect", "ws://r2.example/connect", "https://r3.example"] }), "endpoints from a configured URL accepted");
  check(lp.urls().join() === `${A},${B},${C}`, "learned API URLs appended after the configured ones; http, duplicates, credentials and non-strings dropped");
  check(lp.learnedRelays().join() === "wss://r.example/connect", "learned relay URLs: wss only");
  check(!lp.learn(C, { api: ["https://e.example"] }) && lp.urls().join() === `${A},${B},${C}`, "a learned URL cannot teach more URLs");
  check(!lp.learn(A, null) && lp.urls().includes(C), "missing endpoints leave the learned list alone");
  const many = Array.from({ length: 20 }, (_, i) => `https://n${i}.example`);
  lp.learn(A, { api: many, relay: many.map((u) => u.replace("https", "wss")) });
  check(lp.urls().length === MAX_URLS && lp.urls().slice(0, 2).join() === `${A},${B}` && lp.learnedRelays().length === MAX_URLS, "list capped at 8, configured first");
  check(lp.learn(A, { api: "https://x.example" }) && lp.urls().join() === `${A},${B}`, "a non-array withdraws the learned API URLs");
  // A learned URL as failover target, then withdrawn while current.
  const ln = fakeNet({ [A]: "down", [B]: "down", [C]: 200 });
  const lpool = new ApiPool([A, B], { fetch: ln.fetchFn });
  lpool.learn(A, { api: [C] });
  r = await lpool.fetch("/v1/x", () => ({}));
  check(r.base === C && lpool.current() === C, "a learned URL is used once the configured ones fail");
  check(!lpool.learn(C, { api: [] }) && lpool.current() === C, "an answer from the learned URL cannot change the list");
  lpool.learn(A, { api: [] });
  check(lpool.current() === A && lpool.urls().join() === `${A},${B}`, "withdrawn current URL → back to the first configured");

  // ── Relay URL lists ───────────────────────────────────────────────────────────────────────────────────
  const R1 = "wss://r1.example/connect";
  const R2 = "wss://r2.example/connect";
  check(relayUrls({ ticket: "t", urls: [R1, R2], url: "wss://old.example/connect" }, []).join() === `${R1},${R2}`, "`urls` preferred over `url`");
  check(relayUrls({ ticket: "t", urls: ["ws://203.0.113.9/connect", R2, R2, 7] }, []).join() === R2, "entries failing socketUrlAllowed dropped, duplicates removed");
  check(relayUrls({ ticket: "t", url: R1 }, []).join() === R1, "`url` when there is no `urls`");
  check(relayUrls({ ticket: "t", urls: [] }, []).join() === "wss://relay.cloudana.io/connect", "neither → the default relay");
  check(relayUrls({ ticket: "t", url: "ws://203.0.113.9/connect" }, [R2]).length === 0, "an insecure ticket URL is unusable even with learned relays");
  check(relayUrls({ ticket: "t", urls: [R1] }, [R2, R1, "ws://x.example/c"]).join() === `${R1},${R2}`, "learned relays appended after the ticket's, wss only");

  // A failed connect moves to the next URL with a fresh ticket.
  const { WebSocketServer } = await import("ws" as string);
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((res) => wss.once("listening", res));
  const tickets: string[] = [];
  wss.on("connection", (ws: any, req: http.IncomingMessage) => {
    tickets.push(new URL(req.url ?? "/", "http://hub").searchParams.get("ticket") ?? "");
    ws.on("message", (d: Buffer) => d.toString() === PING && ws.send(PONG));
  });
  const good = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/connect`;
  const closed = http.createServer();
  await new Promise<void>((res) => closed.listen(0, "127.0.0.1", res));
  const deadUrl = `ws://127.0.0.1:${(closed.address() as AddressInfo).port}/connect`;
  await new Promise((res) => closed.close(res)); // nothing listens there now
  let n = 0;
  const relayLogs: string[] = [];
  const client = new RelayClient({
    request: async () => ({ status: "success", ticket: `t${++n}`, urls: [deadUrl, good] }),
    announce: async () => {},
    target: () => null,
    log: (m) => relayLogs.push(m),
  });
  try {
    await client.start();
    // A refused connect ends in `close` on current Node; where only `error` fires it is the 15 s connect timeout.
    await until(() => tickets.length === 1 && client.connected(), () => `relay fallback to the second URL (log: ${JSON.stringify(relayLogs)})`, 25_000);
    check(n === 2 && tickets[0] === "t2", "the second URL was opened with a fresh ticket");
    check(relayLogs.some((l) => l.includes(`connected to ${good}`)), "connected to the second URL");
  } finally {
    client.stop();
    for (const c of wss.clients) c.terminate();
    await new Promise((res) => wss.close(res));
  }

  console.log(`✓ failover selftest passed — ${passed} checks`);
}

main().catch((err) => {
  console.error(`✗ failover selftest failed: ${(err as Error).stack ?? err}`);
  process.exit(1);
});
