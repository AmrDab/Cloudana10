/**
 * Receive Cloudana spend webhooks and check their signatures.
 *
 *   export CLOUDANA_WEBHOOK_SECRET=…   # shown once by PUT /v1/account/webhook
 *   node examples/verify-webhook.ts    # listens on :8080
 */
import { createServer } from "node:http";
import { webhooks } from "@cloudana/sdk";

const secret = process.env.CLOUDANA_WEBHOOK_SECRET ?? "";

createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", async () => {
    const raw = Buffer.concat(chunks); // verify the raw bytes, before any JSON parsing
    const signature = req.headers["cloudana-signature"];
    if (!(await webhooks.verify(secret, typeof signature === "string" ? signature : undefined, raw))) {
      res.writeHead(400).end("bad signature");
      return;
    }
    const event = JSON.parse(raw.toString("utf8")) as { type: string; data: unknown };
    // spend_cap.80, spend_cap.100, key_cap.80, key_cap.100, deployment.stopped, webhook.test
    console.log(event.type, event.data);
    res.writeHead(204).end(); // answer 2xx within 5 s
  });
}).listen(8080);
