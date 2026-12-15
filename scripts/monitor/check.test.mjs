import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluate, evaluateNodes, parseRegions } from "./check.mjs";

const body = (over = {}) => ({
  status: "success",
  nodesOnline: 3,
  regions: [
    { id: "us-east", label: "US East · Virginia", nodesOnline: 1 },
    { id: "us-west", label: "US West · California", nodesOnline: 0 },
  ],
  ...over,
});

test("healthy network with a node in the watched region passes", () => {
  const r = evaluate(body(), { regions: ["us-east"], minNodes: 1 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.problems, []);
  assert.match(r.summary, /us-east: 1/);
});

test("a watched region with zero nodes online fails", () => {
  const r = evaluate(body(), { regions: ["us-west"] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, ["no node online in us-west"]);
});

test("a watched region missing from the list fails", () => {
  const r = evaluate(body({ regions: [] }), { regions: ["us-east"] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, ["no node online in us-east"]);
});

test("too few nodes network-wide fails", () => {
  const r = evaluate(body({ nodesOnline: 1 }), { minNodes: 2 });
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /1 nodes online network-wide, want at least 2/);
});

test("a non-success body fails without throwing", () => {
  assert.equal(evaluate({ status: "error" }).ok, false);
  assert.equal(evaluate(null).ok, false);
  assert.equal(evaluate({ status: "success" }).ok, false);
});

test("no watched regions and no minimum only checks the API answered", () => {
  assert.equal(evaluate(body({ nodesOnline: 0, regions: [] })).ok, true);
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
