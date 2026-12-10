#!/usr/bin/env node
// Abuse desk, step 2 (docs/ABUSE.md): the abuse switch. Stops the deployment, suspends its owner's wallet and stops
// every other live deployment of that wallet (POST /v1/admin/deployments/{id}/abuse). Run it only after lookup.mjs
// confirmed the deployment and the report is credible.
//
//   CLOUDANA_INTERNAL_KEY=… node scripts/abuse/stop.mjs <deployment id> "<reason, shown to the owner>"
//
// The key is the API's INTERNAL_API_KEY (owner-held). It is read from the environment only and never printed.
// Lift a suspension later with:  DELETE /v1/admin/accounts/{address}/suspend  (same header).
const API = process.env.CLOUDANA_API ?? "https://api.cloudana.io";
const key = process.env.CLOUDANA_INTERNAL_KEY;
const [id, reason] = process.argv.slice(2);

if (!key) {
  console.error("set CLOUDANA_INTERNAL_KEY in this shell first (the API's INTERNAL_API_KEY); it is never printed");
  process.exit(2);
}
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id ?? "") || !reason?.trim()) {
  console.error('usage: stop.mjs <deployment id> "<reason>"');
  process.exit(2);
}

const res = await fetch(`${API}/v1/admin/deployments/${id}/abuse`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-internal-key": key },
  body: JSON.stringify({ reason: reason.trim().slice(0, 200) }),
});
const body = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`refused (${res.status}): ${body?.error?.message ?? "no message"}`);
  process.exit(1);
}
console.log(`stopped ${body.stopped} deployment(s); owner ${body.owner} suspended at ${new Date(body.suspendedAt).toISOString()}`);
console.log("Next: reply to the reporter (docs/ABUSE.md, template B) and note the case in the abuse log.");
