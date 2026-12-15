import { setupV1Db } from "./helpers/v1-db.js";
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { resetEnv } from "../src/config/env.js";
import { checkSpec, imageAllowed } from "../src/services/deployment-spec.js";
import { CPU_SERVING_TEMPLATES } from "../src/services/template-seed.js";
import { imageRefProblem } from "../../../shared/image-ref.js";

const KEY = "k".repeat(32);
let app: ReturnType<typeof buildApp>;
let ipSeq = 0;

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `10.8.0.${ipSeq++ % 250}`);
  return app.request(path, { ...init, headers });
}

type T = { id: string; kind?: string; curated?: boolean; image?: string | null; files?: { path: string; contentBase64: string }[]; logoUrl: string | null };
const all = (data: { title: string; templates: T[] }[]) => data.flatMap((c) => c.templates);

beforeAll(async () => {
  await setupV1Db({ INTERNAL_API_KEY: KEY });
  app = buildApp({ runtime: "node" });
});
afterEach(() => vi.unstubAllGlobals());

describe("templates", () => {
  it("serves ≥ 40 curated templates (static starters first) when the store is empty", async () => {
    const body = await (await call("/v1/templates")).json();
    const list = all(body.data);
    expect(list.length).toBeGreaterThanOrEqual(40);
    expect(body.data[0].title).toBe("Static sites");
    const starters = list.filter((t) => t.kind === "static");
    expect(starters.map((t) => t.id)).toEqual(expect.arrayContaining(["static-blank-site", "static-landing-page", "static-docs-site"]));
    for (const s of starters) {
      const html = Buffer.from(s.files!.find((f) => f.path === "index.html")!.contentBase64, "base64").toString();
      expect(html).toContain("#07090D");
      expect(html).toContain("Space Grotesk");
    }
    for (const id of ["nginx", "postgresql", "redis", "minio", "ollama", "vllm", "jupyter", "grafana", "uptime-kuma", "ghost", "wordpress", "gitea", "n8n", "matrix-synapse", "mastodon"]) {
      expect(list.find((t) => t.id === id), id).toMatchObject({ kind: "container", curated: true, image: expect.any(String) });
    }
    expect(new Set(list.map((t) => t.id)).size).toBe(list.length);
  });

  it("GET /templates/{id} resolves curated ids", async () => {
    const res = await call("/v1/templates/static-blank-site");
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ id: "static-blank-site", kind: "static" });
    expect((await (await call("/v1/templates/nginx")).json()).data).toMatchObject({ image: "nginx:alpine", ports: [80], logoUrl: "https://cdn.simpleicons.org/nginx" });
    expect((await call("/v1/templates/nope")).status).toBe(404);
  });

  it("refresh requires X-Internal-Key", async () => {
    expect((await call("/v1/admin/templates/refresh", { method: "POST" })).status).toBe(401);
    expect((await call("/v1/admin/templates/refresh", { method: "POST", headers: { "X-Internal-Key": "wrong" } })).status).toBe(401);
  });

  it("refresh merges awesome-akash behind the curated list and stores it", async () => {
    const files: Record<string, string> = {
      "README.md": "### AI - LLM\n\n- [Foo Chat](foo-chat)\n",
      "foo-chat/README.md": "# Foo Chat\n\nA chat app for testing.\n",
      "foo-chat/deploy.yaml": "---\nversion: \"2.0\"\nservices:\n  web:\n    image: foo/chat:1.2\n",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const m = /awesome-akash\/master\/(.+)$/.exec(String(url));
        return m && files[m[1]] ? new Response(files[m[1]]) : new Response("not found", { status: 404 });
      }),
    );
    const res = await call("/v1/admin/templates/refresh", { method: "POST", headers: { "X-Internal-Key": KEY } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ status: "success", imported: 1 });
    expect(body.curated).toBeGreaterThanOrEqual(40);
    expect(body.templates).toBe(body.curated + 1);

    const list = all((await (await call("/v1/templates")).json()).data);
    expect(list[0].id).toBe("static-blank-site");
    const foo = list.find((t) => t.id === "akash-network-awesome-akash-foo-chat");
    expect(foo).toMatchObject({ kind: "container", curated: false, image: "foo/chat:1.2" });
    // stored copies keep their run fields
    expect((await (await call("/v1/templates/static-landing-page")).json()).data.files[0].path).toBe("index.html");
  });

  it("refresh merges same-topic categories under one title, curated categories first", async () => {
    const readme = ["AI / ML", "Machine Learning", "Gaming", "Game Servers", "Databases and Administration", "CI/CD, DevOps", "Blockchain"]
      .map((title, i) => `### ${title}\n\n- [App ${i}](app-${i})\n`)
      .join("\n");
    const files: Record<string, string> = { "README.md": readme };
    for (let i = 0; i < 7; i++) {
      files[`app-${i}/README.md`] = `# App ${i}\n\nA test app.\n`;
      files[`app-${i}/deploy.yaml`] = `---\nversion: "2.0"\nservices:\n  web:\n    image: test/app-${i}:1\n`;
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const m = /awesome-akash\/master\/(.+)$/.exec(String(url));
        return m && files[m[1]] ? new Response(files[m[1]]) : new Response("not found", { status: 404 });
      }),
    );
    expect((await call("/v1/admin/templates/refresh", { method: "POST", headers: { "X-Internal-Key": KEY } })).status).toBe(200);
    const data = (await (await call("/v1/templates")).json()).data as { title: string; description?: string; templates: (T & { category?: string })[] }[];
    const titles = data.map((c) => c.title);
    expect(new Set(titles).size).toBe(titles.length);
    for (const gone of ["AI / ML", "Machine Learning", "Gaming", "Game Servers", "Databases and Administration", "CI/CD, DevOps"]) expect(titles).not.toContain(gone);
    // Curated categories keep their place; imported ones join them (curated templates first) or follow.
    expect(titles.slice(0, 8)).toEqual(["Static sites", "Workstations", "Web servers", "Runtimes", "Databases", "AI & ML", "Apps & tools", "AI - CPU"]);
    expect(titles.slice(8)).toEqual(["Games", "DevOps & CI/CD", "Blockchain"]);
    const cat = (t: string) => data.find((c) => c.title === t)!;
    const imported = (t: string) => cat(t).templates.filter((x) => !x.curated).map((x) => x.id.replace("akash-network-awesome-akash-", ""));
    expect(imported("AI & ML")).toEqual(["app-0", "app-1"]);
    expect(cat("AI & ML").templates[0].curated).toBe(true);
    expect(imported("Games")).toEqual(["app-2", "app-3"]);
    expect(cat("Games").description).toBe("Game servers and browser games");
    expect(imported("Databases")).toEqual(["app-4"]);
    expect(cat("AI & ML").templates.find((x) => x.id.endsWith("app-1"))!.category).toBe("AI & ML");
  });

  it("refresh still stores the curated list when GitHub is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const body = await (await call("/v1/admin/templates/refresh", { method: "POST", headers: { "X-Internal-Key": KEY } })).json();
    expect(body).toMatchObject({ status: "success", imported: 0 });
    expect(all((await (await call("/v1/templates")).json()).data).length).toBe(body.curated);
  });
});

