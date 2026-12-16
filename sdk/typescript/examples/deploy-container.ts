/**
 * Deploy a container, wait until it serves, print its URL, then stop it.
 *
 *   export CLOUDANA_API_KEY=cld_sk_…   # a key with the read and deployments scopes
 *   node examples/deploy-container.ts  # Node ≥ 23.6 runs TypeScript as is; or use tsx
 */
import { Cloudana, CloudanaError, type CreateDeploymentBody } from "@cloudana/sdk";

const cld = new Cloudana({ baseUrl: process.env.CLOUDANA_BASE_URL }); // the key comes from CLOUDANA_API_KEY

const body: CreateDeploymentBody = {
  name: "hello",
  kind: "container",
  spec: {
    image: "nginxinc/nginx-unprivileged:1.27",
    ports: [{ container: 8080 }],
    cpu: 500,
    memMb: 512,
    storageMb: 1024,
    health: { path: "/" },
  },
  labels: { app: "hello" },
};

try {
  // Price it first: nothing is held.
  const quote = await cld.deployments.quote(body);
  console.log(`price: $${quote.pricePerHourUsd}/h, holds ${quote.holdUcld} µCLD of ${quote.balanceUcld}, capacity now: ${quote.capacityNow}`);
  if (quote.holdUcld > quote.balanceUcld || !quote.spendCap.allowed || quote.keyCap?.allowed === false) {
    console.error("Not enough credits, or a spend cap would refuse it: ask the account owner.");
    process.exit(1);
  }

  // create() sends an Idempotency-Key; keep it to retry safely if you never saw the answer.
  const d = await cld.deployments.create(body);
  console.log(`created ${d.id} (idempotency key ${d.idempotencyKey})`);

  const w = await cld.deployments.wait(d.id, { for: "running", timeoutSec: Number(process.env.WAIT_SEC ?? 600) });
  if (w.reached) console.log(`running at ${w.deployment.url}`);
  else console.log(`not running yet: outcome ${w.outcome}, status ${w.deployment.status} ${w.deployment.statusReason ?? ""}`);

  await cld.deployments.stop(d.id);
  console.log("stopped");
} catch (err) {
  if (!(err instanceof CloudanaError)) throw err;
  console.error(`Cloudana API error ${err.status} ${err.code}: ${err.message}`);
  process.exit(1);
}
