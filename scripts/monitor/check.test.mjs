import { test } from "node:test";
import assert from "node:assert/strict";
import { checkHealthUrls, evaluate, evaluateNodes, parseRegions } from "./check.mjs";

const NOW = 1_800_000_000_000;
const body = (over = {}) => ({
  status: "success",
  nodesOnline: 3,
  lastSettledEpochAt: NOW - 30 * 60_000,
  regions: [
    { id: "us-east", label: "US East · Virginia", nodesOnline: 1 },
    { id: "us-west", label: "US West · California", nodesOnline: 0 },
  ],
  ...over,
});

test("healthy network with a node in the watched region passes", () => {
  const r = evaluate(body(), { regions: ["us-east"], minNodes: 1, now: NOW });
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.match(r.summary, /us-east: 1/);
});

test("a watched region with zero nodes online fails", () => {
  const r = evaluate(body(), { regions: ["us-west"], now: NOW });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, ["no node online in us-west"]);
});

test("a watched region missing from the list fails", () => {
  const r = evaluate(body({ regions: [] }), { regions: ["us-east"], now: NOW });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, ["no node online in us-east"]);
});

test("too few nodes network-wide fails", () => {
  const r = evaluate(body({ nodesOnline: 1 }), { minNodes: 2, now: NOW });
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /1 nodes online network-wide, want at least 2/);
});

test("a non-success body fails without throwing", () => {
  assert.equal(evaluate({ status: "error" }).ok, false);
  assert.equal(evaluate(null).ok, false);
  assert.equal(evaluate({ status: "success" }).ok, false);
});

test("no watched regions and no minimum only checks the API answered and epochs settle", () => {
  const r = evaluate(body({ nodesOnline: 0, regions: [] }), { now: NOW });
  assert.equal(r.ok, true);
  assert.match(r.summary, /no node minimum configured/);
});

test("a recently settled epoch passes, a stale one fails", () => {
  const fresh = evaluate(body({ lastSettledEpochAt: NOW - 119 * 60_000 }), { now: NOW });
  assert.equal(fresh.ok, true);
  assert.match(fresh.summary, /last epoch settled: 119 min ago/);
  const stale = evaluate(body({ lastSettledEpochAt: NOW - 121 * 60_000 }), { now: NOW });
  assert.equal(stale.ok, false);
  assert.deepEqual(stale.problems, ["last epoch settled 121 min ago, want at most 120"]);
  assert.equal(evaluate(body({ lastSettledEpochAt: NOW - 121 * 60_000 }), { now: NOW, maxEpochAgeMin: 180 }).ok, true);
});

test("a missing or null lastSettledEpochAt fails", () => {
  for (const lastSettledEpochAt of [undefined, null]) {
    const r = evaluate(body({ lastSettledEpochAt }), { now: NOW });
    assert.equal(r.ok, false);
    assert.match(r.problems[0], /no lastSettledEpochAt/);
  }
});

test("parseRegions splits on commas and spaces and drops blanks", () => {
  assert.deepEqual(parseRegions("us-east, eu-west  uk,"), ["us-east", "eu-west", "uk"]);
  assert.deepEqual(parseRegions(undefined), []);
});

test("watched nodes: online passes, offline and unlisted fail, bad body fails", () => {
  const body = { nodes: [{ address: "0xAA", online: true, lastHeartbeatAgoS: 5 }, { address: "0xbb", online: false, lastHeartbeatAgoS: 900 }] };
  assert.deepEqual(evaluateNodes(body, ["0xaa"]), []);
  assert.deepEqual(evaluateNodes(body, ["0xbb", "0xcc"]), ["node 0xbb offline, last heartbeat 900 s ago", "node 0xcc is not listed (unbound or suspended)"]);
  assert.equal(evaluateNodes(null, ["0xaa"]).length, 1);
});

test("health URLs: 2xx passes, a non-2xx or no answer twice fails, one dropped request does not", async () => {
  const seen = [];
  const answers = {
    "https://relay.test/health": [200],
    "https://keeper.test/health": [503, 503],
    "https://gateway.test/health": ["down", 200],
    "https://standby.test/health": ["down", "down"],
  };
  const fetchFn = async (url) => {
    seen.push(url);
    const a = answers[url].shift();
    if (a === "down") throw new Error("fetch failed");
    return new Response("{}", { status: a });
  };
  const problems = await checkHealthUrls(Object.keys(answers), { fetchFn, retryMs: 0 });
  assert.deepEqual(problems, ["https://keeper.test/health unhealthy: HTTP 503", "https://standby.test/health unhealthy: fetch failed"]);
  assert.equal(seen.length, 7);
  assert.deepEqual(await checkHealthUrls([], { fetchFn }), []);
});