describe("curated CPU serving templates (CPU AI endpoints)", () => {
  /** Machine sizes (console machines/model.ts): S 1 vCPU / 2 GB, M 2 / 4, L 4 / 8. */
  const MACHINE_SIZES = [[1000, 2048], [2000, 4096], [4000, 8192]];

  it("are serving software only: no model inside, the user names it, sized like machines, with a health path", () => {
    expect(CPU_SERVING_TEMPLATES.map((t) => t.id)).toEqual(["cpu-llama-cpp", "cpu-ollama", "cpu-text-embeddings", "cpu-whisper-asr"]);
    for (const t of CPU_SERVING_TEMPLATES) {
      expect(t, t.id).toMatchObject({ kind: "container", curated: true, category: "AI - CPU", command: [], secretEnv: [] });
      expect(imageAllowed(t.image!), t.id).toBe(true); // curated: any trust tier, no any-image needed
      expect(imageRefProblem(t.image!), t.id).toBeNull(); // and a public image pinned by tag
      expect(t.image, t.id).not.toMatch(/:latest$/);
      expect(MACHINE_SIZES, t.id).toContainEqual([t.cpu, t.memMb]);
      expect(t.health?.path, t.id).toMatch(/^\//);
      // No model is shipped: the model env is left to the user, and no default names one.
      for (const k of t.requiredEnv ?? []) expect(t.env?.[k], `${t.id} ${k}`).toBeUndefined();
      expect(Object.keys(t.env ?? {}).filter((k) => /MODEL|HF_REPO/.test(k)), t.id).toEqual(t.id === "cpu-ollama" ? ["OLLAMA_MODELS"] : []);
      expect(t.readme, t.id).toContain(t.image!);
    }
    expect(CPU_SERVING_TEMPLATES.find((t) => t.id === "cpu-ollama")!.env!.OLLAMA_MODELS).toBe("/tmp/ollama/models"); // a directory, not a model
  });

  it("validate as container and endpoint specs (with the model the user names) and are served with their run fields", async () => {
    process.env.COMMUNITY_HOSTING = "on";
    resetEnv();
    try {
      for (const t of CPU_SERVING_TEMPLATES) {
        const env = { ...t.env, ...Object.fromEntries((t.requiredEnv ?? []).map((k) => [k, "someone/their-model"])) };
        const base = { image: t.image, cpu: t.cpu, memMb: t.memMb, storageMb: t.storageMb, env, health: t.health };
        expect(checkSpec("container", { ...base, ports: t.ports!.map((p) => ({ container: p })) }), t.id).toMatchObject({ ok: true });
        for (const trust of ["verified", "community"]) {
          expect(checkSpec("endpoint", { ...base, port: t.ports![0], replicas: 2, trust }), `${t.id} ${trust}`).toMatchObject({ ok: true });
        }
      }
    } finally {
      delete process.env.COMMUNITY_HOSTING;
      resetEnv();
    }
    const got = (await (await call("/v1/templates/cpu-llama-cpp")).json()).data;
    expect(got).toMatchObject({ kind: "container", curated: true, health: { path: "/health" }, requiredEnv: ["LLAMA_ARG_HF_REPO"], ports: [8080] });
  });
});
