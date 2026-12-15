/**
 * Image references for images outside the curated list ("any public image"), shared by the API (the authority) and
 * the console form, so the form never accepts a reference the API refuses. Curated images (the API's imageAllowed) do
 * not go through this. An uncurated reference must name a public registry on PUBLIC_REGISTRIES (Docker Hub when no
 * registry is given, `library/` implied for one-part names), a valid repository, and an explicit tag or digest: an
 * image without one would pull whatever `:latest` is that day. `:latest` itself is allowed (the console flags it). No
 * credentials (`user:pass@…`), no URL scheme, no registry port.
 *
 * Grammar: github.com/distribution/reference (name components, tag, digest); Docker Hub repositories are
 * `namespace/name`.
 */
export const PUBLIC_REGISTRIES = [
  "docker.io",
  "ghcr.io",
  "quay.io",
  "registry.k8s.io",
  "gcr.io",
  "public.ecr.aws",
  "mcr.microsoft.com",
] as const;

/** The whole reference (the API's spec.image limit). */
export const IMAGE_REF_MAX = 256;
export const IMAGE_TAG_MAX = 128;

const COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DIGEST = /^(?:sha256:[a-f0-9]{64}|sha512:[a-f0-9]{128})$/;

export type ImageRef = { registry: (typeof PUBLIC_REGISTRIES)[number]; repository: string; tag?: string; digest?: string };

/** The parts of an uncurated reference, or the reason it is refused in plain words. */
export function parseImageRef(ref: string): ImageRef | { problem: string } {
  const no = (problem: string) => ({ problem });
  if (!ref) return no("Image is required.");
  if (ref.length > IMAGE_REF_MAX) return no(`Image reference is ${IMAGE_REF_MAX} characters at most.`);
  if (/\s/.test(ref)) return no("Image reference has no spaces.");
  if (ref.includes("://")) return no("Image is a reference like ghcr.io/owner/app:1.2, not a URL.");
  let name = ref;
  let digest: string | undefined;
  const at = ref.indexOf("@");
  if (at >= 0) {
    digest = ref.slice(at + 1);
    name = ref.slice(0, at);
    // Anything after "@" that is not algorithm:hex is a login (user:password@registry/…), never allowed.
    if (!/^[a-z0-9]+:/.test(digest) || /[/@]/.test(digest)) {
      return no("No credentials in the image reference: only public images can run.");
    }
    if (!DIGEST.test(digest)) return no("Digest must be sha256:<64 hex> (or sha512:<128 hex>).");
  }
  let tag: string | undefined;
  const colon = name.lastIndexOf(":");
  if (colon > name.lastIndexOf("/")) {
    tag = name.slice(colon + 1);
    name = name.slice(0, colon);
    if (!TAG.test(tag)) return no(`Tag "${tag.slice(0, 40)}" is letters, digits, _ . and - (${IMAGE_TAG_MAX} at most, not starting with . or -).`);
  }
  if (!tag && !digest) return no("Add a tag or digest (for example nginx:1.27 or …@sha256:…): without one the image would pull :latest.");
  const parts = name.split("/");
  // The first part names a registry when it looks like a host (a dot, a port or localhost), as Docker reads it.
  const first = parts[0];
  const hasHost = parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost");
  const registry = hasHost ? first.toLowerCase() : "docker.io";
  const path = hasHost ? parts.slice(1) : parts;
  if (!(PUBLIC_REGISTRIES as readonly string[]).includes(registry)) {
    return no(`Registry ${first.slice(0, 60)} is not allowed: public images from ${PUBLIC_REGISTRIES.join(", ")} only.`);
  }
  if (!path.length || path.some((c) => !COMPONENT.test(c))) {
    return no("Image name is lowercase letters, digits and separators (. _ __ -), parts joined by /.");
  }
  if (registry === "docker.io" && path.length > 2) return no("Docker Hub images are name or namespace/name.");
  const repository = registry === "docker.io" && path.length === 1 ? `library/${path[0]}` : path.join("/");
  return { registry: registry as ImageRef["registry"], repository, ...(tag && { tag }), ...(digest && { digest }) };
}

/** What is wrong with an uncurated image reference (null = it may run on an any-image node). */
export function imageRefProblem(ref: string): string | null {
  const r = parseImageRef(ref);
  return "problem" in r ? r.problem : null;
}

/** True when the reference pins nothing: tag `latest` and no digest (allowed, but it can change under you). */
export function floatingLatest(ref: string): boolean {
  const r = parseImageRef(ref);
  return !("problem" in r) && r.tag === "latest" && !r.digest;
}
