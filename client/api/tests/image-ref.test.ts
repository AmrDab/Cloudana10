import { describe, expect, it } from "vitest";
import { floatingLatest, imageRefProblem, parseImageRef, PUBLIC_REGISTRIES } from "../../../shared/image-ref.js";

const HEX64 = "a".repeat(64);

describe("image references outside the curated list (shared/image-ref.ts)", () => {
  it("accepts public images by tag or digest, Docker Hub implied", () => {
    expect(parseImageRef("nginx:1.27")).toEqual({ registry: "docker.io", repository: "library/nginx", tag: "1.27" });
    expect(parseImageRef("vllm/vllm-openai:v0.6.3")).toEqual({ registry: "docker.io", repository: "vllm/vllm-openai", tag: "v0.6.3" });
    expect(parseImageRef("docker.io/library/redis:7-alpine")).toEqual({ registry: "docker.io", repository: "library/redis", tag: "7-alpine" });
    expect(parseImageRef(`ghcr.io/owner/app@sha256:${HEX64}`)).toEqual({ registry: "ghcr.io", repository: "owner/app", digest: `sha256:${HEX64}` });
    expect(parseImageRef(`quay.io/org/team/app:1.0@sha256:${HEX64}`)).toEqual({ registry: "quay.io", repository: "org/team/app", tag: "1.0", digest: `sha256:${HEX64}` });
    for (const ref of [
      "registry.k8s.io/pause:3.9", "gcr.io/distroless/static:nonroot", "public.ecr.aws/nginx/nginx:1.27",
      "mcr.microsoft.com/dotnet/aspnet:8.0", "my_user/my-app__x:1_2.3-rc", "ghcr.io/c:1",
    ]) expect(imageRefProblem(ref), ref).toBeNull();
    expect(PUBLIC_REGISTRIES).toEqual(["docker.io", "ghcr.io", "quay.io", "registry.k8s.io", "gcr.io", "public.ecr.aws", "mcr.microsoft.com"]);
  });

  it("needs an explicit tag or digest; :latest is allowed but flagged", () => {
    expect(imageRefProblem("nginx")).toMatch(/Add a tag or digest/);
    expect(imageRefProblem("ghcr.io/owner/app")).toMatch(/Add a tag or digest/);
    expect(imageRefProblem("nginx:latest")).toBeNull();
    expect(floatingLatest("nginx:latest")).toBe(true);
    expect(floatingLatest(`nginx:latest@sha256:${HEX64}`)).toBe(false);
    expect(floatingLatest("nginx:1")).toBe(false);
    expect(floatingLatest("nginx")).toBe(false); // refused, not floating
  });

  it("refuses registries off the list, ports and localhost", () => {
    for (const ref of ["registry.example.com/app:1", "lscr.io/linuxserver/x:1", "localhost:5000/app:1", "localhost/app:1", "docker.io:443/nginx:1", "index.docker.io/nginx:1"]) {
      expect(imageRefProblem(ref), ref).toMatch(/is not allowed: public images from docker\.io, ghcr\.io/);
    }
  });

  it("refuses credentials, URLs, bad digests, bad names and over-long references", () => {
    for (const ref of ["user:pass@ghcr.io/owner/app:1", "user@docker.io/nginx:1", `u:p@ghcr.io/owner/app@sha256:${HEX64}`, "token@nginx"]) {
      expect(imageRefProblem(ref), ref).toMatch(/No credentials/);
    }
    expect(imageRefProblem("https://ghcr.io/owner/app:1")).toMatch(/not a URL/);
    expect(imageRefProblem("nginx@sha256:abc")).toMatch(/Digest must be sha256/);
    expect(imageRefProblem(`nginx@md5:${HEX64}`)).toMatch(/Digest must be sha256/);
    expect(imageRefProblem("Nginx:1")).toMatch(/lowercase/);
    expect(imageRefProblem("ghcr.io/Owner/app:1")).toMatch(/lowercase/);
    expect(imageRefProblem("a//b:1")).toMatch(/lowercase/);
    expect(imageRefProblem("-x:1")).toMatch(/lowercase/);
    expect(imageRefProblem("nginx:-1")).toMatch(/Tag/);
    expect(imageRefProblem(`nginx:${"a".repeat(129)}`)).toMatch(/Tag/);
    expect(imageRefProblem("a/b/c:1")).toMatch(/Docker Hub images are name or namespace\/name/);
    expect(imageRefProblem("nginx :1")).toMatch(/no spaces/);
    expect(imageRefProblem("")).toMatch(/required/);
    expect(imageRefProblem(`ghcr.io/${"a".repeat(260)}:1`)).toMatch(/256 characters/);
  });
});
