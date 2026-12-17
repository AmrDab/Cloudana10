/**
 * Job artifacts (docs/V4_STORAGE_PHASE1_CONTRACT.md §A): the R2 bucket `cloudana-artifacts` on Workers (binding
 * ARTIFACTS), a directory on the Node runtime (ARTIFACTS_DIR, fsArtifacts), or an in-memory store under tests. Unset →
 * finished jobs keep their matrices in D1.
 */
export interface ArtifactStore {
  put(key: string, body: string | Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

let store: ArtifactStore | null = null;

export function setArtifactStore(s: ArtifactStore | null): void {
  store = s;
}

export function getArtifactStore(): ArtifactStore | null {
  return store;
}

export function r2Artifacts(bucket: R2Bucket): ArtifactStore {
  return {
    async put(key, body) {
      await bucket.put(key, body);
    },
    async get(key) {
      const obj = await bucket.get(key);
      return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
    },
    async delete(key) {
      await bucket.delete(key);
    },
  };
}

export function memoryArtifacts(): ArtifactStore & { keys(): string[] } {
  const m = new Map<string, Uint8Array>();
  return {
    async put(key, body) {
      m.set(key, typeof body === "string" ? new TextEncoder().encode(body) : body);
    },
    async get(key) {
      return m.get(key) ?? null;
    },
    async delete(key) {
      m.delete(key);
    },
    keys: () => [...m.keys()],
  };
}

/** Artifact keys a directory store accepts: `/`-separated segments of [A-Za-z0-9._-] that never start with a dot. */
const SAFE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/;

export function safeArtifactKey(key: string): boolean {
  return key.length > 0 && key.length <= 512 && key.split("/").every((seg) => SAFE_SEGMENT.test(seg));
}

/**
 * Artifacts as files under `root` (Node runtime, ARTIFACTS_DIR): key `jobs/<id>.json` is `<root>/jobs/<id>.json`. Same
 * semantics as R2: a missing key reads as null and deleting one is a no-op. Keys with `..`, a leading `/`, a backslash or
 * any other character outside SAFE_SEGMENT are refused. A put writes and fsyncs a temporary file in the same directory,
 * then renames it over the key, so a reader sees the old body or the new one, never part of one. node:fs is imported on first use, so
 * the Worker bundle never loads it.
 */
export function fsArtifacts(root: string): ArtifactStore {
  const fileOf = async (key: string) => {
    if (!safeArtifactKey(key)) throw new Error(`unsafe artifact key: ${JSON.stringify(key.slice(0, 80))}`);
    const path = await import("node:path");
    const base = path.resolve(root);
    const file = path.resolve(base, ...key.split("/"));
    if (!file.startsWith(base + path.sep)) throw new Error("artifact key escapes ARTIFACTS_DIR");
    return { file, path };
  };
  const missing = (err: unknown) => (err as { code?: string })?.code === "ENOENT";
  return {
    async put(key, body) {
      const { file, path } = await fileOf(key);
      const fs = await import("node:fs/promises");
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${crypto.randomUUID()}.tmp`;
      try {
        // Flushed to disk before the rename, so a crash never leaves the key naming a file whose data was not written.
        const handle = await fs.open(tmp, "w");
        try {
          await handle.writeFile(typeof body === "string" ? body : Buffer.from(body.buffer, body.byteOffset, body.byteLength));
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.rename(tmp, file);
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
        throw err;
      }
    },
    async get(key) {
      const { file } = await fileOf(key);
      const fs = await import("node:fs/promises");
      try {
        const b = await fs.readFile(file);
        return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
      } catch (err) {
        if (missing(err)) return null;
        throw err;
      }
    },
    async delete(key) {
      const { file } = await fileOf(key);
      const fs = await import("node:fs/promises");
      await fs.rm(file, { force: true });
    },
  };
}
