import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { buildApp } from "../src/app.js";
import { agentDocs } from "../src/agent-docs.js";

// The Worker's wiring: the files imported as text (worker.ts passes agentDocs to buildApp the same way).
const app = buildApp({ runtime: "cloudflare-workers", agentDocs });

describe("agent docs (llms.txt)", () => {
  it("imports the site's files as text, unchanged", () => {
    expect(agentDocs.llmsTxt).toBe(readFileSync(new URL("../../public/llms.txt", import.meta.url), "utf8"));
    expect(agentDocs.llmsFullTxt).toBe(readFileSync(new URL("../../public/llms-full.txt", import.meta.url), "utf8"));
  });

  for (const [path, firstLine] of [
    ["/llms.txt", "# Cloudana"],
    ["/llms-full.txt", "# Cloudana: the complete guide for agents"],
  ] as const) {
    it(`GET ${path} answers 200 text/plain without a credential`, async () => {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      const body = await res.text();
      expect(body.split("\n")[0]).toBe(firstLine);
      expect(body).toBe(path === "/llms.txt" ? agentDocs.llmsTxt : agentDocs.llmsFullTxt);
    });
  }

  it("a runtime that passes no docs serves none", async () => {
    expect((await buildApp({ runtime: "node" }).request("/llms.txt")).status).toBe(404);
  });
});
